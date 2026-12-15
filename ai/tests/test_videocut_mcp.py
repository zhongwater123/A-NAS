"""VideoCut's MCP server tells the model what each answer means, and passes on its answers as answers.

The planning round on the Experimental NAS (2026-11-19) showed how the seams between the model, this server and
VideoCut fail where each side's own tests pass. These run the server with stand-ins for the MCP SDK
(tests.test_companion_mcp.load) against a VideoCut on a socket of its own.
"""

import importlib.util
import json
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from tests import test_companion_mcp as companion_tests

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "anas_videocut_mcp.py"
PLANNER = Path(__file__).resolve().parents[1] / "assistant" / "videocut-planner.py"
PROMPTS = Path(__file__).resolve().parents[1] / "anas_videocut" / "prompts"


def two_versions_prompt():
    """A two-version round's first message as root's planner puts it together, the round's own fields unfilled."""
    spec = importlib.util.spec_from_file_location("videocut_planner", PLANNER)
    planner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(planner)
    planner.PROMPTS = str(PROMPTS)
    return planner.assembled("two_versions-v2", "first")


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
        self.module.call("videocut_submit_outline", {"jobId": "job:X", "attemptToken": "ab" * 16, "answer": '{"design": "海"}'})
        self.assertEqual(center.received,
                         [("/v1/tools/outline", {"jobId": "job:X", "attemptToken": "ab" * 16, "answer": {"design": "海"}})])

    def test_job_number_with_or_without_prefix_reaches_the_same_job(self):
        center = self.center(200, {"status": "accepted"})
        bare = "A" * 26
        token = "ab" * 16
        for job in (bare, f"job:{bare}"):
            self.module.call("videocut_submit_outline", {"jobId": job, "attemptToken": token, "answer": {}})
        self.assertEqual(center.received, [("/v1/tools/outline", {"jobId": f"job:{bare}", "attemptToken": token, "answer": {}})] * 2)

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
                 "not_found": "任务编号或 token 不对", "unavailable": "剪辑中心暂时连不上"}
        for status, word in words.items():
            self.assertIn(word, self.module.SAID[status], status)
            self.assertIn(f"“{word}”", rules, status)
        # A tool's description says what it does, when to call it, what it returns and how to mend a refusal.
        for name, (_route, _read_only, description, _properties) in self.module.TOOLS.items():
            with self.subTest(tool=name):
                for word in ("交第", "调用", "返回", "accepted", "rejected", "改好再交", "not_found"):
                    self.assertIn(word, description)

    def test_each_acceptance_says_the_next_step_and_none_reads_as_another(self):
        self.center(200, {"status": "accepted"})
        outline = self.said(self.module.call("videocut_submit_outline", {"jobId": "job:X", "attemptToken": "t", "answer": {}}))
        shots = self.said(self.module.call("videocut_submit_shots", {"jobId": "job:X", "attemptToken": "t", "answer": {}}))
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
        said = self.said(self.module.call("videocut_submit_outline", {"jobId": 7, "attemptToken": "t", "answer": {}}))
        self.assertIn("不合格", said)
        self.assertIn("jobId", said)
        self.assertNotIn("连不上", said)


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
        self.assertEqual(names, list(self.module.TOOLS) + [t["name"] for t in table["tools"]])
        for tool, listed in zip(tools[len(self.module.TOOLS):], table["tools"], strict=True):
            self.assertEqual(tool.input_schema, listed["inputSchema"])
            self.assertEqual(tool.description, listed["description"])
            self.assertIs(tool.annotations.readOnlyHint, True)
        self.assertEqual(videocut.received, [("GET", self.module.CUT_LIST, None)])

    def test_without_the_table_only_the_planning_tools_are_listed(self):
        _VideoCut(self, self.module, table_status=503)
        self.assertEqual([tool.name for tool in self.module.tools()], list(self.module.TOOLS))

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
