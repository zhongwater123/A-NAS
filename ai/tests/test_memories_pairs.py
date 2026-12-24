"""S2's judged pairs: the scan of W and tau, on synthetic data."""

import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_pairs as pairs


class ScanTest(unittest.TestCase):
    def test_chooses_the_widest_setting_that_passes_the_gate(self):
        judged = [{"seconds": 1, "cosine": 0.97, "answer": "same"} for _ in range(40)]
        judged += [{"seconds": 8, "cosine": 0.93, "answer": "same"} for _ in range(20)]
        judged += [{"seconds": 25, "cosine": 0.88, "answer": "different"} for _ in range(30)]
        judged += [{"seconds": 1, "cosine": 0.99, "answer": "unsure"}, {"seconds": 1, "cosine": 0.99}]
        result = pairs.scan(judged)
        self.assertEqual((result["decided"], result["same"]), (90, 60))
        chosen = result["chosen"]
        self.assertEqual((chosen["same"], chosen["merged"]), (60, 60))
        # Ties on same-moment pairs go to the strictest setting: the shorter window, the higher cosine.
        self.assertEqual((chosen["window"], chosen["cosine"]), (10, 0.92))
        self.assertEqual(chosen["recall"], 1.0)

    def test_nothing_passes_when_merged_pairs_are_mixed(self):
        judged = [{"seconds": 1, "cosine": 0.99, "answer": a} for a in ["same", "different"] * 20]
        self.assertIsNone(pairs.scan(judged)["chosen"])

    def test_weights_follow_the_bins_population(self):
        judged = [{"cosine": 0.5}, {"cosine": 0.5}, {"cosine": 0.98}]
        population = [0.1] * 100 + [0.99] * 10
        self.assertEqual(pairs.bin_weights(judged, population), [50.0, 50.0, 10.0])
        # A common low-cosine "different" pair now outweighs the rare high-cosine "same" ones.
        rows = [{"seconds": 1, "cosine": 0.99, "answer": "same"} for _ in range(12)]
        rows += [{"seconds": 1, "cosine": 0.93, "answer": "different"} for _ in range(4)]
        plain = pairs.measure([(r, 1.0) for r in rows], 30, 0.9, 12)
        weighted = pairs.measure([(r, 1.0 if r["cosine"] > 0.95 else 10.0) for r in rows], 30, 0.9, 12)
        self.assertAlmostEqual(plain["precision"], 0.75)
        self.assertAlmostEqual(weighted["precision"], 12 / 52)
        self.assertLess(weighted["effective"], 16)

    def test_calibrate_chooses_on_one_half_and_reports_the_other(self):
        judged = [{"key_a": f"a{i}", "key_b": f"b{i}", "seconds": 1, "cosine": 0.99, "answer": "same"} for i in range(80)]
        result = pairs.calibrate(judged)
        self.assertEqual(result["calibration"]["decided"] + result["test"]["merged"], 80)
        self.assertTrue(result["test"]["passes"])
        self.assertEqual(result["all"]["decided"], 80)


if __name__ == "__main__":
    unittest.main()
