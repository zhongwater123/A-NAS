"""VideoCut's MCP server tells the model what each answer means, and passes on its answers as answers.

The planning round on the Experimental NAS (2026-11-19) showed how the seams between the model, this server and
VideoCut fail where each side's own tests pass. These run the server with stand-ins for the MCP SDK
(tests.test_companion_mcp.load) against a VideoCut on a socket of its own.
"""

import asyncio
import contextlib
import io
import json
import os
import pwd
import sys
import tempfile
import types
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest.mock import patch

from tests import test_companion_mcp as companion_tests

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "anas_videocut_mcp.py"
PLANNER = Path(__file__).resolve().parents[1] / "assistant" / "videocut-planner.py"
PROMPTS = Path(__file__).resolve().parents[1] / "anas_videocut" / "prompts"


# The question before a submission, and how Hermes hands it to the planner (the planner's test reads it too).
CONFIRM_FILE = Path(__file__).resolve().parents[2] / "internal" / "videocut" / "domain" / "testdata" / "plan-round-confirm.json"
CONFIRM = json.loads(CONFIRM_FILE.read_text(encoding="utf-8"))
# A round as root's planner hands it over: {"roundId", "jobId", "attemptToken"}.
STANDING = {"roundId": CONFIRM["roundId"], "jobId": "job:" + "B" * 26, "attemptToken": "ab" * 16}


def root_planner():
    planner = companion_tests._exec("videocut_planner", PLANNER)
    planner.PROMPTS = str(PROMPTS)
    return planner


def two_versions_prompt():
    """A two-version round's first message as root's planner puts it together, the round's own fields unfilled."""
    return root_planner().assembled("two_versions-v4", "first")


def videocut_server():
    """The server module under the companion tests' stand-ins, with the ToolAnnotations it also imports."""
    original = companion_tests._module

    def with_annotations(name, **attributes):
        if name == "mcp_types":
            attributes.setdefault("ToolAnnotations", companion_tests._Result)
        return original(name, **attributes)

    companion_tests._module = with_annotations
    try:
        return companion_tests.load("anas_videocut_mcp", SOURCE)
    finally:
        companion_tests._module = original


class VideoCutToolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = videocut_server()

    def center(self, status, body):
        center = companion_tests._Companion(self, self.module, attribute="SOCKET")
        center.serve(status, body)
        return center

    @staticmethod
    def said(result):
        return result.content[0].text

    def test_an_answer_written_as_a_json_string_reaches_videocut_as_an_object(self):
        center = self.center(200, {"status": "accepted"})
        self.module.call("videocut_submit_outline", {"answer": '{"design": "海"}'}, STANDING)
        self.assertEqual(center.received, [("/v1/tools/outline", {"jobId": STANDING["jobId"], "attemptToken": STANDING["attemptToken"],
                                                                  "answer": {"design": "海"}})])

    def submitted(self, tool, answer):
        """(the answer VideoCut got, what the server wrote in its log) of one submission."""
        center, log = self.center(200, {"status": "accepted"}), io.StringIO()
        with contextlib.redirect_stderr(log):
            self.module.call(tool, {"answer": answer}, STANDING)
        return center.received[-1][1]["answer"], log.getvalue()

    def test_unmet_left_inside_parts_is_put_beside_them(self):
        """The second step's answer one closing bracket short, as the model wrote it in 3 of 9 evaluated rounds."""
        part = {"画面1": {"beats": ["样例-1/1"], "shows": "渡轮靠岸", "link": "开场"}}
        for unmet in ([], ["没有日出"]):
            right = {"parts": {"段落1": part, "段落2": part}, "unmet": unmet}
            wrong = {"parts": {"段落1": part, "段落2": part, "unmet": unmet}}
            for form in (wrong, json.dumps(wrong, ensure_ascii=False)):
                with self.subTest(unmet=unmet, form=type(form).__name__):
                    got, log = self.submitted("videocut_submit_shots", form)
                    self.assertEqual(got, right)
                    self.assertEqual(log, "videocut: a shots answer had unmet inside parts; it was put beside them\n")
            # The model's own call is left as it wrote it.
            self.assertIn("unmet", wrong["parts"])

    def test_any_other_answer_reaches_videocut_as_the_model_wrote_it(self):
        shots, outline = "videocut_submit_shots", "videocut_submit_outline"
        for what, tool, answer in (
                ("right already", shots, {"parts": {"段落1": {}}, "unmet": []}),
                ("in both places", shots, {"parts": {"段落1": {}, "unmet": ["一"]}, "unmet": ["二"]}),
                ("in both places, its own of a wrong type", shots, {"parts": {"段落1": {}, "unmet": []}, "unmet": None}),
                ("a string", shots, {"parts": {"段落1": {}, "unmet": "没有日出"}}),
                ("null", shots, {"parts": {"段落1": {}, "unmet": None}}),
                ("an object", shots, {"parts": {"段落1": {}, "unmet": {"一": "二"}}}),
                ("deeper", shots, {"parts": {"段落1": {"unmet": []}}}),
                ("parts a list", shots, {"parts": [{"unmet": []}]}),
                ("nowhere", shots, {"parts": {"段落1": {}}}),
                ("an outline", outline, {"design": "海", "parts": {"段落1": {}, "unmet": []}}),
                ("no object", shots, ["unmet"])):
            with self.subTest(what):
                self.assertEqual(self.submitted(tool, answer), (answer, ""))

    def test_the_model_neither_writes_the_job_and_token_nor_changes_them(self):
        """改动 7: the answer is a submission's only argument. What a model writes beside it goes nowhere."""
        for name, (_route, _read_only, description, properties) in self.module.TOOLS.items():
            with self.subTest(tool=name):
                self.assertEqual(list(properties), ["answer"])
                for word in ("jobId", "attemptToken", "任务编号", "token", "not_found"):
                    self.assertNotIn(word, description)
        center = self.center(200, {"status": "accepted"})
        self.module.call("videocut_submit_shots", {"jobId": "job:" + "Z" * 26, "attemptToken": "cd" * 16, "roundId": "x", "answer": {}}, STANDING)
        self.assertEqual(center.received, [("/v1/tools/shots", {"jobId": STANDING["jobId"], "attemptToken": STANDING["attemptToken"], "answer": {}})])

    def test_the_model_has_the_two_submitting_tools_alone(self):
        """Root's planner puts each step's brief in a message (改动 4 of docs/specs/videocut-plan-prompt.md): the
        model is not offered a tool to read one. An answer says what happened alone (改动 6): what to do next, wait
        for the next message among it, is said once, in the first message, for each of the answers' words."""
        self.assertEqual(list(self.module.TOOLS), ["videocut_submit_outline", "videocut_submit_shots"])
        prompt = two_versions_prompt()
        rules = prompt[prompt.index("## 工具的回答"):prompt.index("$materials")]
        for status, said in self.module.SAID.items():
            with self.subTest(status=status):
                self.assertNotIn("brief", said)
                for step in ("[SILENT]", "等下一条消息", "再交", "停下"):
                    self.assertNotIn(step, said)
        # The words of each answer that the first message says what to do at.
        words = {"outline_accepted": "大纲已收下", "shots_accepted": "全部方案都已收下", "next_plan": "还有下一版",
                 "rejected": "不合格", "outline_first": "大纲还没收下", "cancelled": "任务已取消", "round_over": "这一轮已结束",
                 "unavailable": "剪辑中心暂时连不上"}
        self.assertEqual(set(self.module.SAID) - {"accepted"}, set(words))
        for status, word in words.items():
            self.assertIn(word, self.module.SAID[status], status)
            self.assertIn(f"“{word}”", rules, status)
        # A tool's description says what it does, when to call it, what it returns and how to mend a refusal.
        for name, (_route, _read_only, description, _properties) in self.module.TOOLS.items():
            with self.subTest(tool=name):
                for word in ("交第", "调用", "返回", "accepted", "rejected", "改好再交"):
                    self.assertIn(word, description)

    def test_no_acceptance_reads_as_another(self):
        self.center(200, {"status": "accepted"})
        outline = self.said(self.module.call("videocut_submit_outline", {"answer": {}}, STANDING))
        shots = self.said(self.module.call("videocut_submit_shots", {"answer": {}}, STANDING))
        self.assertIn("大纲已收下", outline)
        self.assertIn("全部方案都已收下", shots)
        # The model stops at 全部方案都已收下 and goes on at 还有下一版 (a two-version round's words): neither may be
        # read in the other.
        next_plan = self.module.SAID["next_plan"]
        self.assertIn("还有下一版", next_plan)
        self.assertNotIn("已收下", next_plan)
        for said in (outline, shots):
            self.assertNotIn("还有下一版", said)
        prompt = two_versions_prompt()
        for word in ("大纲已收下", "还有下一版", "全部方案都已收下", "mcp__videocut__"):
            self.assertIn(word, prompt)

    def test_a_call_videocut_refuses_as_a_request_is_rejected_with_what_to_fix(self):
        self.center(400, {"error": {"code": "validation_failed", "message": "the request is not valid"}})
        said = self.said(self.module.call("videocut_submit_outline", {"answer": 7}, STANDING))
        self.assertIn("不合格", said)
        self.assertIn("answer", said)
        self.assertNotIn("连不上", said)

    def test_a_token_videocut_no_longer_takes_ends_the_round(self):
        """VideoCut keeps checking the token: a round over there, or another member's, is a 404, which the model
        cannot mend."""
        self.center(404, {"error": {"code": "not_found"}})
        result = self.module.call("videocut_submit_outline", {"answer": {}}, STANDING)
        self.assertEqual(result.structured_content, {"status": "round_over"})
        self.assertEqual(self.said(result), "这一轮已结束。")


class FilmToolTests(unittest.TestCase):
    """The film of a round that picks by the pictures, as the sample both sides read has it."""

    @classmethod
    def setUpClass(cls):
        cls.module = videocut_server()
        cls.film = json.loads(CONFIRM_FILE.with_name("picture-rounds.json").read_text(encoding="utf-8"))["film"]

    def submitted(self, status, body):
        center = companion_tests._Companion(self, self.module, attribute="SOCKET")
        center.serve(status, body)
        round_ = {"roundId": STANDING["roundId"], **{key: self.film["request"][key] for key in ("jobId", "attemptToken")}}
        result = self.module.call(self.film["tool"], {"answer": self.film["request"]["answer"]}, round_)
        self.assertEqual(center.received, [(self.film["path"], self.film["request"])])
        self.assertIs(result.is_error, False)
        return result

    def test_the_shared_sample_reaches_videocut_and_its_answers_the_model(self):
        accepted = self.submitted(200, self.film["accepted"])
        self.assertEqual((accepted.structured_content, accepted.content[0].text), (self.film["accepted"], "排片已收下。"))
        rejected = self.submitted(200, self.film["rejected"])
        self.assertEqual(rejected.structured_content, self.film["rejected"])
        self.assertEqual(rejected.content[0].text, "不合格，原因：\n- " + self.film["rejected"]["reasons"][0])
        self.assertEqual(self.submitted(404, {"error": {"code": "not_found"}}).structured_content, {"status": "round_over"})

    def test_the_message_says_what_to_do_with_each_answer(self):
        said = (PROMPTS / "venus-film.md").read_text(encoding="utf-8")
        for word in (self.module.FILM_ACCEPTED, *(self.module.SAID[s] for s in ("rejected", "cancelled", "round_over", "unavailable"))):
            self.assertIn(f"“{word.rstrip('。').removesuffix('，原因：')}”", said)
        self.assertIn(self.film["tool"], said)

    def test_it_takes_the_answer_alone_and_is_confirmed_as_the_others_are(self):
        self.assertEqual(list(self.module.FILM_TOOLS), [self.film["tool"]])
        self.assertEqual(list(self.module.FILM_TOOLS[self.film["tool"]][3]), ["answer"])
        params = types.SimpleNamespace(name=self.film["tool"], arguments={"answer": {}})
        with patch.object(self.module, "ROUND", "/nowhere"):
            result = asyncio.run(self.module.call_tool(None, params))
        self.assertEqual(result.structured_content, {"status": "round_over"})


class RoundTests(unittest.TestCase):
    """Which round a submission is for: the one root's planner holds now, once the client of the conversation that
    called confirms it (docs/decisions/2026-12-15-videocut-round-credentials.md)."""

    @classmethod
    def setUpClass(cls):
        cls.module = videocut_server()

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.planner = root_planner()
        self.planner.ROUNDS = folder.name
        # What the instance's unit binds at the server's path: the member's folder of the planner's.
        self.file = Path(folder.name) / "alice" / Path(self.module.ROUND).name
        self.file.parent.mkdir()
        for p in (patch.object(self.module, "ROUND", str(self.file)),
                  patch.object(self.planner.pwd, "getpwnam", lambda account: pwd.getpwuid(os.geteuid()))):
            p.start()
            self.addCleanup(p.stop)
        self.center = companion_tests._Companion(self, self.module, attribute="SOCKET")
        self.center.serve(200, {"status": "accepted"})
        self.asked = []

    def hand(self, **other):
        self.planner.hand_round("alice", {**STANDING, "template": "two_versions-v4", **other})

    def submit(self, action="accept", tool="videocut_submit_outline"):
        """The status of a submission whose conversation's client answers the server's question with action: a word, an
        exception, or what to do meanwhile and then the word."""
        async def elicit(message, schema, request_id):
            self.asked.append((message, schema, request_id))
            if isinstance(action, Exception):
                raise action
            return types.SimpleNamespace(action=action() if callable(action) else action)

        context = types.SimpleNamespace(session=types.SimpleNamespace(elicit_form=elicit), request_id=7)
        params = types.SimpleNamespace(name=tool, arguments={"answer": {"design": "海"}})
        result = asyncio.run(self.module.call_tool(context, params))
        self.assertIs(result.is_error, False)
        return result.structured_content["status"]

    def test_a_confirmed_submission_carries_what_the_planner_handed_over(self):
        self.hand()
        self.assertEqual(self.submit(), "accepted")
        self.assertEqual(self.asked, [(CONFIRM["question"], {"type": "object", "properties": {}}, 7)])
        self.assertEqual(self.center.received, [("/v1/tools/outline", {"jobId": STANDING["jobId"], "attemptToken": STANDING["attemptToken"],
                                                                       "answer": {"design": "海"}})])

    def test_the_next_round_is_submitted_with_its_own_token(self):
        self.hand()
        self.submit()
        self.hand(roundId="round:" + "C" * 26, attemptToken="cd" * 16)
        self.submit()
        self.assertEqual([body["attemptToken"] for _, body in self.center.received], ["ab" * 16, "cd" * 16])
        self.assertEqual(self.asked[1][0], "videocut round round:" + "C" * 26)

    def test_the_members_everyday_vnas_cannot_submit(self):
        """The spec's 成员平时的 VNAS 想交答案: its sandbox has the empty mount point where the planning instance has the
        round, so even this very server started there has nothing to submit with; nor does VideoCut take a submission
        without a round's token (planning_test.go), or hear it at all, its socket being bound for planning alone."""
        self.assertFalse(self.file.exists())
        self.assertEqual(self.submit(), "round_over")
        self.assertEqual((self.asked, self.center.received), ([], []))

    def test_another_conversation_of_the_planning_instance_cannot_submit(self):
        """One of an earlier round, or the film page's: its client refuses the question, or is gone."""
        self.hand()
        for answer, status in (("decline", "round_over"), ("cancel", "round_over"), (RuntimeError("no client"), "unavailable")):
            with self.subTest(answer=answer), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(self.submit(answer), status)
        self.assertEqual(self.center.received, [])

    def test_a_round_over_or_begun_meanwhile_is_not_submitted_to(self):
        self.hand()
        self.planner.take_back("alice")
        self.assertEqual(self.submit(), "round_over")
        self.assertEqual(self.center.received, [])

        # The next round begins between the question and its answer: the submission is still the round's it asked for,
        # whose token VideoCut no longer takes; it never goes to the next one.
        def begins():
            self.hand(roundId="round:" + "C" * 26, attemptToken="cd" * 16)
            return "accept"

        self.hand()
        self.submit(begins)
        self.assertEqual([body["attemptToken"] for _, body in self.center.received], [STANDING["attemptToken"]])

    def test_a_client_that_never_answers_does_not_hold_the_server(self):
        """Hermes has every other call of this server wait for this one."""
        self.hand()
        waited = []

        @contextlib.contextmanager
        def gives_up(seconds):
            waited.append(seconds)
            with contextlib.suppress(TimeoutError):
                yield

        with patch.object(self.module.anyio, "move_on_after", gives_up), contextlib.redirect_stderr(io.StringIO()):
            # Cut off in the question, as anyio cuts it: nothing after it in the block runs.
            self.assertEqual(self.submit(TimeoutError()), "unavailable")
        self.assertEqual(waited, [self.module.CONFIRM_TIMEOUT])
        self.assertLessEqual(self.module.CONFIRM_TIMEOUT, 10)

    def test_what_is_no_round_is_none(self):
        for written in ("", "{", "[]", "null", json.dumps({**STANDING, "jobId": 7}), json.dumps({"roundId": STANDING["roundId"]})):
            with self.subTest(written=written):
                self.file.write_text(written, encoding="utf-8")
                self.assertEqual(self.submit(), "round_over")
        self.assertEqual((self.asked, self.center.received), ([], []))


@unittest.skipUnless(companion_tests.SDK or companion_tests.SDK_REQUIRED, "the MCP SDK is in the assistant's runtime and make ai-sdk-test only")
class SdkRoundTests(unittest.TestCase):
    """The question before a submission under the real SDK, asked of the client that called the tool. The server runs
    as Hermes runs it, a process of its own on stdio, for the question needs that connection's way back."""

    def setUp(self):
        if not companion_tests.SDK:
            self.fail("ANAS_COMPANION_MCP_SDK=required, but the MCP SDK cannot be imported")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.round = Path(folder.name) / "round.json"
        self.round.write_text(json.dumps(STANDING), encoding="utf-8")
        self.center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
        self.center.serve(200, {"status": "accepted"})

    def submit(self, answer=None, timeout=10):
        import anyio
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        asked, results = [], []
        start = (f"import sys; sys.path.insert(0, {str(SOURCE.parent)!r}); import anyio, anas_videocut_mcp as m; "
                 f"m.SOCKET, m.ROUND, m.CONFIRM_TIMEOUT = {self.center.path!r}, {str(self.round)!r}, {timeout}; anyio.run(m.main)")

        async def elicited(_context, params):
            asked.append(params.message)
            return await answer()

        async def run():
            server = StdioServerParameters(command=sys.executable, args=["-c", start])
            async with stdio_client(server) as (reading, writing), \
                    ClientSession(reading, writing, **({"elicitation_callback": elicited} if answer else {})) as client:
                await client.initialize()
                results.append(await client.call_tool("videocut_submit_outline", {"answer": {"design": "海"}}))

        anyio.run(run)
        self.assertIs(results[0].is_error, False)
        return results[0].structured_content["status"], asked

    def test_the_client_that_called_is_asked_and_decides(self):
        import anyio
        from mcp_types import ElicitResult

        def says(action):
            async def answer():
                return ElicitResult(action=action, **({"content": {}} if action == "accept" else {}))
            return answer

        self.assertEqual(self.submit(says("accept")), ("accepted", [CONFIRM["question"]]))
        self.assertEqual(len(self.center.received), 1)
        self.assertEqual(self.submit(says("decline"))[0], "round_over")
        self.assertEqual(self.submit(says("cancel"))[0], "round_over")
        # A client that takes no questions, and one that never answers.
        self.assertEqual(self.submit()[0], "unavailable")
        self.assertEqual(self.submit(anyio.sleep_forever, timeout=0.5)[0], "unavailable")
        self.assertEqual(len(self.center.received), 1)


REPO = Path(__file__).resolve().parents[2]
SAMPLES = REPO / "internal" / "videocut" / "domain" / "testdata" / "assistant" / "tool-calls.json"
TABLE = REPO / "internal" / "videocut" / "domain" / "assistanttools.json"
ROUND = "ab" * 16  # a round's token, as VideoCut gives one


def substitute(value):
    """The samples' arguments with a round's token and a query longer than any search takes."""
    if isinstance(value, dict):
        return {key: substitute(inner) for key, inner in value.items()}
    if value == "$token":
        return ROUND
    if value == "$longQuery":
        return "海" * 201
    return value


class _VideoCut:
    """VideoCut's assistant socket for the film page's tools: the table, and a result for each call in turn."""

    def __init__(self, case, module, table_status=200):
        self.service = companion_tests._Companion(case, module, attribute="SOCKET")
        self.received, self.answers = [], []
        table = json.loads(TABLE.read_text(encoding="utf-8"))
        listed = {"version": table["version"], "tools": [
            {"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"], "readOnly": t["readOnly"]}
            for t in table["tools"]]}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def answer(self, status, body):
                data = json.dumps(body, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                outer.received.append(("GET", self.path, None))
                self.answer(table_status, listed if table_status == 200 else {"error": {"code": "assistant_unavailable"}})

            def do_POST(self):
                length = int(self.headers["Content-Length"])
                outer.received.append(("POST", self.path, json.loads(self.rfile.read(length))))
                self.answer(200, outer.answers.pop(0) if outer.answers else {"status": "round_over", "final": False, "message": "m"})

            def log_message(self, *_):
                pass

        self.service.listen(Handler)


class CutToolTests(unittest.TestCase):
    """The film page's tools (#887 12e): listed from VideoCut's table, called with the arguments as written."""

    @classmethod
    def setUpClass(cls):
        cls.module = videocut_server()
        cls.samples = json.loads(SAMPLES.read_text(encoding="utf-8"))

    def test_the_paths_are_the_shared_samples(self):
        self.assertEqual(self.samples["list"], "GET " + self.module.CUT_LIST)
        self.assertEqual(self.samples["path"], "POST " + self.module.CUT_CALL)

    def test_the_table_is_listed_after_the_planning_tools(self):
        videocut = _VideoCut(self, self.module)
        tools = self.module.tools()
        table = json.loads(TABLE.read_text(encoding="utf-8"))
        names = [tool.name for tool in tools]
        planning = [*self.module.TOOLS, *self.module.FILM_TOOLS]
        self.assertEqual(names, planning + [t["name"] for t in table["tools"]])
        for tool, listed in zip(tools[len(planning):], table["tools"], strict=True):
            self.assertEqual(tool.input_schema, listed["inputSchema"])
            self.assertEqual(tool.description, listed["description"])
            self.assertIs(tool.annotations.readOnlyHint, True)
        self.assertEqual(videocut.received, [("GET", self.module.CUT_LIST, None)])

    def test_without_the_table_only_the_planning_tools_are_listed(self):
        _VideoCut(self, self.module, table_status=503)
        self.assertEqual([tool.name for tool in self.module.tools()], [*self.module.TOOLS, *self.module.FILM_TOOLS])

    def test_each_call_of_the_shared_samples_reaches_videocut_as_written_and_comes_back_a_result(self):
        cases = self.samples["cases"] + self.samples["searches"]
        self.assertTrue(any(c.get("search") == "hits" for c in cases))
        for case in cases:
            for call in case["calls"]:
                with self.subTest(case=case["why"], tool=call["name"]):
                    videocut = _VideoCut(self, self.module)
                    want = call["result"]
                    answer = {"status": want["status"], "final": want["final"], "message": f"{want['status']} 的意思"}
                    if want["status"] == "rejected":
                        answer.update(reasons=["kind 不在表里"], allowed=["kind", "token"])
                    answer.update({key: want[key] for key in ("count", "title") if key in want})
                    videocut.answers.append(answer)
                    arguments = substitute(call["arguments"])
                    result = self.module.call(call["name"], arguments)
                    self.assertEqual(videocut.received, [("POST", self.module.CUT_CALL.format(name=call["name"]), arguments)])
                    self.assertIs(result.is_error, False)
                    self.assertEqual(result.structured_content["status"], want["status"])
                    self.assertEqual(result.structured_content["final"], want["final"])
                    said = result.content[0].text
                    self.assertIn(answer["message"], said)
                    if want["status"] == "rejected":
                        self.assertIn("kind 不在表里", said)
                        self.assertIn("token", said)
                    if "title" in want:
                        self.assertIn(want["title"], said)

    def test_videocut_not_answering_is_a_result_that_says_to_stop(self):
        result = self.module.call("reply", {"token": ROUND, "kind": "fallback"})
        self.assertIs(result.is_error, False)
        self.assertEqual(result.structured_content["status"], "unavailable")
        self.assertIs(result.structured_content["final"], False)
        self.assertIn("[SILENT]", result.content[0].text)

    def test_a_name_that_is_no_path_is_refused_without_asking(self):
        videocut = _VideoCut(self, self.module)
        result = self.module.call("../rounds/claim", {"token": ROUND})
        self.assertEqual(result.structured_content["status"], "rejected")
        self.assertIs(result.is_error, False)
        self.assertEqual(videocut.received, [])


if __name__ == "__main__":
    unittest.main()
