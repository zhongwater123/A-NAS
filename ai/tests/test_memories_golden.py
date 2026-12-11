"""The golden file for the Go tests is up to date with B's album-memories code."""

import json
import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_golden as golden


class GoldenTest(unittest.TestCase):
    def test_file_matches_the_code(self):
        with open(golden.GOLDEN, encoding="utf-8") as file:
            written = file.read()
        self.assertEqual(written, golden.render(), "run python -m eval.memories_golden")

    def test_cases_cover_every_part(self):
        data = json.loads(golden.render())
        self.assertEqual(sorted(data), ["g1", "g4", "s1", "s2", "s3", "s4", "s5"])
        self.assertEqual(data["s2"]["stacks"], [["a", "b", "c"], ["e", "f"]])
        self.assertEqual(data["g4"]["plans"][0]["problems"], [])
        self.assertTrue(all(case["problems"] for case in data["g4"]["plans"][1:]))


if __name__ == "__main__":
    unittest.main()
