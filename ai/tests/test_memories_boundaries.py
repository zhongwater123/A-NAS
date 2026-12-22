"""Stage 2's within-day boundary scoring on a tiny synthetic day."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_boundaries as b


def day():
    """Ten photos on one day: two scenes (vectors e0, e1) with a 2-hour gap between
    them, and a 1-hour gap inside the first scene."""
    start = datetime(2015, 6, 1, 9)
    times, vectors = [], []
    for i in range(10):
        extra = timedelta(hours=1) if i >= 3 else timedelta()
        extra += timedelta(hours=2) if i >= 6 else timedelta()
        times.append(start + timedelta(minutes=10 * i) + extra)
        v = np.zeros(4)
        v[0 if i < 6 else 1] = 1.0
        vectors.append(v)
    labels = {"asked": [3, 6], "locked": [], "cuts": [6]}
    return times, np.stack(vectors), labels


class BoundaryTest(unittest.TestCase):
    def test_rows_carry_gap_and_visual_change(self):
        times, vectors, labels = day()
        rows = b.within_day(times, vectors, labels)
        self.assertEqual([r[0] for r in rows], [3, 6])
        self.assertAlmostEqual(rows[0][1], 1 + 10 / 60)
        self.assertAlmostEqual(rows[0][2], 0.0)
        self.assertAlmostEqual(rows[1][2], 1.0)
        self.assertEqual([r[3] for r in rows], [False, True])

    def test_visual_rule_beats_a_plain_gap_here_and_calibration_finds_it(self):
        times, vectors, labels = day()
        rows = b.within_day(times, vectors, labels)
        self.assertEqual(b.scores(rows, b.fixed(1))["precision"], 0.5)
        params = b.calibrate(rows)
        self.assertEqual(b.scores(rows, b.visual(**params))["f1"], 1.0)
        self.assertEqual(b.column_auc(rows, 2), 1.0)


if __name__ == "__main__":
    unittest.main()
