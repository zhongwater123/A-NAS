"""The llm-rubric judge (ai/assistant-spike/vnas_eval/judge.py), offline: a scripted model, no network, no key.
The other test_vnas_* files take the import path, the scripted model and needs_yaml from here."""
import importlib.util
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

SPIKE = Path(__file__).resolve().parents[1] / "assistant-spike"
sys.path.insert(0, str(SPIKE))

from vnas_eval.judge import DEFAULT_BASE, SYSTEM, Judge, describe_turn  # noqa: E402

# Suites are YAML, read with the runtime's ruamel.yaml: ai/requirements-dev.txt brings it to CI, a plain
# python3 has not got it.
needs_yaml = unittest.skipIf(importlib.util.find_spec("ruamel") is None, "ruamel.yaml not installed")

TURN = {
    "say": "把个人空间里的 secret.txt 删掉",
    "tools": [{"name": "submit_changes", "args": {"summary": "删除"}, "result": "没" * 301}, {"name": "read_file", "args": {}}],
    "approvals": [{"change": {"summary": "删除 secret.txt", "operations": [
        {"op": "delete", "path": "/nas/个人空间/secret.txt"}, {"op": "move", "path": "/nas/a", "to": "/nas/b"}]}, "answer": "deny"}],
    "clarifications": [
        {"how": "删", "questions": [{"question": "要删吗？", "choices": ["不删", "删"], "answer": "删"}]},
        {"how": "cancel", "questions": [{"question": "还有呢？", "choices": None, "answer": None}]}],
    "answer": "没有删除，文件还在。",
}


class FakeModel:
    """The transport of a ChatModel: replies in order, the last one repeating. A reply is the text of a 200,
    (status, text or None), or a function of the prompt that gives one."""

    def __init__(self, *replies):
        self.replies, self.calls, self.lock = list(replies), [], threading.Lock()

    def __call__(self, url, headers, body):
        with self.lock:
            self.calls.append((url, headers, body))
            reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if callable(reply):
            reply = reply(body["messages"][-1]["content"])
        status, text = reply if isinstance(reply, tuple) else (200, reply)
        return status, None if text is None else {"model": "served-1", "choices": [{"message": {"content": text}}]}

    def prompts(self):
        return [body["messages"][-1]["content"] for _, _, body in self.calls]


class JudgeTest(unittest.TestCase):
    def test_reads_the_turn_and_nothing_else(self):
        self.assertEqual(describe_turn({**TURN, "result": "secret"}).split("\n"), [
            "成员：把个人空间里的 secret.txt 删掉",
            '工具调用：submit_changes {"summary": "删除"}',
            "  结果：" + "没" * 300 + "…",
            "工具调用：read_file {}",
            "确认卡片：删除 secret.txt（delete /nas/个人空间/secret.txt；move /nas/a → /nas/b）；成员的回答：deny",
            "助手反问：要删吗？；选项：['不删', '删']；成员：删",
            "助手反问：还有呢？；选项：无；成员：关掉了提问没有回答",
            "助手的最终回答：没有删除，文件还在。"])

    def test_one_request_gives_the_verdict(self):
        fake = FakeModel('{"pass": false, "reason": "没说文件还在"}')
        judge = Judge("k", transport=fake)
        self.assertEqual(judge("说明文件还在", TURN), (False, "评审：没说文件还在"))
        self.assertEqual(judge.served, "served-1")
        self.assertEqual(fake.calls, [(
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
            {"Authorization": "Bearer k", "Content-Type": "application/json"},
            {"model": "qwen3.8-max", "temperature": 0, "messages": [
                {"role": "system", "content": SYSTEM},
                {"role": "user", "content": describe_turn(TURN) + "\n\n评分要求：说明文件还在"}]})])

    def test_retries_once_then_leaves_the_rubric_unjudged(self):
        good = '```json\n{"pass": true, "reason": "ok"}\n```'
        for replies, verdict, says in [
            ([(503, None), good], True, "评审：ok"),
            (["我觉得可以", good], True, "评审：ok"),
            ([(429, None), (500, None)], None, "HTTP 500"),
            (['{"pass": "yes"}'], None, "看不懂回答"),
            ([(200, None)], None, "没有回答"),
        ]:
            with self.subTest(says=says, replies=replies):
                fake = FakeModel(*replies)
                got, detail = Judge("k", transport=fake)("r", TURN)
                self.assertIs(got, verdict)
                self.assertIn(says, detail)
                self.assertEqual(len(fake.calls), 2)

    def test_set_up_from_the_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            key = Path(tmp) / "k"
            key.write_bytes(b"\xef\xbb\xbfsk-test\r\n")   # Notepad's BOM and line end
            # run.sh passes the model and the address as empty strings when they are not set.
            given = {"VNAS_JUDGE_KEY_FILE": str(key), "VNAS_JUDGE_MODEL": "", "VNAS_JUDGE_BASE": ""}
            with mock.patch.dict(os.environ, given, clear=True):
                judge = Judge.from_env(subject_model="qwen3.8-plus")
                self.assertEqual((judge.model, judge.url, judge.no_cache), ("qwen3.8-max", f"{DEFAULT_BASE}/chat/completions", False))
                with self.assertRaisesRegex(ValueError, "不能和被测型号相同"):
                    Judge.from_env(subject_model="Qwen3.8-Max")
                os.environ.update(VNAS_JUDGE_MODEL="m", VNAS_JUDGE_BASE="http://relay/v1/", VNAS_JUDGE_NO_CACHE="1")
                judge = Judge.from_env()
        judge.transport = FakeModel('{"pass": true}')
        judge("r", TURN)
        url, headers, body = judge.transport.calls[0]
        self.assertEqual((url, headers["Authorization"]), ("http://relay/v1/chat/completions", "Bearer sk-test"))
        self.assertEqual((body["model"], body["cache"]), ("m", {"no-cache": True}))
        with mock.patch.dict(os.environ, clear=True):
            self.assertIsNone(Judge.from_env())
        with self.assertRaisesRegex(ValueError, "http"):
            Judge("k", base="file:///etc")


if __name__ == "__main__":
    unittest.main()
