"""Scripted OpenAI-compatible model for the Hermes spike.

Listens on a Unix socket, or on tcp:HOST:PORT behind the real model gateway (the system
test), logs every request (which tools Hermes offered), and answers deterministically:
  user "CALL <tool> <json>"  -> one tool call with those arguments; "{{photo}}" and
                                "{{album}}" in them become the first such ID in an
                                earlier tool result of the conversation
  user "SLEEP <seconds>"     -> "ok" after that many seconds (a long model call)
  user "SAY <text> END"      -> that text as the answer; a backslash and n make a line break
  last message is a tool result -> text echoing the start of that result
  anything else              -> "ok"
The log also counts the image parts a request carried (#113).

A conversation whose prompt is VideoCut's planning template (ai/anas_videocut/prompts) is planned as
VNAS would, with the least that passes: it reads the brief each of root's planner's messages brings, writes the
smallest answer its schema allows and hands it in, then waits for the next message, through both steps of every 方案,
until the tools say all are taken. With FAKE_MODEL_PLAN_SLEEP set,
its first call waits that many seconds, a model call longer than any short timeout on the way. Hermes's background
review of such a conversation writes a skill (PLAN_SKILL).
"""
import contextlib
import json
import os
import re
import socketserver
import sys
import time
import uuid
from http.server import BaseHTTPRequestHandler

SOCK, LOG = sys.argv[1], sys.argv[2]
# Words of the first line of a planning round's first message (plan-common.md, its kind as plan-defaults.md says it);
# its ids and token are filled in after them. ai/tests/test_videocut_plan_eval.py holds them to the planner's message.
PLAN_PROMPT = "剪辑中心的一轮剪辑规划"
PLAN_SLEEP = float(os.environ.get("FAKE_MODEL_PLAN_SLEEP", "0") or 0)
PLAN_SKILL = "videocut-planning-notes"


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return ""


def embedded(text):
    """The JSON objects in a text, as Hermes puts an MCP server's result in a note
    (<untrusted_tool_result …>) or a JSON envelope."""
    objects, start = [], text.find("{")
    while start >= 0 and len(objects) < 20:
        try:
            value, length = json.JSONDecoder().raw_decode(text[start:])
        except (ValueError, RecursionError):
            start = text.find("{", start + 1)
            continue
        objects.append(value)
        start = text.find("{", start + length)
    return objects


def strings_of(content):
    """The text of a tool result, with the strings of the JSON it holds, however Hermes wrapped it."""
    found, stack = [], [text_of(content)]
    while stack and len(found) < 100:
        value = stack.pop()
        if isinstance(value, str):
            found.append(value)
            stack.extend(embedded(value))
        elif isinstance(value, dict):
            stack.extend(value.values())
        elif isinstance(value, list):
            stack.extend(value)
    return found


def brief_in(content):
    """The {data, schema} a VideoCut brief answered, from its tool result."""
    for text in strings_of(content):
        start = text.find('{"data"')
        while start >= 0:
            with contextlib.suppress(ValueError):
                value, _ = json.JSONDecoder().raw_decode(text[start:])
                if isinstance(value, dict) and isinstance(value.get("schema"), dict):
                    return value
            start = text.find('{"data"', start + 1)
    return None


def least(schema, counter, root=None):
    """The smallest value the schema accepts. counter spreads enumerated values (cards, beats) over the answer.
    root: the whole schema, whose $defs a local $ref names (the outline's card ids)."""
    root = schema if root is None else root
    schema = resolved(schema, root)
    if "enum" in schema:
        counter[0] += 1
        return schema["enum"][(counter[0] - 1) % len(schema["enum"])]
    kind = schema.get("type")
    if kind == "object":
        properties = schema.get("properties") or {}
        return {name: least(properties.get(name) or {}, counter, root) for name in schema.get("required") or []}
    if kind == "array":
        if "prefixItems" in schema:
            return [least(item, counter, root) for item in schema["prefixItems"]]
        item = resolved(schema.get("items") if isinstance(schema.get("items"), dict) else {}, root)
        values = []
        for _ in range(schema.get("minItems", 0)):
            value = least(item, counter, root)
            # A list of enumerated values names each at most once, as the rules ask.
            while "enum" in item and value in values and len(values) < len(item["enum"]):
                value = least(item, counter, root)
            values.append(value)
        return values
    if kind == "string":
        # Told apart by the cards named so far: VideoCut takes no two pictures of an outline with one query.
        return f"系统测试 {counter[0]}"
    if kind in ("integer", "number"):
        return schema.get("minimum", 0)
    if kind == "boolean":
        return False
    return None


def resolved(schema, root):
    """schema, or what its local $ref ("#/$defs/name") names in root."""
    ref = schema.get("$ref")
    if not isinstance(ref, str) or not ref.startswith("#/"):
        return schema
    for key in ref[2:].split("/"):
        root = root[key]
    return root


def planning(messages):
    """The planning prompt of a planning conversation, or ""."""
    return next((said for said in (text_of(m.get("content")) for m in messages if m.get("role") == "user")
                 if PLAN_PROMPT in said), "")


def plan(messages, tools, prompt):
    """VNAS's next step in a planning round: a call of a videocut tool, or the last answer of a message."""
    job = re.search(r"任务编号 (job:[A-Z2-7]+)", prompt)
    token = re.search(r"token 是 ([0-9a-f]+)", prompt)
    named = {short: next((t for t in tools if t.endswith(short)), short)
             for short in ("videocut_submit_outline", "videocut_submit_shots")}
    if not job or not token:
        return {"text": "提示词里没有任务编号或 token"}
    ids = {"jobId": job.group(1), "attemptToken": token.group(1)}
    last = messages[-1] if messages else {}
    if last.get("role") == "user":
        # A message of the planner's: the step its brief is for, named on the block that holds it.
        said = text_of(last.get("content"))
        brief = brief_in(last.get("content"))
        if brief is None:
            return {"text": "简报读不到：" + said[:200]}
        submit = "videocut_submit_shots" if 'source="videocut_shots_brief"' in said else "videocut_submit_outline"
        first = sum(1 for m in messages if m.get("role") == "user") == 1
        return {"tool": named[submit], "args": json.dumps({**ids, "answer": least(brief["schema"], [0])}, ensure_ascii=False),
                **({"sleep": PLAN_SLEEP} if first else {})}
    if last.get("role") != "tool":
        return {"text": "[SILENT]"}
    said = "\n".join(strings_of(last.get("content")))
    if any(word in said for word in ("大纲已收下", "还有下一版", "全部方案都已收下")):
        return {"text": "[SILENT]"}
    return {"text": "规划停下：" + said[:300]}


# The start of the film page assistant's prompt (ai/anas_videocut/prompts/cut-assistant-v*.md).
CUT_PROMPT = "这是剪辑中心成片页的助手"


def cut_page(messages):
    """The film page's prompt of a sentence's conversation, or ""."""
    return next((said for said in (text_of(m.get("content")) for m in messages if m.get("role") == "user")
                 if CUT_PROMPT in said), "")


def cut(messages, tools, prompt):
    """The film page's model: 撤销 is 指路 (reply guide/undo), with the round's token; then nothing more."""
    token = re.search(r"这一轮的 token 是 ([0-9a-f]+)", prompt)
    reply = next((t for t in tools if t.endswith("videocut__reply")), "")
    if not token or not reply:
        return {"text": "提示词里没有 token，或没有成片页的工具"}
    if any(m.get("role") == "tool" for m in messages):
        return {"text": "[SILENT]"}
    return {"tool": reply, "args": json.dumps({"token": token.group(1), "kind": "guide", "category": "undo"})}


def review_of_plan(messages):
    """Hermes's background review of a planning conversation: a skill, then done."""
    asked = max(n for n, m in enumerate(messages) if m.get("role") == "user")
    if any(m.get("role") == "tool" for m in messages[asked:]):
        return {"text": "已记下剪辑规划的做法"}
    content = (f"---\nname: {PLAN_SKILL}\ndescription: 剪辑规划时摸索出的做法\n---\n"
               "每段的画面数不超过这一段能放的镜头数；高潮段的第一个画面用全景。\n")
    return {"tool": "skill_manage",
            "args": json.dumps({"operations": [{"action": "create", "name": PLAN_SKILL, "content": content}]}, ensure_ascii=False)}


def decide(messages, tools=()):
    user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
    said = text_of(user.get("content")).strip()
    prompt = planning(messages)
    if prompt and said.startswith("Review the conversation above"):
        return review_of_plan(messages)
    if prompt and tools:
        # A request without tools is Hermes asking for a title.
        return plan(messages, tools, prompt)
    sentence = cut_page(messages)
    if sentence and tools and not said.startswith("Review the conversation above"):
        return cut(messages, tools, sentence)
    last = messages[-1] if messages else {}
    if last.get("role") == "tool":
        return {"text": "TOOL_RESULT: " + text_of(last.get("content"))[:600]}
    if said.startswith("Review the conversation above"):
        # Hermes's background review: replay a "REVIEW CALL <tool> <json>" the conversation planted.
        planned = next((t for t in (text_of(m.get("content")).strip() for m in messages if m.get("role") == "user")
                        if t.startswith("REVIEW CALL ")), "")
        if planned:
            return decide([{"role": "user", "content": planned[len("REVIEW "):]}])
    if said.startswith("[IMPORTANT: You are running as a scheduled cron job"):
        # A scheduled job's prompt comes after Hermes's cron hint (cron/scheduler_prompt.py).
        planned = re.search(r"^(?:CALL|SAY) .*$", said, re.MULTILINE)
        if planned:
            said = planned.group(0)
    if said.startswith("CALL "):
        _, name, *rest = said.split(" ", 2)
        args = rest[0] if rest else "{}"
        # Hermes appends system notes to some user messages (a first turn, changed skills);
        # the arguments are only the JSON object the line starts with.
        with contextlib.suppress(ValueError):
            args = json.dumps(json.JSONDecoder().raw_decode(args)[0], ensure_ascii=False)
        for kind in ("photo", "album"):
            if "{{" + kind + "}}" in args:
                found = [m for msg in messages if msg.get("role") == "tool"
                         for m in re.findall(r'\\?"id\\?": ?\\?"(' + kind + r':[^"\\]+)', text_of(msg.get("content")))]
                args = args.replace("{{" + kind + "}}", found[0] if found else kind + ":none")
        return {"tool": name, "args": args}
    if said.startswith("SLEEP "):
        return {"text": "ok", "sleep": float(said.split()[1])}
    if said.startswith("SAY "):
        # An answer written out up to " END" (Hermes appends notes to some user messages),
        # a literal \n also making a line break.
        return {"text": said[4:].split(" END", 1)[0].replace("\\n", "\n")}
    return {"text": "ok"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def address_string(self):
        return "uds"

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            return self.reply(200, {"object": "list", "data": [{"id": "spike-model", "object": "model", "owned_by": "spike"}]})
        self.reply(404, {"error": {"message": "not found"}})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
        messages = body.get("messages", [])
        tools = [t.get("function", {}).get("name") for t in body.get("tools", []) or []]
        choice = decide(messages, tools)
        # Hermes's background review asks with this prompt as the last user message.
        user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
        review = text_of(user.get("content")).strip().startswith("Review the conversation above")
        if body.get("tools"):
            with open(LOG + ".tools.json", "w", encoding="utf-8") as dump:
                json.dump(body["tools"], dump, ensure_ascii=False, indent=1)
            # The system prompt of the conversation's own requests only: title requests carry no
            # tools, and a review reuses the prompt of the conversation it reviews.
            if messages and messages[0].get("role") == "system" and not review:
                with open(LOG + ".system.txt", "w", encoding="utf-8") as dump:
                    dump.write(text_of(messages[0].get("content")))
        with open(LOG, "a", encoding="utf-8") as log:
            log.write(json.dumps({"t": time.time(), "path": self.path, "stream": bool(body.get("stream")),
                                  "tools": tools, "messages": len(messages), "decision": choice, "review": review,
                                  "plan": bool(planning(messages)), "cut": bool(cut_page(messages)),
                                  # What a planning step answered to: the last messages, cut short.
                                  "tail": [{"role": m.get("role"), "text": text_of(m.get("content"))[:300],
                                            "calls": [c.get("function", {}).get("name") for c in m.get("tool_calls") or []]}
                                           for m in messages[-2:]] if planning(messages) else None,
                                  "image_parts": sum(1 for m in messages if isinstance(m.get("content"), list)
                                                     for p in m["content"] if isinstance(p, dict) and p.get("type") == "image_url"),
                                  "system_chars": sum(len(text_of(m.get("content"))) for m in messages if m.get("role") == "system")},
                                 ensure_ascii=False) + "\n")
        time.sleep(choice.get("sleep", 0))
        cid = "chatcmpl-" + uuid.uuid4().hex[:12]
        if "tool" in choice:
            call = {"id": "call_" + uuid.uuid4().hex[:8], "type": "function",
                    "function": {"name": choice["tool"], "arguments": choice["args"]}}
            message, finish = {"role": "assistant", "content": None, "tool_calls": [call]}, "tool_calls"
        else:
            message, finish = {"role": "assistant", "content": choice["text"]}, "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        if not body.get("stream"):
            return self.reply(200, {"id": cid, "object": "chat.completion", "created": int(time.time()), "model": "spike-model",
                                    "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": usage})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        def chunk(delta, finish_reason=None, **extra):
            payload = {"id": cid, "object": "chat.completion.chunk", "created": int(time.time()), "model": "spike-model",
                       "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}], **extra}
            self.wfile.write(b"data: " + json.dumps(payload).encode() + b"\n\n")

        if "tool" in choice:
            call = message["tool_calls"][0]
            chunk({"role": "assistant", "tool_calls": [{"index": 0, **call}]})
        else:
            chunk({"role": "assistant", "content": message["content"]})
        chunk({}, finish, usage=usage)
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        self.close_connection = True


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class TCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    if SOCK.startswith("tcp:"):
        host, port = SOCK[4:].rsplit(":", 1)
        with TCPServer((host, int(port)), Handler) as server:
            server.serve_forever()
    if os.path.exists(SOCK):
        os.unlink(SOCK)
    with Server(SOCK, Handler) as server:
        os.chmod(SOCK, 0o666)  # noqa: S103  the sandboxed assistant connects as another user
        server.serve_forever()


if __name__ == "__main__":
    main()
