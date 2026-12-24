"""The statistics every memories module shares, against known values and, where installed, the libraries."""

import importlib.util
import random
import unittest

try:
    import numpy  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import importance_head, memories_types as types

LIBRARIES = importlib.util.find_spec("scipy") and importlib.util.find_spec("sklearn")


def samples():
    """Score lists of several sizes with many ties, the same on every run."""
    rng = random.Random(5)  # noqa: S311  repeatable samples, not a secret
    for size in (4, 9, 40, 200):
        for levels in (2, 5, 1000):
            yield [rng.randrange(levels) / levels for _ in range(size)], [rng.randrange(levels) / levels for _ in range(size)]


class StatisticsTest(unittest.TestCase):
    def test_auc_counts_ties_as_half(self):
        self.assertEqual(types.auc([0.9, 0.8], [0.1, 0.2]), 1.0)
        self.assertEqual(types.auc([0.5], [0.5]), 0.5)
        self.assertIsNone(types.auc([], [0.1]))

    @unittest.skipUnless(LIBRARIES, "SciPy and scikit-learn are only in the evaluation image")
    def test_auc_and_spearman_agree_with_the_libraries(self):
        from scipy.stats import spearmanr
        from sklearn.metrics import roc_auc_score

        for a, b in samples():
            truth = [0] * len(a) + [1] * len(b)
            self.assertAlmostEqual(types.auc(b, a), roc_auc_score(truth, a + b), places=12)
            if len(set(a)) > 1 and len(set(b)) > 1:
                self.assertAlmostEqual(importance_head.spearman(a, b), spearmanr(a, b).statistic, places=12)


if __name__ == "__main__":
    unittest.main()
