"""S2's judged pairs: the scan of W and tau, on synthetic data."""

import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_pairs as pairs


def judged(count, seconds, cosine, answer):
    return [{"seconds": seconds, "cosine": cosine, "answer": answer}] * count


class ScanTest(unittest.TestCase):
    def test_chooses_the_widest_setting_that_passes_the_gate(self):
        result = pairs.scan(judged(40, 1, 0.97, "same") + judged(20, 8, 0.93, "same")
                            + judged(30, 25, 0.88, "different")
                            + judged(1, 1, 0.99, "unsure") + [{"seconds": 1, "cosine": 0.99}])
        self.assertEqual((result["decided"], result["same"]), (90, 60))
        # Ties on same-moment pairs go to the strictest setting: the shorter window, the higher cosine.
        chosen = result["chosen"]
        self.assertEqual([chosen[k] for k in ("window", "cosine", "merged", "same", "precision", "recall")],
                         [10, 0.92, 60, 60, 1.0, 1.0])
        # Merged pairs that are half wrong never pass.
        self.assertIsNone(pairs.scan(judged(20, 1, 0.99, "same") + judged(20, 1, 0.99, "different"))["chosen"])

    def test_weights_follow_the_bins_population(self):
        sampled = [{"cosine": 0.5}, {"cosine": 0.5}, {"cosine": 0.98}]
        self.assertEqual(pairs.bin_weights(sampled, [0.1] * 100 + [0.99] * 10), [50.0, 50.0, 10.0])
        # A common low-cosine "different" pair now outweighs the rare high-cosine "same" ones.
        rows = judged(12, 1, 0.99, "same") + judged(4, 1, 0.93, "different")
        for weight, precision, effective in ((1.0, 12 / 16, 16.0), (10.0, 12 / 52, 52 * 52 / 412)):
            found = pairs.measure([(r, 1.0 if r["answer"] == "same" else weight) for r in rows], 30, 0.9, 12)
            self.assertAlmostEqual(found["precision"], precision)
            self.assertAlmostEqual(found["effective"], effective)

    def test_calibrate_chooses_on_one_half_and_reports_the_other(self):
        rows = [{"key_a": f"a{i}", "key_b": f"b{i}", **row} for i, row in enumerate(judged(80, 1, 0.99, "same"))]
        result = pairs.calibrate(rows)
        self.assertEqual(result["calibration"]["decided"] + result["test"]["merged"], 80)
        self.assertGreater(min(result["calibration"]["decided"], result["test"]["merged"]), 20)
        self.assertTrue(result["test"]["passes"])
        self.assertEqual(result["all"]["decided"], 80)


if __name__ == "__main__":
    unittest.main()
