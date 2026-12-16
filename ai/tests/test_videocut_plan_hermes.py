"""Planning prompt variants played through a member's planning instance (ai/eval/videocut_plan_hermes.py).

The planning instance is a scripted stand-in for Hermes's JSON-RPC: for each message it makes the calls a turn lists
on the evaluation's VideoCut stand-in, over its socket, and writes the gateway's record of the model's request with
the conversation so far, as the gateway logs it with GATEWAY_LOG_MESSAGES=1. Stopping the planning instance and
resetting the member's Hermes home, which need root, are left out.
"""

import asyncio
import contextlib
import http.client
import importlib.util
import io
import json
import socket
import subprocess
import tempfile
import time
import types
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

from tests.test_videocut_plan_eval import outline, shots, tiny_case

DEPENDENCIES = all(importlib.util.find_spec(name) for name in ("numpy", "jsonschema"))
ROUTES = {"brief": "/v1/tools/brief", "outline": "/v1/tools/outline", "shots-brief": "/v1/tools/shots-brief",
          "shots": "/v1/tools/shots"}


class Unix(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost")
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect(self.path)


class Instance:
    """In place of the planning instance and its model: turns lists, for each message, the calls (tool and answer) the
    model makes; show cuts what the model is shown of a brief. handed holds the round the planner handed to the MCP
    server, which submits with it once the conversation's client confirms; without one the model names the round in each
    call, as its message says it."""

    def __init__(self, socket_path, log, turns, show=None, handed=None):
        from eval import videocut_plan_eval as ev, videocut_plan_server as server

        self.ev, self.server = ev, server
        self.socket, self.log, self.turns = socket_path, log, list(turns)
        self.show = show or (lambda text: text)
        self.events = asyncio.Queue()
        self.sent, self.messages, self.asked, self.names = [], [{"role": "system", "content": "Hermes"}], None, None
        self.closed, self.handed, self.round = False, handed, None

    async def start(self):
        pass

    async def close(self):
        self.closed = True

    async def event(self, timeout):
        return await asyncio.wait_for(self.events.get(), timeout)

    async def call(self, method, params=None):
        self.sent.append((method, params or {}))
        if method == "session.create":
            return {"session_id": "s1", "stored_session_id": "20261214_120000_abcdef"}
        if method == "prompt.submit":
            self.say(params["text"])
        return {}

    def ask(self, tool, body):
        conn = Unix(self.socket)
        conn.request("POST", ROUTES[tool], json.dumps(body), {"Content-Type": "application/json"})
        return json.loads(conn.getresponse().read())

    def say(self, text):
        if self.handed:
            if self.round != ("s1", self.handed[0]["roundId"]):
                raise AssertionError("the client would refuse this submission")
            self.names = {key: self.handed[0][key] for key in ("jobId", "attemptToken")}
        elif self.names is None:
            self.names = {"jobId": text.split("任务编号 ")[1].split("，")[0], "attemptToken": text.split("token 是 ")[1].split("（")[0]}
        self.messages.append({"role": "user", "content": text})
        opening = '<videocut_data source="videocut_shots_brief">\n'
        if opening in text:
            # The product's planner brings the second step's brief in the message (videocut-planner.py, materials).
            self.asked = json.loads(text.split(opening, 1)[1].split("\n</videocut_data>", 1)[0].split("\n\n", 1)[1])
        for n, (tool, *answer) in enumerate(self.turns.pop(0) if self.turns else []):
            if tool == "shots" and not answer:
                answer = [shots(self.asked)]
            said = self.ask(tool, {**self.names, **({"answer": answer[0]} if answer else {})})
            if tool.endswith("brief"):
                self.asked = said
            name = self.ev.NAMES[tool]
            whole = self.server.shown(name, json.dumps(said, ensure_ascii=False), said)
            called = f"call_{len(self.messages)}_{n}"
            self.messages += [{"role": "assistant", "content": "", "tool_calls": [{"id": called, "type": "function",
                                                                                    "function": {"name": self.server.PREFIX + name}}]},
                              {"role": "tool", "tool_call_id": called, "content": self.show(whole) if tool.endswith("brief") else whole}]
        with self.log.open("a", encoding="utf-8") as out:
            out.write(json.dumps({"t": time.time(), "account": "alice", "method": "POST", "path": "/v1/chat/completions",
                                  "status": 200, "model": "deepseek-flash", "messages": list(self.messages),
                                  "usage": {"prompt_tokens": 1000, "prompt_cache_hit_tokens": 800, "prompt_cache_miss_tokens": 200,
                                            "completion_tokens": 50}}, ensure_ascii=False) + "\n")
        self.messages.append({"role": "assistant", "content": "[SILENT]"})
        self.events.put_nowait({"type": "message.complete", "session_id": "s1", "payload": {"text": "[SILENT]", "status": "complete"}})


@unittest.skipUnless(DEPENDENCIES, "the stand-in needs NumPy and jsonschema")
class PlanHermesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from eval import videocut_plan_eval as ev, videocut_plan_hermes as hermes

        cls.ev, cls.hermes = ev, hermes

    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="vch-", dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.log = self.folder / "requests.jsonl"
        self.stopped = []
        for name, stand_in in (("stop", self.stopped.append), ("reset", lambda home, kept: None)):
            patcher = mock.patch.object(self.hermes, name, stand_in)
            patcher.start()
            self.addCleanup(patcher.stop)

    def play(self, variant, turns, name="round", show=None, limit=60):
        socket_path = str(self.folder / "videocut.sock")
        instances, handed = [], []
        self.handed = handed

        class Planner:
            @staticmethod
            @contextlib.contextmanager
            def submitting(hermes, session, account, claim):
                handed.append(claim)
                hermes.round = session, claim["roundId"]
                yield
                handed.append(f"taken back from {account}")

            @staticmethod
            def login(account):
                return f"token-of-{account}"

            @staticmethod
            async def connect(account, token):
                instances.append(Instance(socket_path, self.log, turns, show=show, handed=handed))
                return instances[-1]

        record = self.hermes.play(Planner, tiny_case(), self.ev.VARIANTS[variant], self.folder / name, account="alice",
                                  model="deepseek-flash", socket=socket_path, log=self.log, home=self.folder,
                                  kept=self.folder, limit=limit)
        return record, instances[0]

    def test_a_round_goes_to_the_planning_instance_as_the_planner_hands_it(self):
        picked = outline([["a-1"], ["b-1"], ["c-1"]])
        record, instance = self.play("two-messages", [[["brief"], ["outline", picked]], [["shots-brief"], ["shots"]]])
        folder = self.folder / "round"
        submitted = [params["text"] for method, params in instance.sent if method == "prompt.submit"]
        self.assertEqual(submitted, [(folder / "prompt.txt").read_text(encoding="utf-8"), (folder / "second.txt").read_text(encoding="utf-8")])
        self.assertEqual([method for method, _ in instance.sent],
                         ["client.capabilities", "session.create", "session.title", "prompt.submit", "prompt.submit"])
        self.assertTrue(instance.closed)
        # The planning instance is stopped before the round and after it.
        self.assertEqual(self.stopped, ["alice", "alice"])
        self.assertEqual({key: record[key] for key in ("completed", "messages", "shotsEarly", "turns", "input", "output", "silent", "error")},
                         {"completed": True, "messages": 2, "shotsEarly": 0, "turns": 2, "input": 2000, "output": 100,
                          "silent": True, "error": ""})
        self.assertEqual(len((folder / "requests.jsonl").read_text(encoding="utf-8").splitlines()), 2)
        self.assertGreater(record["usd"], 0)
        # The report reads it as it reads a round of the command line.
        runs = self.folder / "out" / "runs"
        runs.mkdir(parents=True)
        folder.rename(runs / "tiny-two-messages-1")
        self.assertEqual(self.ev.kept(self.folder / "out")[0]["completed"], True)

    def test_the_products_round_has_its_job_and_token_handed_past_the_model(self):
        record, instance = self.play("pushed", [[["outline", outline([["a-1"], ["b-1"], ["c-1"]])]], [["shots"]]])
        self.assertEqual((record["completed"], record["messages"], record["error"]), (True, 2, ""))
        claim, after = self.handed
        self.assertEqual(after, "taken back from alice")
        said = "".join(params["text"] for method, params in instance.sent if method == "prompt.submit")
        self.assertNotIn(claim["attemptToken"], said)
        self.assertNotIn(claim["jobId"], said)

    def test_unmet_left_inside_parts_is_counted_from_what_the_model_wrote(self):
        """The product's server mends it, so the stand-in never sees it."""
        wrong, right = {"parts": {"段落1": {}, "unmet": []}}, {"parts": {"段落1": {}}, "unmet": []}
        both = {"parts": {"段落1": {}, "unmet": []}, "unmet": []}
        for tool, arguments, count in (
                ("mcp__videocut__videocut_submit_shots", {"answer": wrong}, 1),
                ("mcp__videocut__videocut_submit_shots", {"answer": json.dumps(wrong)}, 1),
                ("mcp__videocut__videocut_submit_shots", {"answer": right}, 0),
                ("mcp__videocut__videocut_submit_shots", {"answer": both}, 0),
                ("mcp__videocut__videocut_submit_outline", {"answer": wrong}, 0),
                ("mcp__videocut__videocut_submit_shots", "not JSON", 0),
                ("mcp__videocut__videocut_submit_shots", None, 0)):
            with self.subTest(tool=tool, arguments=arguments):
                self.assertEqual(self.ev.misplaced([(tool, arguments)]), count)
                # As Hermes keeps it: the arguments a JSON string.
                kept = arguments if isinstance(arguments, str | None) else json.dumps(arguments)
                messages = [{"role": "user", "content": "做"}, {"role": "assistant", "tool_calls": [{"id": "1", "function": {"name": tool, "arguments": kept}}]}]
                self.assertEqual(self.ev.misplaced(self.hermes.model_calls(messages)), count)
        record, _ = self.play("pushed", [[["outline", outline([["a-1"], ["b-1"], ["c-1"]])]], [["shots"]]])
        self.assertEqual(record["unmetMisplaced"], 0)

    def test_a_brief_shown_otherwise_than_the_stand_in_says_is_not_counted(self):
        record, _ = self.play("baseline", [[["brief"]]], show=lambda text: text[:100])
        self.assertEqual(record["error"], "a brief was cut before the model read it")

    def test_a_brief_is_looked_for_whatever_the_order_of_the_calls(self):
        def conversation(*results):
            return [message for n, (name, length) in enumerate(results) for message in (
                {"role": "assistant", "tool_calls": [{"id": f"c{n}", "function": {"name": f"mcp_videocut_{name}"}}]},
                {"role": "tool", "tool_call_id": f"c{n}", "content": "x" * length})]

        brief, again = {"tool": "brief", "status": "brief", "chars": 900}, {"tool": "shots-brief", "status": "brief", "chars": 700}
        early = {"tool": "shots-brief", "status": "outline_first"}
        for why, calls, results, stopped, cut in (
                ("calls made together reach the stand-in in the other order", [early, brief], [("videocut_brief", 900), ("videocut_shots_brief", 80)], None, False),
                ("a call answered before the stand-in", [brief], [("videocut_brief", 60), ("videocut_brief", 900)], None, False),
                ("a call whose answer came too late, made again", [brief, brief], [("videocut_brief", 60), ("videocut_brief", 900)], None, False),
                ("the second step's brief cut", [early, brief, again],
                 [("videocut_shots_brief", 80), ("videocut_brief", 900), ("videocut_shots_brief", 300)], None, True),
                ("one tool's brief as long as the other's is not that one", [brief, again], [("videocut_shots_brief", 900), ("videocut_shots_brief", 700)], None, True),
                ("the last brief not logged, the round stopped", [brief, again], [("videocut_brief", 900)], "time", False),
                ("the last brief not logged, the round ended", [brief, again], [("videocut_brief", 900)], None, True),
                ("cut, and then the round stopped", [brief], [("videocut_brief", 300)], "time", True)):
            with self.subTest(why):
                self.assertEqual(self.hermes.cut(types.SimpleNamespace(calls=calls), [conversation(*results)], stopped), cut)
        # Hermes compressed the conversation after the first step: no request has both briefs, and the longest only one.
        long = [*conversation(("videocut_brief", 900)), *({"role": "user", "content": "…"} for _ in range(8))]
        for length, cut in ((700, False), (300, True)):
            with self.subTest(compressed=length):
                self.assertEqual(self.hermes.cut(types.SimpleNamespace(calls=[brief, again]),
                                                 [long, conversation(("videocut_shots_brief", length))]), cut)

    def test_a_round_the_gateway_has_no_request_of_is_an_error(self):
        with mock.patch.object(self.hermes, "requests", lambda *args: []):
            record, _ = self.play("baseline", [[["brief"]]])
        self.assertIn("the gateway's log has no request", record["error"])
        self.assertIsNone(record["usd"])

    def test_a_turn_that_does_not_end_is_cut_off(self):
        _record, instance = self.play("baseline", [[["brief"]]], name="first")

        async def silent(hermes):
            return await self.hermes.turn(hermes, "s1", 0.1)

        self.assertEqual(asyncio.run(silent(instance))[0], "timeout")
        self.assertIn(("session.interrupt", {"session_id": "s1"}), instance.sent)

    def test_a_round_out_of_time_is_stopped_and_counts(self):
        """As the command line's: a variant whose rounds stall would otherwise look the better for it."""

        def stalls(instance, text):
            # The model asks for the brief, and the request that brings it back is never answered, so never logged.
            names = {"jobId": text.split("任务编号 ")[1].split("，")[0], "attemptToken": text.split("token 是 ")[1].split("（")[0]}
            self.log.write_text(json.dumps({"t": time.time(), "account": "alice", "path": "/v1/chat/completions", "status": 200,
                                            "messages": [{"role": "user", "content": text}],
                                            "usage": {"prompt_tokens": 1000, "completion_tokens": 50}}) + "\n", encoding="utf-8")
            instance.ask("brief", names)

        with mock.patch.object(Instance, "say", stalls):
            record, instance = self.play("baseline", [], limit=0.2)
        self.assertIn(("session.interrupt", {"session_id": "s1"}), instance.sent)
        self.assertEqual({key: record[key] for key in ("stopped", "error", "completed", "turns")},
                         {"stopped": "time", "error": "", "completed": False, "turns": 1})
        row = self.ev.table([record]).splitlines()[-1].split(" | ")
        self.assertEqual((row[2], row[3], row[5]), ("1", "0", "0/1"))

    def test_a_round_the_stand_in_failed_in_is_an_error(self):
        with mock.patch.object(self.ev.Round, "handle", side_effect=KeyError("cards")):
            record, _ = self.play("baseline", [[["brief"]]])
        self.assertEqual(record["error"], "the evaluation's own stand-in failed: KeyError: 'cards'")

    def run_main(self, *more):
        """main with a member's home in the folder, as root would run it once setup ran."""
        home, policy = self.folder / "alice" / "hermes", self.folder / "config.yaml"
        if not home.exists():
            home.mkdir(parents=True)
            (home / "state.db").write_text("the member's", encoding="utf-8")
            policy.write_text("", encoding="utf-8")
            (self.folder / "case.json").write_text(json.dumps(tiny_case()), encoding="utf-8")
        with mock.patch.object(self.hermes.os, "geteuid", lambda: 0), \
                mock.patch.object(self.hermes, "HOMES", self.folder), \
                mock.patch.object(self.hermes, "load_planner", lambda path: None), \
                mock.patch.object(self.hermes, "subprocess", types.SimpleNamespace(run=self.as_root)):
            return self.hermes.main(["run", "--cases", str(self.folder / "case.json"), "--out", str(self.folder / "out"), "--account", "alice",
                                     "--planner", str(self.ev.HERE.parent / "assistant" / "videocut-planner.py"),
                                     "--socket", str(self.folder / "videocut.sock"), "--policy", str(policy), *more])

    @staticmethod
    def as_root(command, **_how):
        """The copies and removals the driver asks of cp and rm, wherever the machine has them."""
        subprocess.run([Path(command[0]).name, *command[1:]], check=True)

    def test_the_members_home_is_put_back_however_a_run_ends(self):
        mock.patch.stopall()
        begun, home = [], self.folder / "alice" / "hermes"

        def played(*_args, home, kept, **_how):
            self.hermes.reset(home, kept)
            begun.append((home / "state.db").read_text(encoding="utf-8"))
            (home / "state.db").write_text("a round's", encoding="utf-8")
            (home / "sessions").mkdir()
            raise KeyboardInterrupt

        with mock.patch.object(self.hermes, "stop", self.stopped.append), mock.patch.object(self.hermes, "play", played):
            with self.assertRaises(KeyboardInterrupt):
                self.run_main()
            self.assertEqual({path.name: path.read_text(encoding="utf-8") for path in home.iterdir()}, {"state.db": "the member's"})
            # The member uses VNAS again before the run is gone on with: the round begins as the first did, and what
            # the member did since is put back.
            (home / "state.db").write_text("the member's, later", encoding="utf-8")
            with self.assertRaises(KeyboardInterrupt):
                self.run_main()
        self.assertEqual(begun, ["the member's", "the member's"])
        self.assertEqual({path.name: path.read_text(encoding="utf-8") for path in home.iterdir()}, {"state.db": "the member's, later"})
        self.assertFalse((self.folder / "out" / "hermes-home-before").exists())

    def test_the_stand_in_never_takes_videocuts_own_socket(self):
        self.assertNotEqual(self.hermes.SOCKET, self.hermes.PRODUCT_SOCKET)
        for more, why in ((("--socket", self.hermes.PRODUCT_SOCKET), "VideoCut's own socket"),
                          (("--socket", str(self.folder / "not-set-up" / "videocut.sock")), "setup first")):
            said = io.StringIO()
            with self.subTest(why=why), contextlib.redirect_stderr(said), self.assertRaises(SystemExit):
                self.run_main(*more)
            self.assertIn(why, said.getvalue())

    def planning_policy(self):
        """The planning instance's policy as the package builds it: the assistant's, with VideoCut's server."""
        assistant = Path(self.hermes.__file__).resolve().parents[1] / "assistant"
        return (assistant / "managed-config.yaml").read_text(encoding="utf-8").replace(
            "mcp_servers:\n", "mcp_servers:\n" + (assistant / "videocut-mcp.yaml").read_text(encoding="utf-8"), 1)

    def test_a_pushing_variant_leaves_the_brief_tools_out_of_the_planning_policy(self):
        policy = self.planning_policy()
        path = self.folder / "config.yaml"
        path.write_text(policy, encoding="utf-8")
        with self.hermes.policy_for(self.ev.VARIANTS["pushed-rules-first"], str(path)):
            changed = path.read_text(encoding="utf-8")
        self.assertEqual(path.read_text(encoding="utf-8"), policy)
        added = [line for line in changed.splitlines() if line not in policy.splitlines()]
        self.assertEqual(added, ["      exclude: [videocut_brief, videocut_shots_brief]"])
        # Under the videocut server's tools, not another server's.
        lines = changed.splitlines()
        at = lines.index(added[0])
        self.assertEqual(lines[at - 1], "    tools:")
        self.assertEqual(lines[max(n for n in range(at) if lines[n] == "  videocut:")], "  videocut:")
        self.assertFalse(any(lines[n].startswith("  ") and not lines[n].startswith("   ") and lines[n] != "  videocut:"
                             and not lines[n].lstrip().startswith("#")
                             for n in range(max(n for n in range(at) if lines[n] == "  videocut:") + 1, at)))
        with self.hermes.policy_for(self.ev.VARIANTS["two-messages"], str(path)):
            self.assertEqual(path.read_text(encoding="utf-8"), policy)
        with self.assertRaises(ValueError):
            self.hermes.excluding(changed, self.hermes.BRIEF_TOOLS)
        with self.assertRaises(ValueError):
            self.hermes.excluding("mcp_servers:\n  anas:\n    tools:\n", self.hermes.BRIEF_TOOLS)

    def test_the_products_variant_runs_this_checkouts_server(self):
        policy = self.planning_policy()
        path, server = self.folder / "config.yaml", self.folder / "anas_videocut_mcp.py"
        path.write_text(policy, encoding="utf-8")
        with self.assertRaisesRegex(FileNotFoundError, "setup copies"), self.hermes.policy_for(self.ev.VARIANTS["pushed"], str(path), str(server)):
            pass
        server.write_text("", encoding="utf-8")
        with self.hermes.policy_for(self.ev.VARIANTS["pushed"], str(path), str(server)):
            changed = path.read_text(encoding="utf-8")
        self.assertEqual(path.read_text(encoding="utf-8"), policy)
        self.assertEqual([line for line in changed.splitlines() if line not in policy.splitlines()], [f"    args: [{server}]"])
        self.assertNotIn("exclude", changed)

    def test_a_policy_a_killed_run_left_changed_is_put_back_first(self):
        policy = self.planning_policy()
        path, server = self.folder / "config.yaml", self.folder / "anas_videocut_mcp.py"
        server.write_text("", encoding="utf-8")
        for name in ("baseline", "pushed"):
            with self.subTest(name):
                path.write_text(policy, encoding="utf-8")
                with mock.patch.object(self.hermes, "put_back"), self.hermes.policy_for(self.ev.VARIANTS["pushed"], str(path), str(server)):
                    pass  # left as a killed process leaves it
                self.assertIn(str(server), path.read_text(encoding="utf-8"))
                with self.hermes.policy_for(self.ev.VARIANTS[name], str(path), str(server)):
                    self.assertEqual(path.read_text(encoding="utf-8").count(str(server)), 1 if name == "pushed" else 0)
                self.assertEqual(path.read_text(encoding="utf-8"), policy)
                self.assertFalse(Path(f"{path}.before").exists())

    def test_a_request_costs_deepseeks_price_at_its_time(self):
        usage = {"prompt_tokens": 1_000_000, "prompt_cache_hit_tokens": 600_000, "prompt_cache_miss_tokens": 400_000,
                 "completion_tokens": 100_000}
        monday_peak = datetime(2026, 12, 14, 2, tzinfo=UTC).timestamp()
        monday_off = datetime(2026, 12, 14, 12, tzinfo=UTC).timestamp()
        saturday = datetime(2026, 12, 19, 2, tzinfo=UTC).timestamp()
        peak = 0.6 * 0.006 + 0.4 * 0.3 + 0.1 * 1.2
        self.assertAlmostEqual(self.hermes.cost("deepseek-flash", usage, monday_peak), peak)
        self.assertAlmostEqual(self.hermes.cost("deepseek-flash", usage, monday_off), peak / 2)
        self.assertAlmostEqual(self.hermes.cost("deepseek-flash", usage, saturday), peak / 2)
        # Without the split, what was not found in the cache is the rest of the input.
        self.assertAlmostEqual(self.hermes.cost("deepseek-flash", {"prompt_tokens": 1_000_000, "prompt_cache_hit_tokens": 600_000,
                                                                   "completion_tokens": 100_000}, monday_peak), peak)
        self.assertIsNone(self.hermes.cost("another-model", usage, monday_peak))

    def test_a_request_that_reached_no_model_costs_nothing(self):
        t = datetime(2026, 12, 14, 12, tzinfo=UTC).timestamp()
        usage = {"prompt_tokens": 1000, "prompt_cache_hit_tokens": 0, "prompt_cache_miss_tokens": 1000, "completion_tokens": 100}
        found = [{"t": t, "status": 200, "usage": usage}, {"t": t, "status": "unreachable"}, {"t": t, "status": 200, "usage": usage}]
        self.assertEqual(self.hermes.spent("deepseek-flash", found),
                         {"usd": round(2 * self.hermes.cost("deepseek-flash", usage, t), 4), "input": 2000, "output": 200,
                          "turns": 2, "failedRequests": 1})
        # An answered request without its usage leaves the cost unknown.
        self.assertIsNone(self.hermes.spent("deepseek-flash", [{"t": t, "status": 200}])["usd"])
        # Kept rounds are counted again from their requests.
        folder = self.folder / "out" / "runs" / "tiny-baseline-1"
        folder.mkdir(parents=True)
        (folder / "run.json").write_text(json.dumps({"model": "deepseek-flash", "usd": None}), encoding="utf-8")
        (folder / "requests.jsonl").write_text("".join(json.dumps(r) + "\n" for r in found), encoding="utf-8")
        self.assertEqual(self.hermes.main(["reprice", "--out", str(self.folder / "out")]), 0)
        self.assertEqual(json.loads((folder / "run.json").read_text(encoding="utf-8"))["failedRequests"], 1)

    def test_the_rounds_requests_are_the_members_in_its_time(self):
        lines = [{"t": 10, "account": "alice", "path": "/v1/chat/completions"},
                 {"t": 11, "account": "bob", "path": "/v1/chat/completions"},
                 {"t": 12, "account": "alice", "path": "/v1/models"},
                 {"t": 30, "account": "alice", "path": "/v1/chat/completions"}]
        self.log.write_text("".join(json.dumps(line) + "\n" for line in lines) + "not json\n", encoding="utf-8")
        self.assertEqual([r["t"] for r in self.hermes.requests(self.log, "alice", 5, 20)], [10])
        self.assertEqual(self.hermes.requests(self.folder / "none.jsonl", "alice", 0, 99), [])
        # Those the gateway rotated away during the round come first.
        for n, t in ((1, 8), (2, 6)):
            (self.folder / f"{self.log.name}.{n}").write_text(json.dumps({**lines[0], "t": t}) + "\n", encoding="utf-8")
        self.assertEqual([r["t"] for r in self.hermes.requests(self.log, "alice", 5, 20)], [6, 8, 10])

    def test_a_log_rotated_while_it_is_read_loses_no_request_and_counts_none_twice(self):
        line = {"account": "alice", "path": "/v1/chat/completions"}
        for name, t in ((self.log.name, 10), (f"{self.log.name}.1", 8), (f"{self.log.name}.2", 6)):
            (self.folder / name).write_text(json.dumps({**line, "t": t}) + "\n", encoding="utf-8")
        opening, rotated = Path.open, []

        def rotating(path, *args, **kwargs):
            opened = opening(path, *args, **kwargs)
            if not rotated:
                # The gateway's RotatingFileHandler, between two of the opens: each log to the next name.
                rotated.append(path)
                for n in range(self.hermes.GATEWAY_LOGS_KEPT - 1, 0, -1):
                    older = self.folder / f"{self.log.name}.{n}"
                    if older.exists():
                        older.rename(self.folder / f"{self.log.name}.{n + 1}")
                self.log.rename(self.folder / f"{self.log.name}.1")
                self.log.write_text("", encoding="utf-8")
            return opened

        with mock.patch.object(Path, "open", rotating):
            found = self.hermes.requests(self.log, "alice", 5, 20)
        self.assertTrue(rotated)
        self.assertEqual([r["t"] for r in found], [6, 8, 10])

    def test_what_hermes_asks_after_the_round_ended_is_not_the_rounds(self):
        def stop(account):
            self.stopped.append(account)
            # Hermes looks back on the conversation until it is stopped: a request begun after the round.
            with self.log.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"t": time.time(), "account": account, "path": "/v1/chat/completions", "status": 200,
                                      "usage": {"prompt_tokens": 9000, "completion_tokens": 900}}) + "\n")

        with mock.patch.object(self.hermes, "stop", stop):
            record, _ = self.play("baseline", [[["brief"]]])
        self.assertEqual((record["turns"], record["input"]), (1, 1000))

    def test_two_runs_never_play_with_one_member_at_once(self):
        mock.patch.stopall()
        with mock.patch.object(self.hermes, "stop", self.stopped.append):
            self.assertEqual(self.run_main("--repeats", "0"), 0)
            for held in (self.folder / "alice" / "hermes", self.folder):  # the home; the socket's and policy's folder
                with self.hermes.alone(held), self.assertRaises(SystemExit), \
                        contextlib.redirect_stderr(io.StringIO()) as said:
                    self.run_main("--repeats", "0")
                self.assertIn("another run is playing", said.getvalue())
            self.assertEqual(self.run_main("--repeats", "0"), 0)


if __name__ == "__main__":
    unittest.main()
