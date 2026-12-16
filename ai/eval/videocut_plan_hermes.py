"""Planning prompt variants played through a member's own planning instance: Hermes and the gateway's model.

videocut_plan_eval.py plays a round with the Claude Code command line in place of Hermes. This plays it the way the
product does: the conversation is the member's planning instance (a second `hermes serve` in the member's sandbox,
with Hermes's system prompt and the videocut, memory and skill tools), reached as root's planner reaches it
(this checkout's ai/assistant/videocut-planner.py: Hermes's login, then session.create and prompt.submit on /api/ws;
for pushed also the round's job and token handed to the MCP server, and each submission confirmed), and the model
is the one the gateway sends it to. Only VideoCut is a stand-in, the same one (videocut_plan_eval.Round), listening
on VideoCut's own planning socket, which the planning instance binds when it starts.

It runs as root inside an A-NAS that can lend one member's planning instance, after videocut_plan_hermes_env.sh
setup (docs/development/ai-development.md, 经真实 Hermes 跑): that instance binds the stand-in's socket and reads a
copy of the planning policy, and the gateway logs whole messages (GATEWAY_LOG_MESSAGES=1), from which the tokens,
the cost and what the model was shown are read. One round at a time,
for a member has one planning instance. Before each round the member's Hermes home is what it was when the run began,
so that no round learns from another; after it, the planning instance is stopped. pushed, the product as it is,
has the planning instance run this checkout's MCP server, which setup copies beside the policy's copy (SERVED): the
installed one may be older. Every other variant has the model name the round in each call, so it needs an installed
server from before 改动 7 of docs/specs/videocut-plan-prompt.md. One that pushes the briefs has the two brief tools left
out of it (tools.exclude) for its rounds; baseline, which reads them, needs one that still has them, from before 改动 4.

The rounds are kept as videocut_plan_eval keeps them, under --out/runs, and its report reads them:

    python -m eval.videocut_plan_hermes run --cases <folder>/case-*.json --variants baseline pushed --repeats 3 \\
        --out <folder>/results-hermes --account alice
    python -m eval.videocut_plan_eval report --out <folder>/results-hermes

It costs money: every round is a planning conversation with the gateway's model, paid with the gateway's key.
"""

import argparse
import asyncio
import contextlib
import importlib.util
import itertools
import json
import os
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

from . import videocut_plan_eval as ev

PLANNER = str(ev.PLANNER)
# The stand-in's socket and the policy's copy, where videocut_plan_hermes_env.sh setup has the planning instance look
# for them; and VideoCut's own socket, which the stand-in must not take the place of.
SOCKET = "/run/vc-eval/videocut.sock"
POLICY = "/usr/lib/a-nas/assistant/managed-plan-eval/config.yaml"
PRODUCT_SOCKET = "/run/a-nas-videocut-assistant/assistant.sock"
GATEWAY_LOG = "/var/log/anas-assistant-gateway/requests.jsonl"
# Each member's Hermes home is <account>/hermes in it.
HOMES = Path("/srv/a-nas/data/assistant")
# The rotated logs the gateway keeps beside it, .1 the newest (backupCount in ai/assistant/gateway.py).
GATEWAY_LOGS_KEPT = 4
# What VideoCut asks of a round before it ends it (planning.go) and the planner waits (videocut-planner.py TURN).
TURN = 60 * 60
# DeepSeek's prices in US dollars a million tokens, https://api-docs.deepseek.com/quick_start/pricing (read
# 2026-12-14): input found in its cache, input not found, output; half of these off peak.
PRICES = {"deepseek-flash": (0.006, 0.3, 1.2), "deepseek-v4-pro": (0.044, 1.32, 3.96)}
# DeepSeek's peak, in UTC, Monday to Friday: 01:00 to 04:00 and 06:00 to 10:00. Its Chinese public holidays are off
# peak too; they are counted at the peak's price here, so the cost is never less than paid.
PEAK_HOURS = (range(1, 4), range(6, 10))
# The tools a pushing variant's planning instance leaves out: the program hands the briefs on itself.
BRIEF_TOOLS = (ev.NAMES["brief"], ev.NAMES["shots-brief"])
# The videocut server the planning policy runs, and the copy of this checkout's that videocut_plan_hermes_env.sh setup
# puts beside the policy's copy, which the product's variant runs.
INSTALLED = "/usr/lib/a-nas/assistant/anas_videocut_mcp.py"
SERVED = "/usr/lib/a-nas/assistant/managed-plan-eval/videocut/anas_videocut_mcp.py"


def load_planner(path: str):
    """The product's planner as a module, for its login and its JSON-RPC client."""
    spec = importlib.util.spec_from_file_location("videocut_planner", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def excluding(policy: str, tools: tuple[str, ...]) -> str:
    """The planning instance's policy with tools left out of the videocut server (Hermes's tools.exclude). The
    server's entry is videocut-mcp.yaml as scripts/lib/assistant-units.sh puts it under mcp_servers."""
    lines = policy.splitlines(keepends=True)
    start = next((n for n, line in enumerate(lines) if line.rstrip("\n") == "  videocut:"), None)
    if start is None:
        raise ValueError("the planning policy has no videocut server")
    # The entry runs to the next line that is not indented under it.
    end = next((n for n in range(start + 1, len(lines)) if lines[n].strip() and not lines[n].startswith("    ")), len(lines))
    entry = lines[start:end]
    at = next((n for n, line in enumerate(entry) if line.rstrip("\n") == "    tools:"), None)
    if at is None or any(line.strip().startswith(("include:", "exclude:")) for line in entry):
        raise ValueError("the planning policy's videocut server has no tools without a filter to leave some out of")
    entry.insert(at + 1, f"      exclude: [{', '.join(tools)}]\n")
    return "".join(lines[:start] + entry + lines[end:])


def served_from(policy: str, server: str) -> str:
    """The planning instance's policy with the videocut server run from another file."""
    line = f"    args: [{INSTALLED}]\n"
    if policy.count(line) != 1:
        raise ValueError(f"the planning policy does not run the videocut server from {INSTALLED} once")
    return policy.replace(line, f"    args: [{server}]\n")


@contextlib.contextmanager
def policy_for(variant: ev.Variant, path: str, server: str = SERVED):
    """The planning instance's policy as the variant needs it while its rounds are played, then as it was. A copy of
    it is kept beside it meanwhile: one still there is what a run killed outright did not put back, and is put back
    first, whatever the variant."""
    policy, before = Path(path), Path(f"{path}.before")
    if before.exists():
        put_back(policy, before)
    if not variant.push:
        yield
        return
    original = policy.read_text(encoding="utf-8")
    if variant.product:
        if not Path(server).is_file():
            raise FileNotFoundError(f"{server}: videocut_plan_hermes_env.sh setup copies this checkout's server there")
        changed = served_from(original, server)
    else:
        changed = excluding(original, BRIEF_TOOLS)
    ev.write_new(before, original)
    try:
        policy.write_text(changed, encoding="utf-8")
        yield
    finally:
        put_back(policy, before)


def put_back(policy: Path, before: Path):
    policy.write_text(before.read_text(encoding="utf-8"), encoding="utf-8")
    before.unlink()


def peak(t: float) -> bool:
    at = datetime.fromtimestamp(t, UTC)
    return at.weekday() < 5 and any(at.hour in hours for hours in PEAK_HOURS)


def cost(model: str, usage: dict, t: float) -> float | None:
    """What one request cost, from DeepSeek's usage: the input found in its cache and not, and the output."""
    if model not in PRICES or not usage:
        return None
    hit, miss, out = PRICES[model]
    if not peak(t):
        hit, miss, out = hit / 2, miss / 2, out / 2
    found = usage.get("prompt_cache_hit_tokens") or 0
    missed = usage.get("prompt_cache_miss_tokens")
    if missed is None:
        missed = (usage.get("prompt_tokens") or 0) - found
    return (found * hit + missed * miss + (usage.get("completion_tokens") or 0) * out) / 1e6


def spent(model: str, found: list[dict]) -> dict:
    """What a round's requests cost and used. A request the gateway could not forward (unreachable) or the model
    refused reached no model and costs nothing; it is counted under failedRequests. The cost is unknown when an
    answered request says no usage."""
    answered = [r for r in found if r.get("status") == 200]
    prices = [cost(model, r.get("usage") or {}, r["t"]) for r in answered]
    usage = [r.get("usage") or {} for r in answered]
    return {"usd": round(sum(prices), 4) if answered and None not in prices else None,
            "input": sum(u.get("prompt_tokens") or 0 for u in usage), "output": sum(u.get("completion_tokens") or 0 for u in usage),
            "turns": len(answered), "failedRequests": len(found) - len(answered)}


def reprice(out: Path, model: str) -> int:
    """Count again the cost and tokens of the rounds kept under out from their requests.jsonl."""
    counted = 0
    for path in sorted((out / "runs").glob("*/run.json")):
        kept = path.parent / "requests.jsonl"
        if not kept.exists():
            continue
        found = ev.events(kept.read_text(encoding="utf-8"))
        record = ev.record_at(path)
        record.update(spent(record.get("model") or model, found))
        path.write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
        counted += 1
    return counted


def requests(log: Path, account: str, began: float, ended: float) -> list[dict]:
    """The gateway's records of the member's requests to the model between began and ended, oldest first: from the
    rotated logs too, for with whole messages in it the log may be rotated during a round. All are opened, newest
    first, before any is read, and each file once: one the gateway rotates meanwhile is found again under the next
    name, and none is missed between two names."""
    found, opened = [], {}
    with contextlib.ExitStack() as files:
        for path in (log, *(Path(f"{log}.{n}") for n in range(1, GATEWAY_LOGS_KEPT + 1))):
            with contextlib.suppress(FileNotFoundError):
                lines = files.enter_context(path.open(encoding="utf-8"))
                at = os.fstat(lines.fileno())
                opened.setdefault((at.st_dev, at.st_ino), lines)
        for lines in reversed(opened.values()):
            for line in lines:
                with contextlib.suppress(ValueError):
                    record = json.loads(line)
                    if (record.get("account") == account and record.get("path") == "/v1/chat/completions"
                            and began <= (record.get("t") or 0) <= ended):
                        found.append(record)
    return found


def text_of(content: object) -> str:
    """A chat message's content as one string: as it is, or its text parts joined."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if isinstance(part, dict))
    return ""


def called(messages: list) -> list[tuple[str | None, dict]]:
    """The tool calls in a conversation's chat messages, each its id and its function: name and arguments."""
    return [(call.get("id"), call.get("function") or {}) for message in messages if isinstance(message, dict)
            for call in message.get("tool_calls") or []]


def model_calls(messages: list) -> list[tuple[str, object]]:
    """The tool calls in a conversation's chat messages, each its name and its arguments as the model wrote them."""
    return [(function.get("name", ""), function.get("arguments")) for _, function in called(messages)]


def shown(messages: list, tools: tuple[str, ...]) -> dict[str, int]:
    """The length of each result of the tools named, as the model was shown it, by its call's id: the chat messages
    of role tool, paired with the assistant's calls. A tool is named as the model's list names it, or by its own name
    at the end of that."""
    names = {id_: function.get("name", "") for id_, function in called(messages)}
    return {message.get("tool_call_id"): len(text_of(message.get("content"))) for message in messages
            if isinstance(message, dict) and message.get("role") == "tool"
            and any(names.get(message.get("tool_call_id"), "").endswith(tool) for tool in tools)}


def cut(round_: ev.Round, conversations: list[list], stopped: str | None = None) -> bool:
    """Whether the model was never shown a brief as long as the stand-in's imitation of Hermes says it is, in any of
    the round's requests (their messages): Hermes compresses a conversation grown long, and a brief may be whole only
    in the longest request or only in a later, shorter one. The two sides are not paired by their order: calls made
    together reach the stand-in in any, and one that the MCP server or Hermes answered itself never reaches it. A
    stopped round may lack its last brief: the gateway logs a request once it is answered, and the one that brought
    the brief was not."""
    for tool in ("brief", "shots-brief"):
        calls = [call for call in round_.calls if call["tool"] == tool]
        seen = {result for messages in conversations for result in shown(messages, (ev.NAMES[tool],)).items()}
        unseen = {call["chars"] for call in calls if call["status"] == "brief"} - {chars for _, chars in seen}
        if unseen and not (stopped and len({called for called, _ in seen}) < len(calls)):
            return True
    return False


async def turn(hermes, session: str, limit: float) -> tuple[str, str, str]:
    """(result, what went wrong, the model's last words) of a prompt's turn: until its message.complete, the
    connection closing, or limit seconds, as the planner waits for it."""
    deadline = time.monotonic() + limit
    while True:
        try:
            frame = await hermes.event(max(0.0, deadline - time.monotonic()))
        except TimeoutError:
            with contextlib.suppress(Exception):
                await hermes.call("session.interrupt", {"session_id": session})
            return "timeout", f"the conversation had not ended after {limit:.0f} s", ""
        kind, payload = frame.get("type"), frame.get("payload") or {}
        if kind == "closed":
            return "interrupted", payload.get("reason", "the connection closed"), ""
        if frame.get("session_id") not in (None, session) or kind != "message.complete":
            continue
        status, words = payload.get("status") or "complete", str(payload.get("text") or "")
        if status == "complete":
            return "complete", "", words
        said = payload.get("error") or payload.get("failure_reason") or words
        return "error", f"{status}: {said}"[:500], words


async def converse(planner, round_: ev.Round, folder: Path, account: str, limit: float) -> tuple[str, int, str]:
    """The round's conversation with the member's planning instance: (what went wrong, messages said, the model's
    last words). A variant's second message goes into the same conversation once the first turn ended well. The
    product's variant has its submissions confirmed as the planner's conversation does. Late when limit seconds were
    not enough."""
    token = await asyncio.to_thread(planner.login, account)
    hermes = await planner.connect(account, token)
    said, words = 1, ""
    try:
        await hermes.start()
        await hermes.call("client.capabilities", {"server_requests": True})
        created = await hermes.call("session.create", {"cols": 100})
        session = created.get("session_id")
        if not isinstance(session, str):
            return f"session.create answered {json.dumps(created, ensure_ascii=False)[:200]}", said, words
        await hermes.call("session.title", {"session_id": session, "title": f"剪辑规划评测 · {folder.name} · {time.time():.0f}"})
        with planner.submitting(hermes, session, account, round_.claim) if round_.variant.product else contextlib.nullcontext():
            deadline = time.monotonic() + limit
            text = round_.prompt()
            while True:
                await hermes.call("prompt.submit", {"session_id": session, "text": text})
                result, wrong, words = await turn(hermes, session, deadline - time.monotonic())
                if result == "timeout":
                    raise ev.Late(wrong)
                if result != "complete":
                    return wrong, said, words
                with round_.lock:
                    text = round_.second()  # none after the second message
                    if text is None:
                        return "", said, words
                    round_.message = said = 2
                (folder / "second.txt").write_text(text, encoding="utf-8")
    finally:
        await hermes.close()


def reset(home: Path, kept: Path):
    """The member's Hermes home as it was when it was copied to kept. The planning instance is stopped first, so that
    nothing writes to it meanwhile."""
    for item in home.iterdir():
        subprocess.run(["/usr/bin/rm", "-rf", "--", str(item)], check=True)
    subprocess.run(["/usr/bin/cp", "-a", f"{kept}/.", str(home)], check=True)


def copy(home: Path, to: Path):
    """A whole copy of the member's Hermes home at to, or none: a copy cut short stays under another name."""
    partial = to.with_name(to.name + ".partial")
    subprocess.run(["/usr/bin/rm", "-rf", "--", str(partial)], check=True)
    subprocess.run(["/usr/bin/cp", "-a", str(home), str(partial)], check=True)
    os.replace(partial, to)


@contextlib.contextmanager
def alone(*folders: Path):
    """Held while a run plays: one run at a time with what it changes, the member's Hermes home, the stand-in's
    socket's folder and the policy's, each folder locked once. The locks are the process's, and go with it however it
    ends. Refused names a folder another run holds."""
    with contextlib.ExitStack() as held:
        for folder in dict.fromkeys(os.path.realpath(folder) for folder in folders):
            opened = os.open(folder, os.O_RDONLY)
            held.callback(os.close, opened)
            try:
                ev.fcntl.flock(opened, ev.fcntl.LOCK_EX | ev.fcntl.LOCK_NB)
            except OSError:
                raise ev.Refused(folder) from None
        yield


def stop(account: str):
    subprocess.run(["/usr/bin/systemctl", "stop", f"anas-assistant-plan@{account}.service"], check=False)


def play(planner, case: dict, variant: ev.Variant, folder: Path, *, account: str, model: str, socket: str,
         log: Path, home: Path, kept: Path, limit: float) -> dict:
    """One round through the planning instance. Keeps the messages (prompt.txt, second.txt), the gateway's records of
    the round's requests (requests.jsonl), the answers and the record (run.json) in folder."""
    round_ = ev.Round(case, variant)
    folder.mkdir(parents=True, exist_ok=True)
    prompt = round_.prompt()
    (folder / "prompt.txt").write_text(prompt, encoding="utf-8")
    (folder / "second.txt").unlink(missing_ok=True)  # an earlier try's
    stop(account)
    reset(home, kept)
    began, clock, stopped, ended = time.time(), time.perf_counter(), None, []

    async def conversation():
        try:
            return await converse(planner, round_, folder, account, limit)
        finally:
            # Hermes looks back on a conversation once it has ended, with a request or two of its own, until the
            # planning instance is stopped: those are not the round's.
            ended.append(time.time())

    try:
        with ev.serving(round_, socket):
            error, said, words = asyncio.run(conversation())
    except ev.Late:
        # It was played and did not complete: it counts, as the command line's rounds stopped for time do.
        error, said, words, stopped = "", round_.message, "", "time"
    except Exception as broken:  # noqa: BLE001 - kept as the round's error with what the round has
        error, said, words = f"{type(broken).__name__}: {broken}", round_.message, ""
    finally:
        stop(account)
    seconds = round(time.perf_counter() - clock, 1)
    # The gateway writes a request's record once its answer has gone back, before Hermes reads the answer.
    found = requests(log, account, began, ended[0] if ended else time.time())
    (folder / "requests.jsonl").write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in found), encoding="utf-8")
    conversations = [r["messages"] for r in found if isinstance(r.get("messages"), list)]
    longest = max(conversations, key=len, default=[])
    if not error and round_.broke:
        error = f"the evaluation's own stand-in failed: {'; '.join(round_.broke)}"[:500]
    if not error and not found:
        error = f"the gateway's log has no request of {account}'s in this round"
    record = {
        "case": case["name"], "variant": variant.name, "model": model, "effort": "hermes", "budget": None,
        "cli": "hermes", "promptChars": len(prompt),
        "rulesChars": sum(len(text) for text in round_.rules.values()), "messages": said, **ev.measure(case, round_),
        "unmetMisplaced": ev.misplaced(model_calls(longest)) if longest else None,
        "silent": words.strip() == ev.SILENT,
        **spent(model, found), "seconds": seconds,
        "stopped": stopped, "error": error or ("a brief was cut before the model read it" if conversations and cut(round_, conversations, stopped) else ""),
        "calls": round_.calls, "film": ev.film(case, round_)}
    ev.keep_round(folder, round_)
    (folder / "run.json").write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
    return record


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.partition("\n")[0])
    parser.add_argument("what", choices=("run", "reprice"), help="run plays rounds; reprice counts the kept rounds' "
                        "cost and tokens again from their requests.jsonl")
    parser.add_argument("--cases", nargs="+", default=[], type=Path, help="case files")
    parser.add_argument("--variants", nargs="+", default=["baseline"], choices=[name for name, v in ev.VARIANTS.items() if not v.staged])
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--out", type=Path, required=True, help="where the rounds are kept: a folder outside the repository")
    parser.add_argument("--account", help="the member whose planning instance plays the rounds")
    parser.add_argument("--model", default="deepseek-flash", choices=list(PRICES), help="the gateway's model, as its policy names it")
    parser.add_argument("--planner", default=PLANNER)
    parser.add_argument("--socket", default=SOCKET, help="the stand-in's socket, which setup has the planning instance bind")
    parser.add_argument("--policy", default=POLICY, help="the copy of the managed policy that setup has the planning instance read")
    parser.add_argument("--gateway-log", type=Path, default=Path(GATEWAY_LOG))
    parser.add_argument("--timeout", type=float, default=TURN, help="seconds one round may take")
    parser.add_argument("--retry-errors", action="store_true", help="play again the rounds kept with an error")
    args = parser.parse_args(argv)
    if args.what == "reprice":
        print(f"{reprice(args.out, args.model)} rounds counted again", file=sys.stderr)
        return 0
    if not args.cases or not args.account:
        parser.error("run needs --cases and --account")
    if os.geteuid() != 0:
        parser.error("run as root inside the throwaway A-NAS: it logs in as root's planner and stops units")
    if os.path.realpath(args.socket) == os.path.realpath(PRODUCT_SOCKET):
        parser.error(f"{args.socket} is VideoCut's own socket, which the stand-in would take from every member")
    if not Path(args.socket).parent.is_dir() or not Path(args.policy).is_file():
        parser.error(f"{args.socket} or {args.policy} has no place here: run videocut_plan_hermes_env.sh setup first")
    cases = [ev.load_case(path) for path in args.cases]
    home = HOMES / args.account / "hermes"
    if not home.is_dir():
        parser.error(f"{home} is not there: is {args.account} a member with VNAS?")
    try:
        with alone(home, Path(args.socket).parent, Path(args.policy).parent):
            return played(args, cases, home, parser)
    except ev.Refused as held:
        parser.error(f"another run is playing with {held}: wait for it, or stop it")


def played(args: argparse.Namespace, cases: list[dict], home: Path, parser: argparse.ArgumentParser) -> int:
    """A run's rounds, alone with the member's home, the stand-in's socket and the policy."""
    # A folder holds one comparison and what it was made with, as the command line's does (videocut_plan_eval's
    # plan.json): a run goes on with a folder only when its arguments, cases and code are the same.
    made_from = ev.code_print() + ev.server.mark(Path(__file__).read_text(encoding="utf-8") + Path(args.planner).read_text(encoding="utf-8"))
    plan = {"args": {"variants": list(dict.fromkeys(args.variants)), "repeats": args.repeats, "model": args.model,
                     "account": args.account, "timeout": args.timeout, "planner": str(args.planner), "policy": str(args.policy),
                     "socket": str(args.socket)}, "code": made_from, "cases": cases}
    args.out = Path(os.path.abspath(args.out))
    planned, kept = args.out / "plan.json", args.out / "hermes-home"
    if planned.exists():
        if ev.record_at(planned, "a folder's plan") != json.loads(json.dumps(plan)):
            parser.error(f"{args.out} was begun with other arguments, cases or code: give another --out")
    elif args.out.exists() and any(args.out.iterdir()):
        parser.error(f"{args.out} is not empty and has no plan.json: give another --out")
    else:
        args.out.mkdir(parents=True, exist_ok=True)
        ev.write_new(planned, json.dumps(plan, ensure_ascii=False, indent=1))
    planner = load_planner(args.planner)
    stop(args.account)
    if not kept.exists():
        # The home every round begins with: the member's when the first run began.
        copy(home, kept)
    # The member's home now, which this run puts back however it ends: since the first run they may have used VNAS. One
    # still there is what a run killed outright did not put back.
    before = args.out / "hermes-home-before"
    if not before.exists():
        copy(home, before)
    try:
        rounds(args, plan, cases, planner, home, kept)
    finally:
        stop(args.account)
        reset(home, before)
        subprocess.run(["/usr/bin/rm", "-rf", "--", str(before)], check=True)
    return 0


def rounds(args: argparse.Namespace, plan: dict, cases: list[dict], planner, home: Path, kept: Path):
    """Play the rounds of the folder's plan that are not there yet."""
    # The variants take turns, so that the time of day and the gateway's state favour none of them.
    for n, case, name in itertools.product(range(1, args.repeats + 1), cases, plan["args"]["variants"]):
        variant = ev.VARIANTS[name]
        folder = args.out / "runs" / f"{case['name']}-{name}-{n}"
        if (folder / "run.json").exists():
            old = ev.record_at(folder / "run.json")
            if not (args.retry_errors and old.get("error")):
                continue
        with policy_for(variant, args.policy):
            record = play(planner, case, variant, folder, account=args.account, model=args.model,
                          socket=args.socket, log=args.gateway_log, home=home, kept=kept, limit=args.timeout)
        print(f"{folder.name}: completed={record['completed']} usd={record['usd']} turns={record['turns']} "
              f"seconds={record['seconds']} {record['stopped'] or record['error']}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    sys.exit(main())
