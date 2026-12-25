"""The A-NAS MCP tools of a member's assistant (ADR 0024 decision 3).

A stdio server inside the sandbox forwards each call of 提交更改 to the Host Agent's
assistant socket (the change broker's agent socket in the spike), which knows the member
by the caller's UID and decides everything: it applies a submission only when the member
approved exactly that call.

Hermes runs this server with `trust: untrusted`, so every call of a tool
without readOnlyHint waits for the member's in-turn approval first.

The photo tools (#113) read the photo library through the photo service's
assistant socket, which knows the member by the caller's UID and lets an
assistant only read. They hand the model text only: names, capture times,
libraries, tags and albums, never pixels. The same JSON is the structured
result, so the A-NAS window finds the photo IDs in it and shows the
thumbnails with the member's own session.

The text the device read from a photo (docs/architecture/photo-ocr.md) comes
with the search results that matched by it and with a photo's details: the
document type, its fields and the whole text. The photo service has already
replaced every sensitive number with a handle such as ⟦身份证号·1a2b3c⟧; the
model writes the handle in its answer and the A-NAS window shows the member
the number in its place, so no tool here ever holds one.
"""
import base64
import contextlib
import http.client
import io
import json
import os
import socket
import urllib.parse

from mcp.server import MCPServer
from mcp_types import CallToolResult, ImageContent, TextContent, ToolAnnotations

BROKER = "/run/anas-change-agent/agent.sock"
PHOTOS = "/run/anas-assistant-photos/photos.sock"
READ_ONLY = ToolAnnotations(read_only_hint=True)

server = MCPServer("anas", instructions=(
    "A-NAS 文件更改与相册。个人空间与本人的 Agent空间子目录只能经 submit_changes 更改，"
    "用户在对话中同意后才执行；共享空间的其他位置不能写。相册只能读；证件、银行卡、发票、回单、小票"
    "上的信息（号码、有效期、金额等）在相册照片读出的文字里，用 search_photos 找。"))


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path: str):
        super().__init__("localhost")
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(120)
        self.sock.connect(self.path)


def broker(method: str, path: str, body: dict | None = None) -> str:
    change = method == "POST"
    history_unavailable = "暂时无法读取最近更改，不代表没有更改记录。"
    result_unknown = (
        "没有收到这批更改的完整结果，不能确定是否执行。recent_changes 只能提供只读线索；"
        "即使只有一条记录的摘要和时间相符，也不能仅凭它确认是这一批，或判断执行了多少。"
        "没有能确认本批结果的证据时，结果仍未知；不要再次提交。"
    )
    payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    conn = UnixHTTP(BROKER)
    try:
        try:
            conn.connect()
        except OSError:
            return "暂时连不上文件服务，这次没有发出更改请求。" if change else history_unavailable
        try:
            conn.request(method, path, payload, {"Content-Type": "application/json"})
            with conn.getresponse() as response:
                # The Go broker frames its HTTP/1.1 replies. EOF alone
                # cannot distinguish a full receipt from a partial one.
                if response.length is None and not response.chunked:
                    return result_unknown if change else history_unavailable
                receipt = response.read().decode()
        except (OSError, http.client.HTTPException, UnicodeDecodeError):
            # A write failure may come after bytes have reached the broker;
            # work the broker accepted does not stop just because we lost its reply.
            return result_unknown if change else history_unavailable
        if not receipt.strip():
            return result_unknown if change else history_unavailable
        return receipt
    finally:
        with contextlib.suppress(OSError):
            conn.close()


@server.tool()
def submit_changes(summary: str, operations: list[dict]) -> str:
    """更改个人空间或本人 Agent空间子目录中的文件。调用时用户会在对话里看到这批更改并决定是否同意；同意后立即执行并返回结果，拒绝或没有回答时什么都不会改变。

    summary: 用一句话告诉用户这批更改做什么。
    operations: 按顺序执行的操作，每项为一个对象：
      {"op": "write", "path": 目标文件, "source": 暂存区 /nas/助手/待确认/ 中写好完整新内容的文件}
      {"op": "copy", "path": 目标, "source": 个人空间、共享空间或 /nas/助手 中要复制的文件或文件夹}（图片、视频等任意文件，不需要暂存）
      {"op": "delete", "path": 要删除的文件或文件夹（进入回收站）}
      {"op": "move", "path": 原路径, "to": 新路径}（移动或改名，只在个人空间之内或 Agent空间之内；两者之间先 copy 再 delete）
      {"op": "mkdir", "path": 新文件夹}
    一批最多 100 项操作；暂存文件每个不超过 64 MiB，一批合计不超过 256 MiB。
    """
    return broker("POST", "/apply", {"summary": summary, "operations": operations})


@server.tool(annotations=READ_ONLY)
def recent_changes() -> str:
    """只读查看最近的文件更改记录及状态；仅凭摘要和时间不能确认某次回执丢失的提交。"""
    return broker("GET", "/recent")


class PhotoError(Exception):
    """A failed read of the photo API: the message is for the model, the code is the API's."""

    def __init__(self, message: str, code: str = ""):
        super().__init__(message)
        self.code = code


def refused(status: int, raw: bytes) -> PhotoError:
    """What the photo API said when it answered anything but 200."""
    try:
        error = json.loads(raw or b"{}").get("error", {})
        code, message = error.get("code", ""), error.get("message", "")
    except (ValueError, AttributeError):
        return PhotoError(f"相册返回了看不懂的结果（{status}）")
    if not isinstance(code, str) or not isinstance(message, str):
        return PhotoError(f"相册返回了看不懂的结果（{status}）")
    # What to do next, in the tools' own words; the API's message says only what happened.
    return PhotoError(NEXT_STEP.get(code) or message or f"相册返回 {status}", code)


# Refusals an assistant can act on, by the photo API's error code.
NEXT_STEP = {
    "sensitive_photo": ("这张照片是证件、银行卡或票据，或写有账号一类的长号码，不提供画面。用 photo_details 读它的文字"
                        "和字段；其中的敏感号码是句柄，把句柄原样写进回答，窗口会向成员显示真实的号码。"),
    "unread_photo": ("这张照片上可能有文字，设备还没读完或没读出来，在那之前不提供画面。请成员稍后再问，"
                     "或自己在相册里打开它；不要改用别的办法去看。"),
}


def photo_bytes(path: str, **query) -> bytes:
    """Read one photo API response, whether JSON or a view."""
    query = {key: value for key, value in query.items() if value}
    conn = UnixHTTP(PHOTOS)
    try:
        conn.request("GET", "/api/v1/photos" + path + ("?" + urllib.parse.urlencode(query) if query else ""))
        response = conn.getresponse()
        raw = response.read()
    except (OSError, http.client.HTTPException):
        # A restart can also cut short a response the service already began.
        raise PhotoError("相册暂时连不上，请稍后再试") from None
    finally:
        conn.close()
    if response.status != 200:
        raise refused(response.status, raw)
    if not raw:
        raise PhotoError("相册没有返回内容，请稍后再试")
    return raw


def photos(path: str, **query) -> dict:
    """A JSON object from the photo service, or a PhotoError the model can read."""
    raw = photo_bytes(path, **query)
    try:
        data = json.loads(raw)
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise PhotoError("相册返回了看不懂的结果")
    return data


# A month of one library longer than this is reported as cut short.
MONTH_LIMIT = 2000


def every_page(path: str, **query) -> tuple[list[dict], bool]:
    """All items of a paged listing, up to MONTH_LIMIT; True when there were more."""
    items, cursor = [], ""
    while True:
        page = photos(path, cursor=cursor, limit="500", **query)
        items += page["items"]
        cursor = page.get("next") or ""
        if not cursor:
            return items, False
        if len(items) >= MONTH_LIMIT:
            return items, True


def libraries() -> dict[str, str]:
    """Library IDs, named the way the member knows them."""
    return {lib["id"]: "我的" if lib["kind"] == "private" else "共享"
            for lib in photos("/libraries")["items"]}


def photo(asset: dict, libs: dict[str, str]) -> dict:
    item = {"id": asset["id"], "name": asset["name"], "library": libs.get(asset["libraryId"], "")}
    if asset.get("takenAt"):
        item["taken"] = asset["takenAt"][:16].replace("T", " ")
    if asset.get("tags"):
        item["tags"] = asset["tags"]
    if asset.get("albums"):
        item["albums"] = [album["name"] for album in asset["albums"]]
    return item


# The document types the device reads fields from, as members call them.
DOCUMENTS = {"id_card": "身份证人像面", "id_card_back": "身份证国徽面", "bank_card": "银行卡", "bank_slip": "银行回单",
             "invoice": "发票", "receipt": "小票"}
# A search result carries this much of a photo's plain text; photo_details has all of it.
EXCERPT = 200
# The text of this many leading results comes with a search.
TEXT_RESULTS = 10


def read_text(photo_id: str, whole: bool) -> dict:
    """What the device read from a photo, as the model gets it: the document type, its fields
    with the ones nobody checked yet, and the text (all of it, or for a search result only an
    excerpt of a photo that is no document). Empty for a photo with no text to give."""
    reading = photos(f"/assets/{urllib.parse.quote(photo_id, safe='')}/text")
    incomplete = "相册返回的文字信息不完整，请稍后再试"
    status = reading.get("status")
    if not isinstance(status, str) or not status.strip():
        raise PhotoError(incomplete)
    if status == "queued":
        return {"text_status": "照片上的文字还没读完"} if whole else {}
    if status == "failed":
        return {"text_status": "照片上的文字没能读出来"} if whole else {}
    if status != "read":
        return {}
    # Validate only the values this tool consumes. A partial field is not
    # an empty field or one whose value has passed its checks.
    entries, kind, text = reading.get("fields"), reading.get("kind", ""), reading.get("text", "")
    if (not isinstance(entries, list) or not isinstance(kind, str) or not isinstance(text, str)
            or (whole and not isinstance(reading.get("complete"), bool))):
        raise PhotoError(incomplete)
    fields, unchecked = {}, []
    for field in entries:
        if (not isinstance(field, dict) or not isinstance(field.get("name"), str)
                or not isinstance(field.get("value"), str) or not isinstance(field.get("passed"), bool)):
            raise PhotoError(incomplete)
        if field["value"]:
            fields[field["name"]] = field["value"]
            if not field["passed"]:
                unchecked.append(field["name"])
    data = {}
    document = DOCUMENTS.get(kind)
    if document:
        data["document"] = document
    if fields:
        data["fields"] = fields
    if unchecked:
        data["unchecked"] = unchecked
    if whole:
        data["text"] = text
        if not reading["complete"]:
            data["text_status"] = "文字没有读完，后面的缺失"
    elif not document and text:
        data["text"] = text if len(text) <= EXCERPT else text[:EXCERPT] + "…"
    return data


def optional_text(photo_id: str, *, whole: bool) -> dict:
    # A failed extra read says nothing about the photo or whether it has text.
    try:
        return read_text(photo_id, whole)
    except PhotoError:
        return {"text_status": "本次未能读取这张照片的文字，请稍后再试"}


def result(data: dict) -> CallToolResult:
    # The text is the structured result itself, so Hermes passes it on once.
    return CallToolResult(content=[TextContent(type="text", text=json.dumps(data, ensure_ascii=False))],
                          structured_content=data)


def paged(page_of: dict, libs: dict[str, str]) -> CallToolResult:
    data = {"photos": [photo(asset, libs) for asset in page_of["items"]]}
    if page_of.get("next"):
        data["next"] = page_of["next"]
    return result(data)


def failed(error: PhotoError) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=f"相册：{error}")], is_error=True)


PHOTO_NOTE = ("只读。结果里没有照片画面，只有名称、拍摄时间（taken）、所在图库（我的／共享）、"
              "本人加的标签与相册；拍摄地点与相机等原图信息用 photo_details 查，认不出照片里是谁。要看画面用 look_at_photo。回答中提到某张照片时写成 "
              "[名称](照片的 id)，id 原样照抄（它本身以 photo: 开头），窗口会显示它的缩略图。")

# How the text read from photos reaches the model, for the two tools that carry it.
TEXT_NOTE = ("设备读出过文字的照片带有：document（证件或票据的类型）、fields（读出的字段）、unchecked（还没有人核对的"
             "字段，转述时说明是机器识别、可能有误）和 text（照片上的文字）。形如 ⟦身份证号·1a2b3c⟧ 的是敏感号码的句柄："
             "你看不到号码本身，成员要这个号码时把句柄原样写进回答正文（不改动，不放进代码块），窗口会在那个位置向成员"
             "显示真实的号码，成员看到的就是号码：不要解释句柄，不要说自己看不到，也不要请成员自己去看。")


@server.tool(annotations=READ_ONLY, structured_output=False, description=(
    "用一句话按画面内容、名称、标签和照片上的文字搜索本人图库与共享图库的照片，最相关的在前：前 closest 张是最接近的一组，"
    "其余不太相关。成员问起写在证件、银行卡、发票、回单、小票上的信息（证件号、卡号、有效期、金额、商户等）时先用它，"
    "直接搜类型（“身份证”“银行卡”“发票”）或上面的字，相册里常有它们的照片；结果里带着 fields 的照片不必再用 "
    "photo_details 查。搜索不看时间，请按 taken 自己筛选。"
    "query：要找的内容，如“海边”“生日蛋糕”“身份证”；page：上一次结果中的 next。" + PHOTO_NOTE + TEXT_NOTE))
def search_photos(query: str, page: str = ""):
    try:
        found = photos("/search", q=query, cursor=page, limit="30")
        libs = libraries()
    except PhotoError as error:
        return failed(error)
    items = [photo(asset, libs) for asset in found["items"]]
    if not page:
        # The results that matched by name or by their text lead the first page; what was read
        # from them comes along, so that one search answers what a document says.
        for item in items[:min(found.get("names", 0) + found.get("texts", 0), TEXT_RESULTS)]:
            item.update(optional_text(item["id"], whole=False))
    data = {"query": query, "closest": found.get("closest", 0), "photos": items}
    if not found.get("semantic"):
        data["note"] = "本次未按画面相似度搜索，结果可能不全。"
    if found.get("next"):
        data["next"] = found["next"]
    return result(data)


@server.tool(annotations=READ_ONLY, structured_output=False, description=(
    "按时间、相册或标签浏览照片；什么都不填时列出每个月的照片数、相册与标签。month：年月，如 2025-07，"
    "列出这个月拍的照片；album_id：相册 id；tag：标签名；page：上一次结果中的 next（相册与标签）。" + PHOTO_NOTE))
def browse_photos(month: str = "", album_id: str = "", tag: str = "", page: str = ""):
    try:
        libs = libraries()
        if month:
            items, cut = [], False
            for library in libs:
                found, more = every_page(f"/libraries/{library}/timeline", month=month)
                items, cut = items + found, cut or more
            items.sort(key=lambda asset: asset.get("takenAt") or "")
            data = {"month": month, "count": len(items), "photos": [photo(asset, libs) for asset in items]}
            if cut:
                data["note"] = f"这个月的照片太多，只列出了前 {len(items)} 张，实际更多。"
            return result(data)
        if album_id:
            return paged(photos(f"/albums/{urllib.parse.quote(album_id, safe='')}/assets", cursor=page), libs)
        if tag:
            return paged(photos(f"/tags/{urllib.parse.quote(tag, safe='')}/assets", cursor=page), libs)
        months: dict[str, dict] = {}
        albums = []
        for library, label in libs.items():
            for entry in photos(f"/libraries/{library}/timeline/months")["items"]:
                months.setdefault(entry["month"], {"month": entry["month"]})[label] = entry["photos"]
            albums += [{"id": album["id"], "name": album["name"], "photos": album["photos"], "library": label}
                       for album in photos(f"/libraries/{library}/albums")["items"]]
        tags = [{"name": t["name"], "photos": t["photos"]} for t in photos("/tags")["items"]]
        return result({"months": sorted(months.values(), key=lambda m: m["month"]), "albums": albums, "tags": tags})
    except PhotoError as error:
        return failed(error)


@server.tool(annotations=READ_ONLY, structured_output=False, description=(
    "一张照片的详细信息：尺寸、标签、所在相册，原图记录的全部元数据（exif：相机、镜头、曝光、拍摄时间等；"
    "location：相机记下的拍摄位置，经纬度与海拔，没有记下就没有），以及设备从照片上读出的全部文字与字段。"
    "要知道照片上写了什么就用它，不用看画面。经纬度可以换算成大致地点；没有人物与画面内容，"
    "不要为找这些逐张查看。" + PHOTO_NOTE + TEXT_NOTE))
def photo_details(photo_id: str):
    quoted = urllib.parse.quote(photo_id, safe='')
    try:
        asset = photos(f"/assets/{quoted}")
        data = photo(asset, libraries())
        if asset.get("mediaType", "").startswith("image/"):
            data.update(photos(f"/assets/{quoted}/metadata"))
        if asset.get("text"):
            data.update(optional_text(photo_id, whole=True))
    except PhotoError as error:
        return failed(error)
    data.update(width=asset["width"], height=asset["height"], bytes=asset["sizeBytes"])
    return result(data)


@server.tool(annotations=READ_ONLY, structured_output=False, description=(
    "找与某张照片画面相似的照片，最相似的在前；page：上一次结果中的 next。" + PHOTO_NOTE))
def similar_photos(photo_id: str, page: str = ""):
    try:
        page_of = photos(f"/assets/{urllib.parse.quote(photo_id, safe='')}/similar", cursor=page, limit="30")
        if page_of.get("ready") is False:
            return result({"photos": [], "note": "这张照片还没整理好，请稍后再找相似照片。"})
        return paged(page_of, libraries())
    except PhotoError as error:
        return failed(error)


def photo_view(photo_id: str) -> bytes:
    """A photo's view from the photo service: a JPEG of at most 1600 pixels without the
    original's metadata (ADR 0024 decision 6)."""
    return photo_bytes(f"/assets/{urllib.parse.quote(photo_id, safe='')}/view")


@server.tool(annotations=READ_ONLY, structured_output=False, description=(
    "取出一张照片的画面，好看清里面有什么：成员要你看照片，或问到名称、时间、标签回答不了的画面内容时用。"
    "读照片上的字不用它，用 photo_details；证件、银行卡、票据、写有长号码的照片和文字还没读完的照片不提供画面。"
    "返回一张图片（最长边不超过 1600 像素，不带拍摄地点等原图信息）；结果里有它的路径，用 vision_analyze "
    "读这个路径并写清要看什么，才能看到画面。一次一张，只取需要的几张；视频没有画面可取。photo_id：照片的 id。"))
def look_at_photo(photo_id: str):
    try:
        data = photo_view(photo_id)
    except PhotoError as error:
        return failed(error)
    return CallToolResult(content=[
        TextContent(type="text", text=f"照片 {photo_id} 的画面如下；用 vision_analyze 看它。"),
        ImageContent(type="image", data=base64.b64encode(data).decode(), mime_type="image/jpeg"),
    ])


if os.environ.get("ANAS_SPIKE_PHOTO_PIXELS"):
    # Only for photos-vision.sh: what Hermes does when a tool hands the model an
    # image. The photo service gives assistants no thumbnails, so this paints one:
    # sky, sea, sand and a red sun.
    @server.tool(annotations=READ_ONLY, structured_output=False, description="查看一张照片的画面。")
    def view_photo(photo_id: str):
        from PIL import Image, ImageDraw
        img = Image.new("RGB", (480, 320), (150, 200, 240))
        draw = ImageDraw.Draw(img)
        draw.rectangle((0, 150, 480, 230), fill=(20, 80, 170))
        draw.rectangle((0, 230, 480, 320), fill=(230, 200, 120))
        draw.ellipse((360, 30, 430, 100), fill=(230, 60, 40))
        encoded = io.BytesIO()
        img.save(encoded, "JPEG", quality=85)
        return CallToolResult(content=[
            TextContent(type="text", text=f"照片 {photo_id} 的画面："),
            ImageContent(type="image", data=base64.b64encode(encoded.getvalue()).decode(), mime_type="image/jpeg"),
        ])


if __name__ == "__main__":
    import anyio
    anyio.run(server.run_stdio_async)
