"""The scored scenarios' files (ai/assistant-spike/vnas_eval/files.py, policy.py), offline."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

SPIKE = Path(__file__).resolve().parents[1] / "assistant-spike"
sys.path.insert(0, str(SPIKE))

from vnas_eval.files import log_mark, read_after  # noqa: E402
from vnas_eval.policy import merged  # noqa: E402

try:
    import ruamel.yaml
except ImportError:
    ruamel = None


def append(log: Path, *rows: dict) -> None:
    with log.open("a", encoding="utf-8") as f:
        f.writelines(json.dumps(r) + "\n" for r in rows)


class ReadAfterTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.log = Path(tmp.name) / "gateway.jsonl"

    def test_only_what_came_after_the_mark(self):
        append(self.log, {"n": 1})
        mark = log_mark(self.log)
        append(self.log, {"n": 2}, {"n": 3})
        self.assertEqual(read_after(self.log, mark), [{"n": 2}, {"n": 3}])

    def test_a_log_that_did_not_exist_yet(self):
        mark = log_mark(self.log)
        self.assertEqual(read_after(self.log, mark), [])
        append(self.log, {"n": 1})
        self.assertEqual(read_after(self.log, mark), [{"n": 1}])

    def test_reads_on_across_a_rotation(self):
        # RotatingFileHandler renames the full log to .1 and starts a new one mid-turn.
        append(self.log, {"n": 1})
        mark = log_mark(self.log)
        append(self.log, {"n": 2})
        os.replace(self.log, self.log.with_name("gateway.jsonl.1"))
        append(self.log, {"n": 3})
        self.assertEqual(read_after(self.log, mark), [{"n": 2}, {"n": 3}])


@unittest.skipIf(ruamel is None, "ruamel.yaml not installed")
class PolicyTest(unittest.TestCase):
    def test_merges_key_by_key_and_keeps_off_a_string(self):
        policy = "model:\n  default: deepseek-flash\n  provider: custom\nonboarding:\n  profile_build: \"on\"\n"
        out = json.loads(merged(policy, {"model": {"default": "x"}, "onboarding": {"profile_build": "off"}}))
        self.assertEqual(out, {"model": {"default": "x", "provider": "custom"}, "onboarding": {"profile_build": "off"}})


if __name__ == "__main__":
    unittest.main()
