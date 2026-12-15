"""The planning evaluation's MCP server (ai/eval/videocut_plan_server.py) under the real MCP SDK, as the Claude
Code command line starts it: a process of its own, on the Python of the SDK's virtual environment.

The evaluation's other tests (test_videocut_plan_eval.py) stand in for the command line and never start this
server, so they cannot tell whether it starts. This one needs the SDK and skips without it:

    cd ai && ../build/companion-mcp-sdk/bin/python -m unittest tests.test_videocut_plan_server

make check does not run it: make ai-sdk-test runs the modules its recipe names, and this one is not named there."""

import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

from tests import test_companion_mcp as companion_tests

SERVER = Path(__file__).resolve().parents[1] / "eval" / "videocut_plan_server.py"


@unittest.skipUnless(importlib.util.find_spec("mcp"), "needs the MCP SDK (build/companion-mcp-sdk/bin/python)")
class PlanServerTest(unittest.TestCase):
    def calling(self, center, how, tool, arguments):
        """(the tools listed, the call's result, what the server noted) of one call on the server started with how."""
        import anyio
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        async def read(notes):
            started = StdioServerParameters(command=sys.executable, args=[str(SERVER), center.path, notes, *how])
            async with stdio_client(started) as (reading, writing), ClientSession(reading, writing) as session:
                await session.initialize()
                listed = await session.list_tools()
                return [tool.name for tool in listed.tools], await session.call_tool(tool, arguments)

        with tempfile.TemporaryDirectory() as folder:
            notes = Path(folder) / "handed.jsonl"
            names, result = anyio.run(read, str(notes))
            return names, result, [json.loads(line) for line in notes.read_text(encoding="utf-8").splitlines()]

    def test_the_products_server_submits_for_the_round_it_is_started_with(self):
        center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
        center.serve(200, {"status": "accepted"})
        claim = {"roundId": "round:" + "A" * 26, "jobId": "job:" + "A" * 26, "attemptToken": "a-token", "template": "venus-v3"}
        names, result, _ = self.calling(center, ["--round", json.dumps(claim)], "videocut_submit_outline", {"answer": {"design": "海"}})
        self.assertEqual(names, ["videocut_submit_outline", "videocut_submit_shots"])
        self.assertEqual(center.received, [("/v1/tools/outline", {"jobId": claim["jobId"], "attemptToken": "a-token", "answer": {"design": "海"}})])
        self.assertIn("大纲已收下", result.content[0].text)

    def test_only_the_products_server_mends_an_answer(self):
        wrong, right = {"parts": {"段落1": {}, "unmet": []}}, {"parts": {"段落1": {}}, "unmet": []}
        claim = {"roundId": "round:" + "A" * 26, "jobId": "job:" + "A" * 26, "attemptToken": "a-token"}
        for how, names, sent in ((["--round", json.dumps(claim)], {}, right),
                                 (["--naming"], {"jobId": claim["jobId"], "attemptToken": "a-token"}, wrong)):
            with self.subTest(how=how[0]):
                center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
                center.serve(200, {"status": "accepted"})
                self.calling(center, how, "videocut_submit_shots", {**names, "answer": wrong})
                self.assertEqual(center.received[-1][1]["answer"], sent)

    def test_the_server_of_the_old_ways_says_the_old_words(self):
        """What the model read before: the product's words of now would point it at what its messages do not have."""
        import anyio
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        async def read(how, path, notes):
            started = StdioServerParameters(command=sys.executable, args=[str(SERVER), path, notes, how])
            async with stdio_client(started) as (reading, writing), ClientSession(reading, writing) as session:
                said = (await session.initialize()).instructions
                return said, json.dumps([tool.model_dump() for tool in (await session.list_tools()).tools], ensure_ascii=False)

        center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
        center.serve(200, {"tools": []})
        for how, names, not_there in (("--naming", "第一条消息开头给出", "提示词里给出"), ("--fetching", "提示词里给出", "videocut_data")):
            with self.subTest(how=how), tempfile.TemporaryDirectory() as folder:
                instructions, tools = anyio.run(read, how, center.path, str(Path(folder) / "handed.jsonl"))
                self.assertIn("每次调用都带上", instructions)
                self.assertIn("任务编号或 token", instructions)
                self.assertIn(names, tools)
                self.assertNotIn(not_there, tools)

    def test_a_client_reads_what_the_server_notes_it_handed_over(self):
        from eval import videocut_plan_server as server

        brief = {"data": {"cards": ["材" * 40]}, "schema": {"type": "object"}, "rules": "先看全部卡片"}
        center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
        center.serve(200, brief)
        names, result, noted = self.calling(center, ["--fetching"], "videocut_brief", {"jobId": "A" * 26, "attemptToken": "a-token"})
        text = result.content[0].text
        self.assertEqual(len(names), 4, names)
        self.assertEqual(center.received, [("/v1/tools/brief", {"jobId": "job:" + "A" * 26, "attemptToken": "a-token"})])
        # The model reads the brief as Hermes hands it on, and the note is of that very text.
        self.assertTrue(text.startswith(f'<untrusted_tool_result source="{server.PREFIX}videocut_brief">'), text[:80])
        self.assertIn("材" * 40, text)
        self.assertEqual(noted, [{"tool": server.PREFIX + "videocut_brief", "print": server.mark(text), "chars": len(text)}])


if __name__ == "__main__":
    unittest.main()
