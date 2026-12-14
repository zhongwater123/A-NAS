"""Planning prompt variants compared on fixed cases, through VideoCut's planning tools (development machine only).

A case is one planning request as VideoCut makes it: the catalog's cards, the music, the member's ask and the
order (a JSON file with name, cards, music, ask and chronological; real footage stays out of the repository). A
run plays one planning round the way a member's VNAS does. The Claude Code command line reads the variant's
prompt and calls the four planning tools of the product's own MCP server (ai/assistant/anas_videocut_mcp.py).
Behind the server's socket a stand-in for VideoCut answers: the briefs are the compute Worker's
(plan_brief), and each answer is checked as internal/videocut/app/briefs.go checks it. A tool's result
reaches the model as Hermes hands it on, inside the block that says it is data (videocut_plan_server.py).

What differs from a member's VNAS: no Hermes system prompt, memory or skills, Claude instead of the gateway's
model, and the schema's refusals in the Python validator's words. So the numbers compare the variants with each
other under the same conditions; they are not the product's.

Run in ai/, with a Python that has NumPy and jsonschema; the MCP server needs the pinned SDK (make ai-sdk-test
builds it in build/companion-mcp-sdk):

    python -m eval.videocut_plan_eval dry --cases <folder>/case-*.json
    python -m eval.videocut_plan_eval run --cases <folder>/case-*.json --variants baseline two-messages --repeats 2 \
        --out <folder>/results --mcp-python ../build/companion-mcp-sdk/bin/python
    python -m eval.videocut_plan_eval report --out <folder>/results

The command line reads the conversation's messages as stream-json on its input, one process a round: a variant
that says the second step's rules in a message of their own sends it once the outline is accepted.

dry calls no model: it prints what the model would read. run costs money: every round is a planning conversation
with the model, capped by --budget. report reads the runs kept under --out and writes results.json and a table;
given the cases, it counts their rounds again from the answers and the briefs kept with them. A round's files hold
its case's descriptions, so run and report assume no folder: --out names one outside the repository, such as the
cases' own.

A folder of rounds is played under one set of conditions (conditions.json: the model, its effort, the budget, the
command line's version, and a print of the code and prompts a round is made from). run adds rounds to a folder
only under the conditions it was begun with, so the rounds of a folder can be averaged without asking what else
may have differed between them.
"""

import argparse
import contextlib
import hashlib
import http.server
import itertools
import json
import math
import os
import queue
import re
import secrets
import shutil
import socketserver
import statistics
import string
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import jsonschema

from anas_videocut import worker
from anas_videocut.algo import plan as planrules
from anas_videocut.ops import brief

from . import videocut_plan_server as server

HERE = Path(__file__).resolve().parent
PROMPTS = HERE.parent / "anas_videocut" / "prompts"

# The planning tools' routes on VideoCut's assistant socket, by the step they serve, and the tools' names
# (anas_videocut_mcp.TOOLS).
ROUTES = {"/v1/tools/brief": "brief", "/v1/tools/outline": "outline", "/v1/tools/shots-brief": "shots-brief",
          "/v1/tools/shots": "shots"}
NAMES = {"brief": "videocut_brief", "outline": "videocut_submit_outline", "shots-brief": "videocut_shots_brief",
         "shots": "videocut_submit_shots"}
TOOLS = tuple(NAMES.values())
# The limits of an answer, as internal/videocut/app (briefs.go, planning.go) has them.
MAX_RUNES, MAX_DESIGN, MAX_TEXT, MAX_BYTES, MAX_REJECTIONS, MOST_REASONS = 120, 300, 1500, 64 << 10, 3, 10
# An enum's refusal lists every card: the validator's sentence is cut here.
REASON_CHARS = 300
# A job's and a round's names as VideoCut writes them (videocut-planner.py checks them so): job: or round: and 26
# base32 characters. The round's token is 32 hexadecimal characters, new for every round.
JOB, ROUND = "job:EVAL" + "A" * 22, "round:EVAL" + "A" * 22
# What VideoCut says with a status (toolMessages in briefs.go); a refusal has its reasons instead.
MESSAGES = {"accepted": "已收下", "round_over": "这一轮已结束", "outline_first": "先交大纲"}
# A submission without an answer.
MISSING = object()

WIDE = ("远景", "全景")
CLIMAX = "高潮"
# The conversation's only system prompt. A member's VNAS has Hermes's, with the member's memory and skills.
SYSTEM = "你是这位成员的 AI 助手，这一次在后台替他完成一项剪辑规划。"
SILENT = "[SILENT]"
# How the command line names a round it stopped itself (a result event's subtype): such a round was played, and
# counts as one that did not complete. Any other error of the command line means the round could not be played.
STOPS = {"error_max_budget_usd": "budget", "error_max_turns": "turns"}
# What a round is made from besides its case: the product's planning code and prompts, its MCP server, and this
# evaluation with its variants.
SOURCES = (HERE.parent / "anas_videocut", HERE.parent / "assistant" / "anas_videocut_mcp.py",
           HERE / "videocut_plan_eval.py", HERE / "videocut_plan_server.py", HERE / "videocut_plan_variants")
# The command line cuts an MCP tool's result at 25 000 tokens unless told otherwise, and a brief of a large catalog is
# longer. Hermes passes the product's briefs on whole.
CLI_ENV = {"MAX_MCP_OUTPUT_TOKENS": "400000"}
# A Claude Code session hands its children its own settings in CLAUDE… variables (its effort, its entry point, its
# messaging socket). A round is the same whoever starts it, so the command line gets none of them but these, which a
# person sets to say how to sign in.
CLI_KEPT = ("CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY")


@dataclass(frozen=True)
class Variant:
    """How the rules reach the model. entry is the first message, a template as the planner fills them
    (videocut-planner.py). A variant that hands the steps' rules out apart from the entry cuts them from the product's
    template (rules_from), so that two variants differ in when the rules are read and not in what they say:

    - staged: the entry holds no step's rules, and each brief brings its own step's (rules). The tool's result is
      what Hermes marks as data, not instructions, so this is a comparison only, not a way the product may take.
    - with second, a message's lead: the first message is the entry and the first step's rules; once the outline is
      accepted, a second message in the same conversation brings second and the second step's rules. The briefs hold
      data and schema alone, as the baseline's do. With split off, both steps' rules come in the first message and
      the second brings only its lead: the same calls of the model, the rules read at the baseline's time.
    - push: the program takes the briefs, not the model. Each message brings its step's brief after the entry,
      inside the block Hermes would put the tool's result in, and the model has the two submitting tools alone: two
      calls of the model fewer."""
    name: str
    entry: Path
    rules_from: Path | None = None
    second: Path | None = None
    split: bool = True
    push: bool = False

    @property
    def staged(self) -> bool:
        return self.rules_from is not None and self.second is None


def two_messages(name: str, **how) -> Variant:
    """A variant of two messages, its texts in videocut_plan_variants/<name>.md and <name>-second.md."""
    folder = HERE / "videocut_plan_variants"
    return Variant(name, folder / f"{name}.md", rules_from=PROMPTS / "plan-v4.md", second=folder / f"{name}-second.md", **how)


VARIANTS = {v.name: v for v in (
    Variant("baseline", PROMPTS / "plan-v4.md"),
    Variant("staged", HERE / "videocut_plan_variants" / "staged.md", rules_from=PROMPTS / "plan-v4.md"),
    two_messages("two-messages"),
    two_messages("two-messages-rules-first", split=False),
    two_messages("pushed", push=True),
    two_messages("pushed-rules-first", split=False, push=True),
)}
# The second step's tools: called before the second message, they show a model that did not wait for its rules.
SECOND_STEP = ("shots-brief", "shots")


def step_rules(template: str) -> dict[str, str]:
    """The two steps' rules of a planning template: its sections headed 第一步 and 第二步, headings included."""
    found = {}
    for section in re.split(r"(?m)^(?=## )", template)[1:]:
        heading = section.partition("\n")[0]
        for word, step in (("第一步", "outline"), ("第二步", "shots")):
            if word in heading:
                found[step] = section.strip()
    if set(found) != {"outline", "shots"}:
        raise ValueError("the template has no 第一步 and 第二步 sections to hand out with the briefs")
    return found


def load_case(path: Path) -> dict:
    case = json.loads(Path(path).read_text(encoding="utf-8"))
    missing = [key for key in ("name", "cards", "music") if key not in case]
    if missing:
        raise ValueError(f"{path}: a case needs {', '.join(missing)}")
    # The name names its rounds' folders, one level under runs/.
    if not isinstance(case["name"], str) or not re.fullmatch(r"[\w-][\w.-]*", case["name"]):
        raise ValueError(f"{path}: a case's name may have letters, digits, _, . and - only, and not begin with .")
    return case


def check(schema: dict, answer: object, step: str) -> list[str]:
    """What is wrong with an answer, as VideoCut's checkAnswer says it: the step's exact schema first, then the
    limits of its text, where card and beat names do not count as text."""
    if answer is MISSING or len(json.dumps(answer, ensure_ascii=False).encode()) > MAX_BYTES:
        return [f"答案为空或超过 {MAX_BYTES} 字节"]
    errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(answer), key=lambda e: [str(p) for p in e.absolute_path])
    if errors:
        return [f"/{'/'.join(str(p) for p in e.absolute_path)}：{e.message[:REASON_CHARS]}" for e in errors[:MOST_REASONS]]
    reasons, total = [], 0
    for path, text in texts(answer, ()):
        if "cards" in path or "beats" in path:
            continue
        total += len(text)
        most = MAX_DESIGN if step == "outline" and path == ("design",) else MAX_RUNES
        if len(text) > most:
            reasons.append(f"/{'/'.join(path)}：{len(text)} 字，超过 {most} 字")
    if step == "outline" and total > MAX_TEXT:
        reasons.append(f"文字合计 {total} 字，超过 {MAX_TEXT} 字")
    return reasons


def texts(value: object, path: tuple[str, ...]):
    """Every string of an answer with the path to it."""
    if isinstance(value, str):
        yield path, value
    elif isinstance(value, dict):
        for key, inner in value.items():
            yield from texts(inner, (*path, str(key)))
    elif isinstance(value, list):
        for n, inner in enumerate(value):
            yield from texts(inner, (*path, str(n)))


class Round:
    """One planning round of a case as VideoCut's assistant socket answers it: a Venus film's one plan, the two
    briefs, each step's first good answer kept, and three refusals in a row ending the round. It also knows which of
    the conversation's messages the model is answering (message), and so when a second one is due."""

    def __init__(self, case: dict, variant: Variant):
        self.case, self.variant = case, variant
        self.job, self.token, self.round_id = JOB, secrets.token_hex(16), ROUND
        # What VideoCut asks the compute Worker's plan_brief with for a Venus job (briefOf, venusBriefRequest).
        self.request = {"cards": case["cards"], "music": case["music"], "ask": case.get("ask", ""),
                        "chronological": case.get("chronological", True), "venus": True}
        # As VideoCut rounds the song's length for the claim (math.Round in planning.go): half a second up, where
        # Python's round() would go to the even number.
        self.target = math.floor(float(case["music"]["seconds"]) + 0.5)
        self.rules = ({step: self.fill(text) for step, text in step_rules(variant.rules_from.read_text(encoding="utf-8")).items()}
                      if variant.rules_from else {})
        self.briefs: dict[str, dict] = {}     # by step (outline, shots): what the product's brief built
        self.answers: dict[str, dict] = {}    # by step: the answer kept
        self.calls: list[dict] = []           # every call in order: tool, status, reasons, the reply's size
        self.rejections, self.over = 0, False
        self.message = 1
        self.began = time.perf_counter()
        self.lock = threading.Lock()

    def fill(self, template: str) -> str:
        return string.Template(template).substitute(round_id=self.round_id, job_id=self.job, token=self.token, target=self.target)

    def prompt(self) -> str:
        """The first message: the entry; for a variant of two messages, then the first brief if the program takes it,
        then the first step's rules, and the second step's too unless the second message brings them."""
        entry = self.fill(self.variant.entry.read_text(encoding="utf-8"))
        if not self.variant.second:
            return entry
        said = [entry, *([self.pushed("outline")] if self.variant.push else []), self.rules["outline"]]
        return "\n\n".join(said if self.variant.split else [*said, self.rules["shots"]])

    def second(self) -> str | None:
        """The second message, when the variant has one and it is due: the outline accepted, the round not over and
        the shots not in yet (a model that did the second step without waiting has nothing left to be told)."""
        if not self.variant.second or self.message != 1 or self.over or "outline" not in self.answers or "shots" in self.answers:
            return None
        said = [self.fill(self.variant.second.read_text(encoding="utf-8")), *([self.pushed("shots")] if self.variant.push else [])]
        return "\n\n".join([*said, self.rules["shots"]] if self.variant.split else said)

    def pushed(self, step: str) -> str:
        """A step's brief as a message brings it: what the tool would return, in the block Hermes would put it in."""
        brief = self.brief(step)
        return server.shown(NAMES["brief" if step == "outline" else "shots-brief"], json.dumps(brief, ensure_ascii=False), brief)

    def built(self, step: str) -> dict:
        """A step's brief as the compute Worker builds it for VideoCut, built once."""
        if step not in self.briefs:
            asked = {"step": "pick"} if step == "outline" else {"step": "shots", "picked": self.answers["outline"]}
            self.briefs[step] = worker.op_plan_brief({**self.request, **asked}, {})
        return self.briefs[step]

    def brief(self, step: str) -> dict:
        """A step's brief as the tool returns it: the data and the exact schema, and a staged variant's rules after
        them, so that the instructions are the last thing read."""
        built = self.built(step)
        said = {"data": built["data"], "schema": built["schema"]}
        return {**said, "rules": self.rules[step]} if self.variant.staged else said

    def handle(self, route: str, body: object) -> tuple[int, dict]:
        """The HTTP status and answer to one call of a planning tool."""
        tool = ROUTES.get(route)
        if tool is None:
            return 404, {}
        with self.lock:
            status, answer = self.answer(tool, body)
            call = {"at": round(time.perf_counter() - self.began, 1), "tool": tool, "message": self.message,
                    "status": answer.get("status") or ("brief" if status == 200 else status),
                    "reasons": answer.get("reasons") or []}
            if call["status"] == "brief":
                call |= read(tool, answer)
            self.calls.append(call)
        return status, answer

    def answer(self, tool: str, body: object) -> tuple[int, dict]:
        # The body is the three fields and no other, the names strings (httpjson.Decode into toolRequest): anything
        # else is the call's fault, not the answer's. A name left out or null decodes as an empty one.
        if not isinstance(body, dict) or set(body) - {"jobId", "attemptToken", "answer"} \
                or any(body.get(key) is not None and not isinstance(body[key], str) for key in ("jobId", "attemptToken")):
            return 400, {}
        token = body.get("attemptToken") or ""
        if not token or len(token) > 64 or token != self.token or body.get("jobId") != self.job:
            return 404, {}
        if self.over:
            return 200, said("round_over")
        if tool == "brief":
            return 200, self.brief("outline")
        if "outline" not in self.answers and tool != "outline":
            return 200, said("outline_first")
        if tool == "shots-brief":
            return 200, self.brief("shots")
        if tool in self.answers:
            return 200, said("accepted")      # the first good answer stays
        answer = body.get("answer", MISSING)
        reasons = check(self.built(tool)["schema"], answer, tool)
        if not reasons:
            self.answers[tool], self.rejections = answer, 0
            return 200, said("accepted")
        self.rejections += 1
        if self.rejections >= MAX_REJECTIONS:
            self.over = True
            reasons = [*reasons, "连续 3 次不合格，这一轮到此为止"]
        return 200, {"status": "rejected", "reasons": reasons}


def keep(path: Path, value: object):
    """Write a round's file whole or not at all: a run stopped halfway leaves no half of one."""
    partial = path.with_name(path.name + ".partial")
    partial.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(partial, path)


def load(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise SystemExit(f"{path} cannot be read ({error}): delete its folder, and run plays that round again") from error


def case_print(case: dict) -> str:
    return server.mark(json.dumps(case, ensure_ascii=False, sort_keys=True))


def read(tool: str, answer: dict) -> dict:
    """How long a brief is as the model reads it (chars), and whether Hermes would keep it in a file and show the
    model only its beginning (spilled). The product's server says a brief as its JSON (line)."""
    text = json.dumps(answer, ensure_ascii=False)
    return {"chars": len(server.shown(NAMES[tool], text, answer)), "spilled": len(server.rendered(text, answer)) > server.SPILL}


def said(status: str) -> dict:
    """VideoCut's answer with a status and what it says with it (toolAnswer)."""
    return {"status": status, "message": MESSAGES[status]}


def handler(round_: Round) -> type[http.server.BaseHTTPRequestHandler]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def reply(self, status: int, answer: dict):
            raw = json.dumps(answer, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            # The film page's tools, which the server lists beside the planning tools: none here.
            self.reply(200 if self.path == "/v1/cut-tools" else 404, {"tools": []})

        def do_POST(self):
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
            except ValueError:
                body = None
            self.reply(*round_.handle(self.path, body))

        def log_message(self, *_args):
            pass

    return Handler


class Sockets(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


@contextlib.contextmanager
def serving(round_: Round, path: str | None = None):
    """The stand-in on a Unix socket, as the planning instance finds VideoCut's: yields the path. Without path, on a
    socket of its own; with one, on that path (VideoCut's own, open to every UID as its socket unit makes it)."""
    folder = None if path else tempfile.mkdtemp(prefix="vc-eval-")
    path = path or os.path.join(folder, "videocut.sock")
    if len(path.encode()) > 100:
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        raise OSError(f"{path} is too long for a Unix socket: set TMPDIR to a shorter folder")
    if not folder:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
    server = Sockets(path, handler(round_))
    if not folder:
        os.chmod(path, 0o666)  # noqa: S103 - as VideoCut's socket unit opens its own to every UID
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield path
    finally:
        server.shutdown()
        server.server_close()
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        else:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(path)


def film(case: dict, round_: Round) -> list[dict]:
    """The shots the plan asks for, in the film's order: each picture's first beats, as many as it has shots, put
    in shooting order (what the second step is told the program does with them)."""
    asked, answer = round_.briefs.get("shots"), round_.answers.get("shots")
    if not asked or not answer:
        return []
    cards = {c["id"]: (at, c) for at, c in enumerate(brief.numbered(case["cards"]))}
    shots = []
    for n, part in enumerate(asked["data"]["parts"], 1):
        level = case["music"]["parts"][n - 1]["level"]
        for picture in part["pictures"]:
            taken = []
            for beat in answer["parts"][f"段落{n}"][f"画面{picture['picture']}"]["beats"][:picture["shots"]]:
                name, _, number = beat.rpartition("/")
                at, card = cards[name]
                taken.append({"part": n, "level": level, "picture": picture["picture"], "beat": beat, "card": name,
                              "video": card["video"], "order": [at, int(number)],
                              "size": card["answer"]["beats"][int(number) - 1]["shot_size"],
                              "place": planrules.place(card["answer"])})
            shots += sorted(taken, key=lambda shot: shot["order"])
    return shots


def returns(places: list[str]) -> int:
    """How often the film comes back to a place it had left: 湖 山 湖 is one."""
    seen, last, back = set(), None, 0
    for place in places:
        if place != last:
            back += place in seen
            seen.add(place)
            last = place
    return back


def measure(case: dict, round_: Round) -> dict:
    """What a round did and what its plan is like, counted from the answers kept. The names follow the planning
    experiments' compare.py where it has the same count (sameCardNext, sameVideoNext)."""
    out = {"completed": {"outline", "shots"} <= round_.answers.keys(), "toolCalls": len(round_.calls),
           "outlineRejected": sum(1 for c in round_.calls if c["tool"] == "outline" and c["status"] == "rejected"),
           "shotsRejected": sum(1 for c in round_.calls if c["tool"] == "shots" and c["status"] == "rejected"),
           "briefChars": sum(c["chars"] for c in round_.calls if c["status"] == "brief"),
           "spilled": sum(1 for c in round_.calls if c.get("spilled")),
           # Only a variant with a second message has a moment the second step could come too early.
           "shotsEarly": sum(1 for c in round_.calls if c["tool"] in SECOND_STEP and c.get("message", 1) == 1)
           if round_.variant.second else None}
    outline = round_.answers.get("outline")
    if outline:
        scenes = [scene for part in outline["parts"] for scene in part["scenes"]]
        used = [card for scene in scenes for card in dict.fromkeys(scene["cards"])]
        out |= {"scenes": len(scenes), "cardReuse": len(used) - len(set(used)),
                "queryRepeats": len(scenes) - len({scene["query"] for scene in scenes}),
                "unmet": len(outline.get("unmet") or [])}
    shots = film(case, round_)
    if shots:
        pairs = list(itertools.pairwise(shots))
        climax = [shot for shot in shots if shot["level"] == CLIMAX]
        out |= {"shots": len(shots),
                "sameCardNext": sum(1 for a, b in pairs if a["card"] == b["card"]),
                "sameVideoNext": sum(1 for a, b in pairs if a["video"] == b["video"]),
                "sameSizeNext": sum(1 for a, b in pairs if a["size"] == b["size"]),
                # Only a film asked for in shooting order may not go back in time.
                "timeBack": sum(1 for a, b in pairs if b["order"] < a["order"]) if round_.request["chronological"] else None,
                "placeReturns": returns([shot["place"] for shot in shots]),
                "beatReuse": len(shots) - len({shot["beat"] for shot in shots}),
                "climaxFirstWide": climax[0]["size"] in WIDE if climax else None,
                "climaxNotWide": sum(1 for shot in climax if shot["size"] not in WIDE)}
    return out


def events(stream: str) -> list[dict]:
    """The command line's stream-json output: one event a line; a line that is not one is left out."""
    found = []
    for line in stream.splitlines():
        with contextlib.suppress(ValueError):
            event = json.loads(line)
            if isinstance(event, dict):
                found.append(event)
    return found


def results(stream: list[dict]) -> list[tuple[str, str]]:
    """Each tool result as the model was shown it, in the conversation's order: the tool it answers (as the command
    line names it, mcp__videocut__...) and its text. A result the command line made itself (is_error: the call
    never reached the server) is left out."""
    called: dict[str, str] = {}
    found = []
    for event in stream:
        content = (event.get("message") or {}).get("content") if event.get("type") in ("assistant", "user") else None
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                called[str(block.get("id"))] = str(block.get("name"))
            elif block.get("type") == "tool_result" and not block.get("is_error"):
                inner = block.get("content")
                found.append((called.get(str(block.get("tool_use_id")), ""), inner if isinstance(inner, str) else
                              "".join(part.get("text") or "" for part in inner or [] if isinstance(part, dict))))
    return found


def shown(stream: list[dict]) -> list[int]:
    """The length of each tool result the model was shown."""
    return [len(text) for _tool, text in results(stream)]


def changed(handed: list[dict], stream: list[dict]) -> bool:
    """Whether the model read a planning tool's result other than as the server handed it over (cut, or changed on
    the way): every such result in the conversation is, to the character, one the server noted for that tool. Nothing
    is paired by its place or told apart by its length, so a call that never reached the server, one asked twice or
    one the product's server gave up on (it says so in the brief's place, and notes that) is not mistaken for a cut."""
    noted = {(one["tool"], one["print"]) for one in handed}
    return any((tool, server.mark(text)) not in noted for tool, text in results(stream) if tool.startswith(server.PREFIX))


def notes(path: Path) -> list[dict]:
    """What the server noted of the results it handed over (videocut_plan_server.hand)."""
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


def code_print() -> str:
    """A print of the files a round is made from (SOURCES), so that any change to them is a change of conditions,
    whatever it changes."""
    digest = hashlib.sha256()
    for source in SOURCES:
        for path in sorted(source.rglob("*")) if source.is_dir() else [source]:
            if path.is_file() and "__pycache__" not in path.parts:
                digest.update(str(path.relative_to(HERE.parent)).encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()[:16]


def conditions(binary: str, model: str, effort: str, budget: float) -> dict:
    """What every round of a folder is played under, besides its case and variant."""
    version = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=60, check=False, env=cli_env())
    return {"model": model, "effort": effort, "budget": budget, "cli": version.stdout.strip(), "code": code_print()}


def begun(out: Path, now: dict) -> str:
    """Begin a folder of rounds under these conditions, or go on with it: what stands against that, if anything."""
    kept_as, rounds = out / "conditions.json", list((out / "runs").glob("*/run.json"))
    if not kept_as.exists():
        if rounds:
            return "rounds whose conditions were not recorded"
        out.mkdir(parents=True, exist_ok=True)
        keep(kept_as, now)
        return ""
    before = load(kept_as)
    other = [key for key in now if before.get(key) != now[key]]
    return f"rounds played with another {', '.join(other)}" if other else ""


def kept_files(folder: Path, record: dict, round_: "Round | None"):
    """A round's files: the answers the stand-in took, the briefs it built, and last its record, so that a folder
    with a record has the other two whole. The report counts a round again from these, never from briefs built anew."""
    keep(folder / "answers.json", round_.answers if round_ else {})
    keep(folder / "briefs.json", round_.briefs if round_ else {})
    keep(folder / "run.json", record)


def failed(case: dict, variant: Variant, folder: Path, *, model: str, effort: str, budget: float, error: str,
           round_: "Round | None" = None) -> dict:
    """The record of a round that could not be played or counted, kept like a played one: the report counts it as an
    error. The answers the stand-in took and the calls it answered stay, if the round got that far."""
    folder.mkdir(parents=True, exist_ok=True)
    record = {"case": case["name"], "variant": variant.name, "model": model, "effort": effort, "budget": budget,
              "casePrint": case_print(case), "completed": False, "stopped": None, "error": error,
              "calls": round_.calls if round_ else [], "film": []}
    kept_files(folder, record, round_)
    return record


def cli_env() -> dict[str, str]:
    """The environment a round's command line runs in."""
    return {**{key: value for key, value in os.environ.items() if not key.startswith("CLAUDE") or key in CLI_KEPT}, **CLI_ENV}


def message(text: str) -> str:
    """A user message as the command line reads it from stream-json input: one line, in the Agent SDK's shape."""
    return json.dumps({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None},
                      ensure_ascii=False) + "\n"


class Conversation:
    """The command line in one process, its messages written to its input and its events read as they come. A turn
    ends with its result event; the process ends once its input is closed. Past the deadline it is killed. Its
    standard error goes to errors, a file the caller owns."""

    def __init__(self, command: list[str], deadline: float, errors):
        self.deadline, self.lines, self.out, self.errors = deadline, queue.Queue(), [], errors
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors,
                                        text=True, encoding="utf-8", env=cli_env())
        self.reading = threading.Thread(target=self._read, daemon=True)
        self.reading.start()

    def _read(self):
        # Every line is kept as it is read, whoever waits for it: what the process printed is whole however it ended.
        with self.process.stdout:
            for line in self.process.stdout:
                self.out.append(line)
                self.lines.put(line)
        self.lines.put(None)

    def _next(self) -> str | None:
        """The next line out, or None once the process has closed its output. TimeoutError past the deadline."""
        try:
            return self.lines.get(timeout=max(0.0, self.deadline - time.perf_counter()))
        except queue.Empty:
            raise TimeoutError from None

    def _write(self, text: str, failed: list):
        try:
            self.process.stdin.write(text)
            self.process.stdin.flush()
        except (OSError, ValueError) as error:
            failed.append(error)

    def say(self, text: str) -> dict | None:
        """Send a message and wait for its turn's result event: None when the process ended without one. The
        message is written on a thread of its own: one that brings a brief is longer than a pipe holds, and a
        command line that does not read it would otherwise hold the round past its deadline (TimeoutError; killing
        the process then ends the write)."""
        failed: list = []
        writing = threading.Thread(target=self._write, args=(message(text), failed), daemon=True)
        writing.start()
        writing.join(timeout=max(0.0, self.deadline - time.perf_counter()))
        if writing.is_alive():
            raise TimeoutError
        if failed:
            return None
        while (line := self._next()) is not None:
            if result := next((event for event in events(line) if event.get("type") == "result"), None):
                return result
        return None

    def end(self):
        """Close the input and let the process finish what it prints."""
        with contextlib.suppress(OSError):
            self.process.stdin.close()
        while self._next() is not None:
            pass
        self.process.wait(timeout=max(1.0, self.deadline - time.perf_counter()))

    def kill(self):
        """End the process if it has not ended, and wait until all it printed is read."""
        self.process.kill()
        self.process.wait()
        with contextlib.suppress(OSError):
            self.process.stdin.close()
        self.reading.join(timeout=10)

    def stderr(self) -> str:
        self.errors.seek(0)
        return self.errors.read()


def play(case: dict, variant: Variant, folder: Path, *, model: str, effort: str, mcp_python: str, binary: str,
         budget: float, timeout: float) -> dict:
    """One round with the Claude Code command line, which reads no settings and has the four planning tools alone.
    Its messages go in as stream-json: the first, and a second one when the variant has it and it is due. Keeps the
    messages (prompt.txt, second.txt), the conversation (transcript.jsonl), the answers and the record (run.json)
    in folder."""
    round_ = Round(case, variant)
    try:
        return played(round_, folder, model=model, effort=effort, mcp_python=mcp_python, binary=binary,
                      budget=budget, timeout=timeout)
    except Exception as error:  # noqa: BLE001 - kept as an error with what the round has, not lost
        return failed(case, variant, folder, model=model, effort=effort, budget=budget,
                      error=f"{type(error).__name__}: {error}", round_=round_)


def played(round_: "Round", folder: Path, *, model: str, effort: str, mcp_python: str, binary: str, budget: float,
           timeout: float) -> dict:
    case, variant = round_.case, round_.variant
    folder.mkdir(parents=True, exist_ok=True)
    allowed = [NAMES[tool] for tool in ("outline", "shots")] if variant.push else list(TOOLS)
    prompt = round_.prompt()
    (folder / "prompt.txt").write_text(prompt, encoding="utf-8")
    error, stopped, said = "", None, 1
    with contextlib.ExitStack() as stack:
        path = stack.enter_context(serving(round_))
        config = folder / "mcp.json"
        config.write_text(json.dumps({"mcpServers": {"videocut": {
            "command": mcp_python, "args": [server.__file__, path, str(folder / "handed.jsonl")]}}}), encoding="utf-8")
        (folder / "handed.jsonl").unlink(missing_ok=True)
        began = time.perf_counter()
        errors = stack.enter_context(tempfile.TemporaryFile("w+", encoding="utf-8"))
        talk = Conversation(
            [binary, "-p", "--model", model, "--effort", effort, "--input-format", "stream-json", "--output-format",
             "stream-json", "--verbose", "--tools", "", "--setting-sources", "", "--mcp-config", str(config), "--strict-mcp-config",
             "--allowedTools", ",".join(f"mcp__videocut__{tool}" for tool in allowed),
             # The tools not allowed are not offered either: a pushing variant's model has no brief to ask for.
             *(["--disallowedTools", ",".join(f"mcp__videocut__{tool}" for tool in TOOLS if tool not in allowed)]
               if len(allowed) < len(TOOLS) else []),
             "--no-session-persistence", "--disable-slash-commands", "--system-prompt", SYSTEM,
             # The budget is the process's, all its messages together.
             "--max-budget-usd", str(budget)], began + timeout, errors)
        try:
            first = talk.say(prompt)
            # A first turn that failed (its budget spent, say) is not told more.
            if first is not None and not first.get("is_error"):
                with round_.lock:
                    second = round_.second()
                    if second is not None:
                        round_.message = said = 2
                if second is not None:
                    (folder / "second.txt").write_text(second, encoding="utf-8")
                    talk.say(second)
            talk.end()
        except (TimeoutError, subprocess.TimeoutExpired):
            stopped = "time"
        finally:
            talk.kill()
        seconds = round(time.perf_counter() - began, 1)
        (folder / "transcript.jsonl").write_text("".join(talk.out), encoding="utf-8")
        stream = events("".join(talk.out))
        results = [event for event in stream if event.get("type") == "result"]
        if not stopped and len(results) < said:
            error = (talk.stderr() or "".join(talk.out))[-500:] or "the command line ended without a result"
    cli = results[-1] if results else {}
    began_with = next((event for event in stream if event.get("subtype") == "init"), {})
    # Each result's usage is its own turn's; its cost is the whole process's so far. So what a round cost and used
    # is known only when every message said had its turn end: a round stopped in its second message would
    # otherwise be counted at the first's cost.
    whole = bool(results) and len(results) >= said
    usage = [event.get("usage") or {} for event in results]
    failed_turn = next((event for event in results if event.get("is_error")), {})
    stopped = stopped or STOPS.get(failed_turn.get("subtype"))
    if not error and changed(notes(folder / "handed.jsonl"), stream):
        error = "the model read a tool's result other than as the server handed it over"
    if not error and failed_turn and not stopped:
        error = str(failed_turn.get("result") or failed_turn.get("errors") or failed_turn.get("subtype"))[:500]
    # A round ends in one of three ways. With an error it could not be played as a member's is, and counts in
    # nothing. Stopped (for time, or by the command line at the budget) it was played and did not complete: it
    # counts, or a prompt that runs out of budget would look the better for it. Otherwise completed says the rest.
    record = {
        "case": case["name"], "variant": variant.name, "model": model, "effort": effort, "budget": budget,
        "casePrint": case_print(case), "cli": began_with.get("claude_code_version"), "promptChars": len(prompt),
        "rulesChars": sum(len(text) for text in round_.rules.values()), "messages": said, **measure(case, round_),
        "silent": str(cli.get("result") or "").strip() == SILENT, "usd": cli.get("total_cost_usd") if whole else None,
        "input": sum(turn.get(key) or 0 for turn in usage for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")) if whole else None,
        "output": sum(turn.get("output_tokens") or 0 for turn in usage) if whole else None,
        "turns": sum(event.get("num_turns") or 0 for event in results) if whole else None, "seconds": seconds,
        "stopped": stopped, "error": error, "calls": round_.calls, "film": film(case, round_)}
    kept_files(folder, record, round_)
    return record


# The table's columns: the record's key and its heading.
COLUMNS = (("completed", "完成"), ("halted", "被叫停"), ("outlineRejected", "大纲退回"), ("shotsRejected", "节拍退回"), ("toolCalls", "工具调用"),
           ("shotsEarly", "第二条消息前调第二步"), ("spilled", "超上限的 brief"), ("shots", "镜头"), ("sameCardNext", "同卡片相邻"), ("sameVideoNext", "同录像相邻"), ("sameSizeNext", "同景别相邻"),
           ("timeBack", "时间倒退"), ("placeReturns", "地点折返"), ("climaxFirstWide", "高潮首镜远/全景"),
           ("climaxNotWide", "高潮非远全景"), ("cardReuse", "卡片重复"), ("usd", "开销（美元）"), ("input", "输入 token"),
           ("output", "输出 token"), ("seconds", "耗时（秒）"))


def cell(values: list) -> str:
    """A column over a group's runs: how many of them for a yes or no, the mean for a number."""
    values = [v for v in values if v is not None]
    if not values:
        return "—"
    if all(isinstance(v, bool) for v in values):
        return f"{sum(values)}/{len(values)}"
    mean = statistics.fmean(values)
    return f"{mean:.0f}" if mean >= 100 else f"{mean:.2f}".rstrip("0").rstrip(".")


def table(records: list[dict]) -> str:
    """The runs by case and variant, one line a group. A round with an error (one that could not be played, or
    whose model read a result other than as it was handed over) counts under 出错 and in no other column. A round
    stopped for time or at the budget counts in every column it has a number for, 完成 among them."""
    groups: dict[tuple[str, str], list[dict]] = {}
    for record in records:
        groups.setdefault((record["case"], record["variant"]), []).append(record)
    lines = ["| 组 | 版本 | 次数 | 出错 | 入口提示词（字） | " + " | ".join(heading for _key, heading in COLUMNS) + " |",
             "|" + "---|" * (len(COLUMNS) + 5)]
    for (case, variant), runs in sorted(groups.items()):
        ok = [{**run, "halted": bool(run.get("stopped"))} for run in runs if not run.get("error")]
        entry = next((run["promptChars"] for run in runs if run.get("promptChars")), "—")
        lines.append(f"| {case} | {variant} | {len(ok)} | {len(runs) - len(ok)} | {entry} | "
                     + " | ".join(cell([run.get(key) for run in ok]) for key, _heading in COLUMNS) + " |")
    return "\n".join(lines)


def kept(out: Path, cases: list[dict]) -> list[dict]:
    """The rounds kept under out. A round of a case given is counted again, so that a count added or changed since
    it was played applies to it too: from the answers and the briefs kept with it, and never from briefs built anew,
    which would be today's code's. A round of a case that has changed since (its print), or kept without its briefs,
    keeps the counts it was played with."""
    by_name = {case["name"]: case for case in cases}
    records, stale = [], []
    for path in sorted((out / "runs").glob("*/run.json")):
        record = load(path)
        case = by_name.get(record["case"])
        if case is not None:
            if record.get("casePrint") == case_print(case) and (path.parent / "briefs.json").exists() and record["variant"] in VARIANTS:
                round_ = Round(case, VARIANTS[record["variant"]])
                round_.answers, round_.briefs = load(path.parent / "answers.json"), load(path.parent / "briefs.json")
                round_.calls = record["calls"]
                record |= {**measure(case, round_), "film": film(case, round_)}
            else:
                stale.append(path.parent.name)
        records.append(record)
    if stale:
        print(f"{len(stale)} rounds were played with another case than the one given, or kept without their briefs, "
              f"and keep the counts they were played with: {', '.join(stale[:3])}", file=sys.stderr)
    return records


def dry(cases: list[dict], variants: list[Variant]):
    """What the model reads before it writes the outline, without calling it."""
    print("| 组 | 版本 | 卡片 | 入口提示词（字） | 第一步 brief（字） | 其中规则（字） | 写大纲前共读（字） | 超过 Hermes 存盘上限 |")
    print("|---|---|---|---|---|---|---|---|")
    for case in cases:
        for variant in variants:
            round_ = Round(case, variant)
            entry = len(round_.prompt())
            # A pushing variant's first brief is in its first message, which entry counts.
            first = {"chars": 0, "spilled": False} if variant.push else read("brief", round_.brief("outline"))
            # The rules the first brief brings: a staged variant's alone. A second message's variant says the first
            # step's in its first message, which entry counts.
            rules = len(round_.rules["outline"]) if variant.staged else 0
            print(f"| {case['name']} | {variant.name} | {len(case['cards'])} | {entry} | {first['chars']} | {rules} | "
                  f"{entry + first['chars']} | {'是' if first['spilled'] else '否'} |")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.partition("\n")[0])
    parser.add_argument("what", choices=("dry", "run", "report"))
    parser.add_argument("--cases", nargs="*", default=[], type=Path, help="case files")
    parser.add_argument("--variants", nargs="*", default=list(VARIANTS), choices=list(VARIANTS))
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--out", type=Path, help="where run and report keep the rounds: a folder outside the repository")
    parser.add_argument("--model", default="claude-opus-5-5")
    parser.add_argument("--effort", default="high", choices=("low", "medium", "high", "xhigh", "max"))
    parser.add_argument("--mcp-python", default=os.environ.get("ANAS_VIDEOCUT_EVAL_MCP_PYTHON", ""),
                        help="a Python with the pinned MCP SDK (build/companion-mcp-sdk/bin/python)")
    parser.add_argument("--claude", default="claude", help="the Claude Code command line")
    parser.add_argument("--budget", type=float, default=2.0, help="the most one round may cost, in US dollars")
    parser.add_argument("--timeout", type=float, default=1800.0, help="seconds one round may take")
    parser.add_argument("--jobs", type=int, default=2, help="rounds played at the same time")
    parser.add_argument("--retry-errors", action="store_true",
                        help="play again the rounds kept with an error (not signed in, a socket, a timeout)")
    args = parser.parse_args(argv)
    cases, variants = [load_case(path) for path in args.cases], [VARIANTS[name] for name in args.variants]
    names = [case["name"] for case in cases]
    if len(set(names)) < len(names):
        parser.error("two cases have the same name, which names their rounds' folders")
    if args.what == "dry":
        dry(cases, variants)
        return 0
    if args.out is None:
        parser.error("run and report need --out, a folder outside the repository to keep the rounds in")
    if args.what == "run":
        binary = shutil.which(args.claude)
        if not binary or not args.mcp_python or not Path(args.mcp_python).exists():
            parser.error("run needs the claude command line and --mcp-python, a Python with the pinned MCP SDK")
        todo = [(case, variant, args.out / "runs" / f"{case['name']}-{variant.name}-{n}")
                for case in cases for variant in variants for n in range(1, args.repeats + 1)]
        if against := begun(args.out, conditions(binary, args.model, args.effort, args.budget)):
            parser.error(f"{args.out} keeps {against}: give another --out")
        kept_runs = {folder: load(folder / "run.json") for _case, _variant, folder in todo if (folder / "run.json").exists()}
        # A round kept is not played again, so it must be of this case as it is now.
        other = [folder.name for case, _variant, folder in todo
                 if folder in kept_runs and kept_runs[folder].get("casePrint") != case_print(case)]
        if other:
            parser.error(f"{args.out} keeps rounds of a case that has changed since ({', '.join(other[:3])}): give another --out")
        todo = [(case, variant, folder) for case, variant, folder in todo
                if folder not in kept_runs or (args.retry_errors and kept_runs[folder].get("error"))]

        def one(job):
            case, variant, folder = job
            try:
                record = play(case, variant, folder, model=args.model, effort=args.effort, mcp_python=args.mcp_python,
                              binary=binary, budget=args.budget, timeout=args.timeout)
            except Exception as error:  # noqa: BLE001 - one round's failure must not stop the others or the report
                record = failed(case, variant, folder, model=args.model, effort=args.effort, budget=args.budget,
                                error=f"{type(error).__name__}: {error}")
            print(f"{folder.name}: completed={record['completed']} stopped={record.get('stopped')} usd={record.get('usd')} "
                  f"seconds={record.get('seconds')} {record['error']}", file=sys.stderr, flush=True)

        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
            list(pool.map(one, todo))
    records = kept(args.out, cases)
    if not records:
        print(f"no runs under {args.out}", file=sys.stderr)
        return 1
    slim = [{key: value for key, value in record.items() if key not in ("calls", "film")} for record in records]
    keep(args.out / "results.json", slim)
    print(table(records))
    return 0


if __name__ == "__main__":
    sys.exit(main())
