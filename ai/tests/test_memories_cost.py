"""Stage 7's measurement of the daily pass."""

import unittest

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_cost as cost
from tests.test_memories_pipeline import library


class MeasureTest(unittest.TestCase):
    def test_one_library_reports_the_daily_pass(self):
        photos = library()
        head = (np.ones(8) / 8, 0.0)
        row = cost.measure("u", photos, [], [], head, {"sharpness": 0.5, "importance": 0.5})
        self.assertEqual(row["photos"], 20)
        self.assertEqual(row["today"], "2025-01-01")
        self.assertEqual(row["stories_considered"]["events"], 2)
        self.assertGreaterEqual(row["daily_cpu_s"], 0)


if __name__ == "__main__":
    unittest.main()
