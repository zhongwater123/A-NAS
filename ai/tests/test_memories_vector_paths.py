"""Vector paths benchmark: path B's query limit (no Qdrant needed)."""

import unittest

try:
    import numpy  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the benchmark needs NumPy
    raise unittest.SkipTest("the benchmark needs NumPy") from None

from eval import memories_vector_paths as paths


class WindowCountsTest(unittest.TestCase):
    def test_limit_covers_every_photo_of_a_dense_burst(self):
        burst = [(f"k{i}", "lib", 1000 + i * 0.1) for i in range(100)]  # 100 photos in 10 s
        other = [("x", "other", 1005.0), ("late", "lib", 1000 + paths.WINDOW_S + 50)]
        counts = paths.window_counts(burst + other)
        self.assertEqual(counts[:3], [1, 2, 3])
        self.assertEqual(counts[99], 100)  # more than the old fixed 64
        self.assertEqual(counts[100:], [1, 1])  # other library; outside the window


if __name__ == "__main__":
    unittest.main()
