"""The trip review page's strata and scoring, on made-up records (no photo, no place)."""

import unittest
from datetime import datetime

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_trips_review as review


def trip(start, end, kind="trip"):
    return {"start": datetime(2025, 1, start, 10), "end": datetime(2025, 1, end, 18), "kind": kind}


class StrataTest(unittest.TestCase):
    def test_each_trip_goes_to_one_stratum_by_shared_days(self):
        old = {"L": [trip(1, 3), trip(20, 21)]}
        new = {"L": [trip(3, 5), trip(10, 11), trip(25, 25, kind="outing")]}
        found = sorted((s, r["start"].day) for s, _lib, r in review.strata(old, new))
        self.assertEqual(found, [("both", 3), ("new", 10), ("old", 20), ("outing", 25)])


class ScoreTest(unittest.TestCase):
    def test_unsure_is_not_judged_and_v3_precision_is_weighted_by_stratum_size(self):
        key = {"items": {"T1": {"stratum": "both"}, "T2": {"stratum": "both"},
                         "T3": {"stratum": "new"}, "T4": {"stratum": "new"}, "T5": {"stratum": "new"}},
               "available": {"both": 10, "new": 30}}
        answers = {"T1": {"trip": "yes", "span": "right"}, "T2": {"trip": "yes", "span": "extra"},
                   "T3": {"trip": "yes", "span": "right"}, "T4": {"trip": "no"}, "T5": {"trip": "unsure"}}
        report = review.score(key, answers)
        self.assertEqual(report["both"]["share"], 1.0)
        self.assertEqual(report["both"]["span_right"], 0.5)
        self.assertEqual((report["new"]["judged"], report["new"]["unsure"], report["new"]["share"]), (2, 1, 0.5))
        self.assertLess(report["new"]["lower95"], 0.5)
        self.assertEqual(report["v3_trip_precision"], round((10 * 1.0 + 30 * 0.5) / 40, 3))

    def test_no_precision_until_both_strata_have_answers(self):
        key = {"items": {"T1": {"stratum": "both"}, "T2": {"stratum": "new"}}, "available": {"both": 1, "new": 1}}
        self.assertNotIn("v3_trip_precision", review.score(key, {"T1": {"trip": "yes"}}))


if __name__ == "__main__":
    unittest.main()
