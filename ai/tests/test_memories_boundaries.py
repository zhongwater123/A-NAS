"""Stage 2's within-day boundary scoring on a tiny synthetic day."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_boundaries as b


class BoundaryTest(unittest.TestCase):
    def test_a_visual_rule_beats_a_plain_gap_where_only_one_gap_changes_the_scene(self):
        # Ten photos ten minutes apart; an hour more before the 4th, two more before the 7th,
        # where the scene (the vector) changes too.
        times = [datetime(2015, 6, 1, 9) + timedelta(hours=i / 6 + (i >= 3) + 2 * (i >= 6)) for i in range(10)]
        vectors = np.eye(4)[[0] * 6 + [1] * 4]
        rows = b.within_day(times, vectors, {"asked": [3, 5, 6], "locked": [5], "cuts": [6]})
        self.assertEqual([(i, round(gap, 3), round(change, 6), marked) for i, gap, change, marked in rows],
                         [(3, 1.167, 0.0, False), (6, 2.167, 1.0, True)])
        self.assertEqual(b.scores(rows, b.fixed(1)),
                         {"f1": 2 / 3, "precision": 0.5, "recall": 1.0, "cuts": 2, "truth": 1})
        self.assertEqual(b.scores(rows, b.visual(**b.calibrate(rows)))["f1"], 1.0)
        self.assertEqual(b.column_auc(rows, 2), 1.0)


if __name__ == "__main__":
    unittest.main()
