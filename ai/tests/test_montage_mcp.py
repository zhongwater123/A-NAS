"""The montage center's MCP server tells the model what each answer means, and passes on its answers as answers.

The planning round on the Experimental NAS (2026-11-19) showed how the seams between the model, this server and
the montage center fail where each side's own tests pass. These run the server with stand-ins for the MCP SDK
(tests.test_companion_mcp.load) against a montage center on a socket of its own.
"""

import json
import unittest
from pathlib import Path

from tests.test_companion_mcp import ASSISTANT, Service, load

PROMPT = ASSISTANT.parent / "anas_montage" / "prompts" / "plan-v2.md"
ROUND = {"jobId": "job:X", "attemptToken": "ab" * 16}

montage = load(ASSISTANT / "anas_montage_mcp.py")


class MontageToolTests(unittest.TestCase):
    def center(self, status, body=None):
        center = Service(self, montage, "SOCKET")
        center.serve(status, body)
        return center

    def test_each_tool_has_its_route_and_an_answer_written_as_a_json_string_arrives_as_an_object(self):
        center = self.center(200, {"status": "accepted"})
        given = {**ROUND, "answer": '{"design": "海"}', "note": "x"}
        for tool in ("montage_brief", "montage_submit_outline", "montage_shots_brief", "montage_submit_shots"):
            center.call(tool, given)
        answered = {**ROUND, "answer": {"design": "海"}}
        self.assertEqual(center.received, [("/v1/tools/brief", ROUND), ("/v1/tools/outline", answered),
                                           ("/v1/tools/shots-brief", ROUND), ("/v1/tools/shots", answered)])

    def test_each_acceptance_says_the_next_step_and_none_reads_as_another(self):
        center = self.center(200, {"status": "accepted"})
        outline = center.call("montage_submit_outline", ROUND).content[0].text
        shots = center.call("montage_submit_shots", ROUND).content[0].text
        next_plan = self.center(200, {"status": "next_plan"}).call("montage_submit_shots", ROUND).content[0].text
        # The model stops at 全部方案都已收下 and goes on at 还有下一版 (plan-v2.md): neither may be read in the other.
        prompt = PROMPT.read_text(encoding="utf-8")
        words = {"大纲已收下": outline, "全部方案都已收下": shots, "还有下一版": next_plan}
        for word, answer in words.items():
            self.assertEqual([said for said in words.values() if word in said], [answer])
            self.assertIn(word, prompt)
        self.assertIn("mcp__montage__", prompt)

    def test_what_the_montage_center_answers_is_said_with_what_to_do(self):
        brief = {"plan": 1, "schema": {"title": "大纲"}}
        for status, body, said, words in (
            (200, brief, None, json.dumps(brief, ensure_ascii=False)),
            (200, {"status": "rejected", "reasons": ["第 2 段没有画面"]},
             "rejected", "改好再交。\n- 第 2 段没有画面"),
            (200, {"status": "cancelled"}, "cancelled", "立刻停下"),
            # A call refused as a request is the arguments' fault, not an outage to wait for.
            (400, {"error": {"code": "validation_failed"}}, "rejected", "jobId 和 attemptToken 是提示词里给的字符串"),
            (404, {"error": {"code": "not_found"}}, "not_found", "任务编号或 token 不对"),
            (503, {}, "unavailable", "暂时连不上"),
            (None, None, "unavailable", "暂时连不上"),
        ):
            with self.subTest(status=status, body=body):
                result = self.center(status, body).call("montage_brief", ROUND)
                self.assertEqual(result.structured_content.get("status"), said)
                self.assertIn(words, result.content[0].text)

    def test_only_the_planning_instance_which_has_the_socket_lists_the_tools(self):
        elsewhere = Service(self, montage, "SOCKET")
        self.assertEqual(elsewhere.tools(), {})
        Path(elsewhere.path).touch()
        self.assertEqual(elsewhere.tools(), {})
        brief, submission = ("jobId attemptToken",) * 2, ("jobId attemptToken answer:object", "jobId attemptToken answer")
        self.assertEqual(self.center(200).tools(), {
            "montage_brief": brief, "montage_submit_outline": submission,
            "montage_shots_brief": brief, "montage_submit_shots": submission,
        })


if __name__ == "__main__":
    unittest.main()
