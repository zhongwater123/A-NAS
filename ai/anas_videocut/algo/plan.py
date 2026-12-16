"""两步规划的 Schema 与第二步的镜头槽（第六版 cut.pick、cut.shots），以及把第二步的回答转回列表。

规则只在 prompts/ 的片段里，由规划发起方拼进消息；数据由 ops/brief.py 整理。这里不拼文字。
"""

from .music import slotted

SHORTEST, CAP = 2.0, 6.0
# 2026-11-16（用户）：同一个视频连着最多 RUN 个镜头，其中中景、近景、特写连着最多 SMALL_RUN 个；带人标精彩度时，
# 没有精彩节拍的视频最多 RUN_PLAIN 个。按视频数，不按卡片：一次滑车是好几张卡片。
RUN, RUN_PLAIN, SMALL_RUN = 3, 2, 2
# Venus（#852 决策 3）：每个画面的节拍比镜头数多列两个备用，填卡位时缺了从这里补。
SPARE_VENUS = 2


def clock(t: float) -> str:
    return f"{int(t // 60)}:{int(t % 60):02d}"


def place(answer: dict) -> str:
    """场景，机位在交通工具上（船、车、飞机）、航拍或水里时带上机位（prompts.CAMERAS，2026-11-16 起的描述有）：
    品杰 pj-038 在船上拍的峡湾，被当成航拍放进了直升机那段。"""
    camera = answer.get("camera", "")
    return answer.get("scene", "") + (f"（{camera}）" if camera not in ("", "地面", "室内", "看不出") else "")


def units(card: dict, cap: float = CAP) -> list[tuple[int, float, float]]:
    """每个节拍剪出来的样子：(节拍号, 起点, 秒数)。从关键帧起（第一个从卡片开头），至少 SHORTEST，延续到下一个
    节拍，至多 cap。"""
    beats, out = card["answer"]["beats"], []
    for k, b in enumerate(beats):
        start = card["start"] if k == 0 else card["times"][k]
        if card["end"] - start < SHORTEST:          # 卡片最后一个节拍：往前提
            start = max(card["start"], card["end"] - SHORTEST)
        length = min(cap, max(SHORTEST, b["end"] - start), card["end"] - start)
        out.append((k + 1, start, length))
    return out


def pick_schema(cards: list[dict], m: dict) -> dict:
    """第一步（大纲）的 Schema。cards：目录里的卡片，按拍摄时间；m：音乐（music.from_structure）。"""
    parts = len(m["parts"])
    ids = [c["id"] for c in cards]

    def part(slots: int) -> dict:
        # A part has no more pictures than its music part has slots: a picture without a slot is never filled
        # (music.slotted), and the film could not be cut. prefixItems gives each part its own limit. The card ids
        # are written once, in $defs: in each part they were the catalog again (#1136). VideoCut counts
        # them there (tooFewCards in internal/videocut/app/briefs.go), and so does the evaluation (repeats).
        return {"type": "object", "required": ["name", "summary", "link", "scenes"], "properties": {
            "name": {"type": "string"}, "summary": {"type": "string"}, "link": {"type": "string"},
            "scenes": {"type": "array", "minItems": 1, "maxItems": slots, "items": {
                "type": "object", "required": ["query", "cards"], "properties": {
                    "query": {"type": "string"},
                    "cards": {"type": "array", "minItems": 1, "maxItems": 3,
                              "items": {"$ref": "#/$defs/cardId"}}}}}}}

    return {"$defs": {"cardId": {"type": "string", "enum": ids}},
            "type": "object", "required": ["design", "opening", "ending", "unmet", "parts"], "properties": {
        "design": {"type": "string"}, "opening": {"type": "string"}, "ending": {"type": "string"},
        "unmet": {"type": "array", "items": {"type": "string"}},
        "parts": {"type": "array", "minItems": parts, "maxItems": parts,
                  "prefixItems": [part(len(x["slots"])) for x in m["parts"]], "items": False}}}


def shots_plan(picked: dict, cards: dict, m: dict, venus: bool = False) -> dict:
    """第二步：{schema, slots, seconds, pictures}。picked：第一步的回答；cards：{id: 卡片}。
    命令行版 Claude 的严格 schema 不支持 prefixItems，所以每段、每个画面是一个具名字段（段落1、画面1……），
    每个画面只能从自己的卡片里挑；shots_answer 再转回列表。
    venus（#852 决策 3）：高潮段不合并槽，每个画面列出的节拍不少于它的镜头数再多两个备用。"""
    slots = slotted(m, picked["parts"], merge=not venus)
    seconds = [[round(sum(b - a for a, b in pic), 2) for pic in part] for part in slots]
    part_items = []
    for n, p in enumerate(picked["parts"], 1):
        items = []
        for k, sc in enumerate(p["scenes"], 1):
            shots_here = len(slots[n - 1][k - 1])
            ids = [f"{cid}/{j}" for cid in dict.fromkeys(sc["cards"]) if cid in cards
                   for j in range(1, len(cards[cid]["answer"]["beats"]) + 1)]
            need = min(len(ids), shots_here + (SPARE_VENUS if venus else 1))
            items.append({"type": "object", "required": ["beats", "shows", "link"], "properties": {
                "beats": {"type": "array", "minItems": max(1, need), "maxItems": max(1, min(len(ids), need + 4)),
                          "items": {"type": "string", "enum": ids}},
                "shows": {"type": "string"}, "link": {"type": "string"}}})
        part_items.append(items)
    schema = {"type": "object", "required": ["parts", "unmet"], "properties": {
        "unmet": {"type": "array", "items": {"type": "string"}},
        "parts": {"type": "object", "required": [f"段落{n}" for n in range(1, len(part_items) + 1)], "properties": {
            f"段落{n}": {"type": "object", "required": [f"画面{k}" for k in range(1, len(items) + 1)],
                        "properties": {f"画面{k}": item for k, item in enumerate(items, 1)}}
            for n, items in enumerate(part_items, 1)}}}}
    return {"schema": schema, "slots": slots, "seconds": seconds, "pictures": [len(items) for items in part_items]}


def shots_answer(answer: dict, pictures: list[int], picked: dict) -> tuple[dict, dict]:
    """第二步的回答转回列表：(raw, answer)，和第六版 shots-*.json 里的两个字段相同。"""
    raw = {"unmet": answer["unmet"],
           "parts": [{"pictures": [answer["parts"][f"段落{n}"][f"画面{k}"] for k in range(1, count + 1)]}
                     for n, count in enumerate(pictures, 1)]}
    return raw, {"parts": [{"name": p["name"], "summary": p["summary"], "pictures": r["pictures"]}
                           for p, r in zip(picked["parts"], raw["parts"], strict=True)],
                 "unmet": raw.get("unmet", [])}
