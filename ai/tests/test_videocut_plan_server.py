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
    def test_a_client_reads_what_the_server_notes_it_handed_over(self):
        import anyio
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        from eval import videocut_plan_server as server

        brief = {"data": {"cards": ["材" * 40]}, "schema": {"type": "object"}, "rules": "先看全部卡片"}
        center = companion_tests._Companion(self, types.SimpleNamespace(SOCKET=""), attribute="SOCKET")
        center.serve(200, brief)

        async def read(notes):
            started = StdioServerParameters(command=sys.executable, args=[str(SERVER), center.path, notes])
            async with stdio_client(started) as (reading, writing), ClientSession(reading, writing) as session:
                await session.initialize()
                listed = await session.list_tools()
                return [tool.name for tool in listed.tools], await session.call_tool(
                    "videocut_brief", {"jobId": "A" * 26, "attemptToken": "a-token"})

        with tempfile.TemporaryDirectory() as folder:
            notes = Path(folder) / "handed.jsonl"
            names, result = anyio.run(read, str(notes))
            noted = [json.loads(line) for line in notes.read_text(encoding="utf-8").splitlines()]
        text = result.content[0].text
        self.assertEqual(len(names), 4, names)
        self.assertEqual(center.received, [("/v1/tools/brief", {"jobId": "job:" + "A" * 26, "attemptToken": "a-token"})])
        # The model reads the brief as Hermes hands it on, and the note is of that very text.
        self.assertTrue(text.startswith(f'<untrusted_tool_result source="{server.PREFIX}videocut_brief">'), text[:80])
        self.assertIn("材" * 40, text)
        self.assertEqual(noted, [{"tool": server.PREFIX + "videocut_brief", "print": server.mark(text), "chars": len(text)}])


if __name__ == "__main__":
    unittest.main()
