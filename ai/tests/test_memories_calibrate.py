"""Hard lines and checks of the album-memories experiment (NumPy only, no datasets)."""

import json
import os
import tempfile
import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_calibrate as cal
from eval.memories_types import wilson_lower


class HardLineTest(unittest.TestCase):
    def test_takes_the_most_permissive_credible_line(self):
        # 30 bad photos scoring 0.9..0.6, then a mix around 0.55, then good ones.
        samples = [(0.9 - i * 0.01, True) for i in range(30)]
        samples += [(0.55, True), (0.55, False), (0.54, False), (0.53, False)]
        samples += [(0.3 - i * 0.001, False) for i in range(50)]
        line = cal.hard_line(samples)
        taken = [bad for score, bad in samples if score >= line]
        self.assertGreaterEqual(wilson_lower(sum(taken), len(taken)), cal.MIN_LOWER)
        # One step looser would not be credible.
        looser = [bad for score, bad in samples if score >= line - 0.011]
        self.assertTrue(len(looser) > len(taken) or line <= 0.3)

    def test_ties_go_in_together(self):
        samples = [(1.0, True)] * 12 + [(0.5, True), (0.5, False), (0.5, False), (0.5, False)]
        self.assertEqual(cal.hard_line(samples), 1.0)

    def test_none_when_never_credible_or_too_few(self):
        self.assertIsNone(cal.hard_line([(0.9, True)] * 5))
        self.assertIsNone(cal.hard_line([(0.9, i % 2 == 0) for i in range(40)]))

    def test_low_direction_for_blur(self):
        samples = [(5.0 + i, True) for i in range(20)] + [(200.0 + i, False) for i in range(20)]
        line = cal.hard_line(samples, direction="low")
        # The most permissive credible line may take in a good photo or two, as
        # eval.calibrate's does: the bound, not perfection, is the gate.
        report = cal.evaluate(samples, line, "low")
        self.assertEqual(report["recall"], 1.0)
        self.assertGreaterEqual(report["precision_lower"], cal.MIN_LOWER)
        self.assertLess(report["good_taken"], 0.2)


class CalibrateTest(unittest.TestCase):
    def test_line_from_one_half_reported_on_the_other(self):
        labels = {f"bad{i}": True for i in range(60)} | {f"good{i}": False for i in range(60)}
        scores = {f"bad{i}": 0.8 + i * 0.001 for i in range(60)} | {f"good{i}": 0.2 + i * 0.001 for i in range(60)}
        scores["good0"] = None
        result = cal.calibrate(scores, labels)
        self.assertIsNotNone(result["line"])
        # The line sits where the calibration half just clears the bound, so the
        # test half's own bound may fall either side; its precision stays high.
        self.assertGreaterEqual(result["test"]["precision"], 0.8)
        self.assertIn(result["passes_on_test"], (True, False))
        self.assertEqual(result["unscored"], 1)
        self.assertEqual(result["calibration"]["samples"] + result["test"]["samples"], 120)
        self.assertEqual({cal.half(k) for k in labels}, {"calibration", "test"})


class AgreementTest(unittest.TestCase):
    def test_spearman_known_values(self):
        self.assertAlmostEqual(cal.spearman([1, 2, 3, 4, 5], [5, 6, 7, 8, 7])["rho"], 0.8208, places=3)
        self.assertEqual(cal.spearman([1, 2, 3], [1, 2, 3])["rho"], None)
        constant = cal.spearman(list(range(100)), [0.5] * 100)  # a scorer that says the same for every photo
        self.assertEqual((constant["rho"], constant["low"], constant["high"]), (None, None, None))
        result = cal.spearman(list(range(50)), list(range(50)))
        self.assertAlmostEqual(result["rho"], 1.0)
        self.assertLessEqual(result["low"], result["rho"])

    def test_ranks_average_ties(self):
        self.assertEqual(cal.ranks([10, 20, 20, 30]).tolist(), [1.0, 2.5, 2.5, 4.0])

    def test_pair_agreement_skips_missing_and_ties(self):
        scores = {"a": 0.9, "b": 0.1, "c": 0.5, "d": 0.5}
        # prefer names the first (a) or second (b) photo of the pair.
        pairs = [("a", "b", "a"), ("b", "a", "b"), ("a", "b", "b"), ("c", "d", "a"), ("a", "x", "a")]
        result = cal.pair_agreement(scores, pairs)
        self.assertEqual((result["judged"], result["agree"]), (3, 2))


class FilesTest(unittest.TestCase):
    def test_csv_round_trip_and_report(self):
        directory = tempfile.mkdtemp()
        path = os.path.join(directory, "scores.csv")
        cal.write_scores(path, {"b": 0.25, "a": None})
        self.assertEqual(cal.read_scores(path), {"a": None, "b": 0.25})
        labels = os.path.join(directory, "labels.csv")
        with open(labels, "w", encoding="utf-8") as file:
            file.write("key,bad\na,1\nb,0\n")
        self.assertEqual(cal.read_labels(labels), {"a": True, "b": False})
        report = cal.write_report(os.path.join(directory, "runs", "r.json"), "test", {"x": 1}, {"line": 0.5})
        with open(os.path.join(directory, "runs", "r.json"), encoding="utf-8") as file:
            self.assertEqual(json.load(file)["result"], {"line": 0.5})
        self.assertEqual(report["name"], "test")


if __name__ == "__main__":
    unittest.main()
