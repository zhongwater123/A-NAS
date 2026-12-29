"""Root's planner hands a planning round to the member's planning instance as one conversation
(ai/assistant/montage-planner.py, docs/architecture/montage-planning-session.md).

The montage center, the Host Agent, the model's gateway and the planning instance's login are stand-ins on Unix sockets;
a scripted connection stands in for the websockets of the assistant's runtime.
"""

import asyncio
import importlib.util
import json
import os
import shutil
import socketserver
import sys
import tempfile
import threading
import unittest
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

AI = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("montage_planner", AI / "assistant" / "montage-planner.py")
planner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(planner)

# What the montage center answers when a member has nothing to plan, as its own tests read it.
SAMPLE = json.loads((AI / "tests" / "fixtures" / "montage-no-work.json").read_text(encoding="utf-8"))
NO_WORK = SAMPLE["status"], SAMPLE["body"]
ROUND, JOB, TOKEN, SECRET = "round:" + "A" * 26, "job:" + "B" * 26, "0123456789abcdef" * 2, "f" * 64
CLAIM = {"roundId": ROUND, "jobId": JOB, "attemptToken": TOKEN, "template": "plan-v2", "targetSeconds": 12, "project": "海边"}
STORED = "20261120_120000_abcdef"
WEEK = 7 * 24 * 3600  # a grant's life, as the member was promised
SESSION = {"session_id": "s1", "stored_session_id": STORED}


def event(kind, session="s1", **payload):
    return {"method": "event", "params": {"type": kind, "session_id": session, "payload": payload}}


TOOL = event("tool.start", name="mcp__montage__montage_brief")
COMPLETE = event("message.complete", status="complete", text="[SILENT]")
FAILED = event("message.complete", status="error", error="the gateway answered 502")
CLOSED = None


class Hermes:
    """The planning instance's /api/ws: answers each call, and the prompt with the events of its turn."""

    def __init__(self, test):
        self.test, self.inbox = test, asyncio.Queue()
        self.push(*test.greeting)

    def push(self, *messages):
        for message in messages:
            self.inbox.put_nowait(message)

    def __aiter__(self):
        return self

    async def __anext__(self):
        message = await self.inbox.get()
        if message is CLOSED:
            raise StopAsyncIteration
        return json.dumps(message)

    async def close(self):
        self.push(CLOSED)

    async def send(self, raw):
        message = json.loads(raw)
        if "method" not in message:
            self.test.journal.append(("answered", message))
            return
        method = message["method"]
        self.test.journal.append((method, message["params"]))
        if method == "prompt.submit":
            self.test.counted = self.test.counts()
        if (result := self.test.results.get(method, {})) is None:
            self.push({"id": message["id"], "error": {"code": 4002, "message": "refused"}})
            return
        self.push({"id": message["id"], "result": result})
        if method == "prompt.submit":
            self.push(*self.test.turn)


class PlannerTests(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("markers", "grants", "tokens", "plan"):
            (self.root / name).mkdir(mode=0o700)
        self.said = []
        self.enterContext(patch.multiple(
            planner, MARKERS=str(self.root / "markers"), GRANTS=str(self.root / "grants"), TOKENS=str(self.root / "tokens"),
            STATE=str(self.root / "state" / "state.json"), MONTAGE=str(self.root / "montage.sock"),
            MODEL=str(self.root / "model.sock"), HOST_SOCKET=str(self.root / "host.sock"),
            PLAN_SOCKETS=str(self.root / "plan"), PROMPTS=str(AI / "anas_montage" / "prompts"),
            START=10, CALL=10, TURN=10, REVIEW=10,  # reached only when something is broken
            pwd=SimpleNamespace(getpwnam=lambda account: SimpleNamespace(pw_uid=self.uids[account])), say=self.said.append))
        client = SimpleNamespace(unix_connect=lambda *args, **options: self.connect(*args, **options))
        self.enterContext(patch.dict(sys.modules, {"websockets.asyncio.client": client}))
        self.now = datetime.now(UTC).timestamp()
        self.uids, self.names = {}, {}
        # Everything asked of the stand-ins, in order; and how each answers.
        self.journal, self.counted = [], None
        self.replies = {}
        self.started, self.login, self.model = 204, 200, 200
        self.claimed = lambda: None  # what happens while a round is claimed
        self.cookies = [("Set-Cookie", "other=1"), ("Set-Cookie", "hermes_session_at=access; Path=/; HttpOnly")]
        self.greeting, self.results = [event("gateway.ready")], {"session.create": SESSION}
        self.turn = [TOOL, COMPLETE, event("review.summary")]
        self.serve("montage.sock", self.montage)
        self.serve("host.sock", lambda _path, _headers, body: (200, [], {"username": self.names.get(body["uid"])}))
        self.serve("model.sock", lambda *_: (self.model, [], None))

    def serve(self, name, answer):
        """An HTTP server on a Unix socket: answer(path, headers, body) gives (status, headers, body), or None to hang up."""

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_request(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                status, headers, out = answer(self.path, self.headers, json.loads(body) if body else None)
                if status is None:
                    return
                data = b"" if out is None else json.dumps(out).encode()
                self.send_response(status)
                for header in (*headers, ("Content-Length", str(len(data)))):
                    self.send_header(*header)
                self.end_headers()
                if data:
                    self.wfile.write(data)

            do_GET = do_POST = handle_request

        server = socketserver.ThreadingUnixStreamServer(str(self.root / name), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def montage(self, path, headers, body):
        account = headers["X-A-NAS-Account"]
        if path == "/v1/rounds/claim":
            self.journal.append(("claim", account))
            self.claimed()
            status, reply = self.replies.get(account, NO_WORK)
            return status, [], reply
        self.journal.append((path.removeprefix(f"/v1/rounds/{ROUND}/"), body))
        return self.started if path.endswith("/started") else 204, [], None

    async def connect(self, path, url, **_options):
        self.journal.append(("connect", path, url))
        return Hermes(self)

    def member(self, account, *, waiting=0, issued=None, rounds=5):
        """A member who may plan, with a job waiting for so many seconds, and the planning instance's login."""
        self.uids[account] = 20100 + len(self.names)
        self.names[self.uids[account]] = account
        issued = datetime.fromtimestamp(self.now - 60 if issued is None else issued, UTC).isoformat()
        for path, text in ((Path(planner.GRANTS, account), json.dumps({"issuedAt": issued, "rounds": rounds})),
                           (self.root / "tokens" / f"{account}.env", f"OTHER=1\nHERMES_DASHBOARD_SESSION_TOKEN={SECRET}\n"),
                           (self.root / "markers" / account, "")):
            path.write_text(text)
            path.chmod(0o600)
        os.utime(path, (self.now - waiting,) * 2)

        def login(path, _headers, body):
            self.journal.append(("login", account, path, body))
            return self.login, self.cookies, None

        if not (self.root / "plan" / f"{account}.sock").exists():
            self.serve(f"plan/{account}.sock", login)
        return f"{account}|{issued}"

    def counts(self):
        try:
            return json.loads(Path(planner.STATE).read_text())["counts"]
        except FileNotFoundError:
            return {}

    def cycle(self):
        """What one look of the planner's asked."""
        self.journal.clear()
        planner.Planner().cycle(self.now)
        return list(self.journal)

    def claims(self):
        return [entry[1] for entry in self.journal if entry[0] == "claim"]

    def test_a_round_is_held_as_one_conversation_and_reported(self):
        """One round on the whole device at a time, for the member who waits longest."""
        self.member("bob", waiting=10)
        grant = self.member("alice", waiting=60)
        self.replies = {"alice": (200, CLAIM), "bob": (200, CLAIM)}
        self.turn = [{"id": "r1", "method": "approval", "params": {}}, {"id": "r2", "method": "clipboard", "params": {}},
                     event("message.complete", session="s2", status="error"), *self.turn]
        template = (AI / "anas_montage" / "prompts" / "plan-v2.md").read_text(encoding="utf-8")
        for field, value in (("$job_id", JOB), ("$token", TOKEN), ("$round_id", ROUND), ("$target", "12")):
            template = template.replace(field, value)
        self.assertEqual(self.cycle(), [
            ("claim", "alice"),
            ("login", "alice", "/auth/password-login", {"provider": "basic", "username": "alice", "password": SECRET}),
            ("connect", str(self.root / "plan" / "alice.sock"), "ws://127.0.0.1:9120/api/ws?token=access"),
            ("client.capabilities", {"server_requests": True}),
            ("session.create", {"cols": 100}),
            ("session.title", {"session_id": "s1", "title": "剪辑规划 · 海边"}),
            # No model call without a recorded start, and none that is not counted.
            ("started", {"runRef": STORED}),
            ("prompt.submit", {"session_id": "s1", "text": template}),
            ("answered", {"jsonrpc": "2.0", "id": "r1", "result": {"choice": "deny"}}),
            ("answered", {"jsonrpc": "2.0", "id": "r2",
                          "error": {"code": -32601, "message": "the planner answers no such request"}}),
            ("end", {"result": "complete", "outcome": "complete"})])
        self.assertEqual((self.counted, self.counts()), ({grant: 1}, {grant: 1}))
        self.assertEqual(self.said[-1], f"alice: the background review of round {ROUND} reported")

    def test_who_is_asked_for_a_round(self):
        """Members with a job, a grant that lasts, rounds left, VNAS and an account in use, the longest waiting first."""
        self.member("expired", issued=self.now - WEEK - 1)
        self.member("early", issued=self.now + 60)
        self.member("spent", rounds=0)
        for account in ("tokenless", "unmarked", "system", "deleted", "renamed", "replaced"):
            self.member(account)
        (self.root / "tokens" / "tokenless.env").unlink()
        (self.root / "markers" / "unmarked").unlink()
        self.names[1000], self.uids["system"] = "system", 1000
        self.names[self.uids["renamed"]] = "somebody"
        del self.uids["deleted"]
        self.member("alice", waiting=10)
        self.member("bob", waiting=20, issued=self.now - WEEK + 60)
        asked, montage = [], planner.montage

        def revoking(account, route):
            """While bob is asked, another member's grant is replaced."""
            asked.append(account)
            self.member("replaced", issued=self.now - 30)
            return montage(account, route)

        with os.scandir(planner.MARKERS) as entries:
            markers = [SimpleNamespace(name="gone", stat=Mock(side_effect=FileNotFoundError)), *entries]
        with patch.object(planner.os, "scandir") as scandir, patch.object(planner, "montage", revoking):
            scandir.return_value.__enter__.return_value = markers
            self.cycle()
        self.assertEqual(asked, ["bob", "alice"])
        shutil.rmtree(planner.MARKERS)  # before the montage service first ran
        self.assertEqual(self.cycle(), [])

    def test_a_grant_counts_only_as_roots_own_file_in_roots_own_directory(self):
        """What anybody else could have written is no grant: it would let them have a member's VNAS plan."""

        def linked(path):
            path.symlink_to(path.rename(self.root / f"{path.parent.name}-{path.name}-elsewhere"))

        spoilt = [("", lambda path: None), ("its group may write it", lambda path: path.chmod(0o660)),
                  ("anyone may write it", lambda path: path.chmod(0o606)), ("a link", linked),
                  ("its group may write the directory", lambda path: path.parent.chmod(0o770)),
                  ("a linked directory", lambda path: linked(path.parent)),
                  *((text[:40], lambda path, text=text: path.write_text(text)) for text in (
                      "[]", "{", '{"issuedAt": 5, "rounds": 5}', '{"issuedAt": "2026-11-18T10:00:00+00:00"}', "x" * 5000))]
        for n, (why, spoil) in enumerate(spoilt):
            grants = self.root / f"grants{n}"
            grants.mkdir(mode=0o700)
            with self.subTest(why), patch.object(planner, "GRANTS", str(grants)):
                self.member("alice")
                spoil(grants / "alice")
                self.assertEqual(self.cycle(), [] if why else [("claim", "alice")])
        self.member("alice")
        with patch.object(planner.os, "geteuid", return_value=os.geteuid() + 1):
            self.assertEqual(self.cycle(), [])

    def test_a_grant_gives_its_rounds_and_old_counts_are_forgotten(self):
        self.member("alice", rounds=2)
        self.replies["alice"] = (200, CLAIM)
        self.assertEqual([bool(self.cycle()) for _ in range(3)], [True, True, False])
        self.now += WEEK + 60
        grant = self.member("alice")
        self.assertTrue(self.cycle())
        self.assertEqual(self.counts(), {grant: 1})

    def test_a_round_that_cannot_start_is_abandoned_uncounted(self):
        self.member("alice")
        self.replies["alice"] = (200, CLAIM)
        for name, changes, failure, outcome in (
            ("the model's gateway fails", {"model": 502}, "unreachable", "VNAS 的模型连不上"),
            ("the instance hangs up", {"login": None}, "unreachable", "VNAS 的规划进程连不上"),
            ("the instance refuses the login", {"login": 403}, "error", "403"),
            ("the login sets no session", {"cookies": []}, "error", "no session"),
            ("no connection", {"connect": Mock(side_effect=ConnectionRefusedError)}, "unreachable", "/api/ws"),
            ("the instance stops", {"greeting": [CLOSED]}, "unreachable", "closed the connection"),
            ("no conversation", {"results": {"session.create": None}}, "error", "session.create"),
            ("a conversation without its stored id", {"results": {"session.create": {"session_id": "s1"}}}, "error",
             "session.create"),
            *((f"claim {broken}", {"replies": {"alice": (200, {**CLAIM, **broken})}}, "error", "cannot be planned here")
              for broken in ({"template": "../x"}, {"template": "plan-v9"}, {"jobId": "job:short"},
                             {"attemptToken": TOKEN + "\n$x"}, {"targetSeconds": True}, {"targetSeconds": 3601})),
            # These two stay as they are left: the secret is read before the instance is asked.
            ("no instance", {"claimed": (self.root / "plan" / "alice.sock").unlink}, "unreachable", "VNAS 的规划进程连不上"),
            ("a secret others may write", {"claimed": lambda: (self.root / "tokens" / "alice.env").chmod(0o666)}, "error",
             "secret cannot be read"),
        ):
            with self.subTest(name), patch.multiple(self, **changes):
                *before, (last, report) = self.cycle()
                self.assertEqual((last, report["failure"]), ("abandon", failure))
                self.assertIn(outcome, report["outcome"])
                self.assertFalse({"started", "prompt.submit", "end"} & {entry[0] for entry in before})
                self.assertEqual(self.counts(), {})

    def test_a_round_no_longer_standing_gets_no_prompt(self):
        self.member("alice")
        self.replies["alice"] = (200, CLAIM)
        self.started = 409
        self.assertEqual(self.cycle()[-1], ("started", {"runRef": STORED}))
        self.assertEqual(self.counts(), {})

    def test_a_round_that_planned_nothing_is_given_back(self):
        self.member("alice")
        self.replies["alice"] = (200, CLAIM)
        failed = "error: the gateway answered 502"
        for name, changes, limit, result, outcome, counted in (
            ("failed before a montage tool", {"turn": [event("tool.start", name="memory"), FAILED]}, 10, "error", failed, 0),
            ("failed after one", {"turn": [TOOL, FAILED]}, 10, "error", failed, 1),
            ("complete without one", {"turn": [COMPLETE, CLOSED]}, 10, "complete", "complete", 1),
            ("cut off after one", {"turn": [TOOL, CLOSED]}, 10, "interrupted", "the planning instance closed the connection", 1),
            ("without an end", {"turn": []}, 0, "timeout", "the conversation had not ended after 0 s", 0),
            ("never taken", {"results": {**self.results, "prompt.submit": None}}, 10, "error",
             'Broken: prompt.submit: {"code": 4002, "message": "refused"}', 0),
        ):
            with self.subTest(name), patch.multiple(self, **changes), patch.multiple(planner, TURN=limit, REVIEW=0):
                shutil.rmtree(self.root / "state", ignore_errors=True)
                journal = self.cycle()
                self.assertEqual(journal[-1], ("end", {"result": result, "outcome": outcome}))
                self.assertEqual(("session.interrupt", {"session_id": "s1"}) in journal, result == "timeout")
                self.assertEqual(sum(self.counts().values()), counted)

    def test_an_answer_that_may_stand_for_a_round_ends_the_look(self):
        self.member("alice", waiting=10)
        self.member("bob")
        for reply in ((409, {"error": {"code": "round_over"}}), (409, {}), (409, {"error": "invalid"}), (500, NO_WORK[1]),
                      (200, {"roundId": "invalid"})):
            with self.subTest(reply=reply):
                self.replies["alice"] = reply
                self.assertEqual(self.cycle(), [("claim", "alice")])

    def test_a_montage_center_that_does_not_answer_is_asked_later_and_later(self):
        both = ["alice", "bob"]
        self.member("alice", waiting=10)
        self.member("bob")
        loop = planner.Planner()

        def look(seconds, answering):
            self.replies["bob"] = NO_WORK if answering else (503, {})
            self.journal.clear()
            loop.cycle(self.now + seconds)
            return self.claims()

        # That alice had nothing to plan does not shorten the waits: 2, 4, 8 and then 15 minutes.
        for at, wait in ((0, 120), (120, 240), (360, 480), (840, 900), (1740, 900)):
            self.assertEqual((look(at, False), look(at + wait - 1, True)), (both, []), at)
        self.member("alice", waiting=10, issued=self.now + 1741)
        self.assertEqual(look(1742, True), both, "a grant registered since is tried at once")
        socket, stopped = self.root / "montage.sock", self.root / "stopped"
        socket.rename(stopped)
        self.assertEqual(look(1743, True), [], "the service is down: there is no socket")
        stopped.rename(socket)
        self.assertEqual([look(at, True) for at in (1862, 1863)], [[], both], "and the waits begin again")

    def test_notes_that_do_not_read_as_written_do_not_stop_planning(self):
        grant = self.member("alice")
        Path(planner.STATE).parent.mkdir()
        for damaged in ("{", "[]", '{"counts": []}', json.dumps({"counts": {grant: "many"}})):
            with self.subTest(notes=damaged):
                Path(planner.STATE).write_text(damaged)
                self.assertEqual(self.cycle(), [("claim", "alice")])

    def test_one_failed_look_does_not_stop_the_planner(self):
        with (patch.object(planner.Planner, "cycle", side_effect=[OSError("the disk"), KeyboardInterrupt]) as cycle,
              patch.object(planner.time, "sleep"), self.assertRaises(KeyboardInterrupt)):
            planner.main()
        self.assertEqual(cycle.call_count, 2)


if __name__ == "__main__":
    unittest.main()
