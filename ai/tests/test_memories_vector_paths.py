"""Vector paths benchmark: path B's query limit and path A's indexing (no Qdrant needed)."""

import os
import sqlite3
import tempfile
import unittest

try:
    import numpy as np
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


class IngestTest(unittest.TestCase):
    def test_indexing_a_photo_stores_its_burst_links(self):
        vectors = np.array([[1, 0], [1, 0.01], [1, 0.02], [0, 1], [1, 0]], dtype=np.float32)
        vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
        keys = ["d", "c", "b", "a", "e"]  # c and b share a second: the Catalog's order decides, not the key's
        head = (np.array([1.0, 0.0]), 0.0)
        matrices = {"document": np.eye(2, dtype=np.float32), "nudity": np.eye(2, dtype=np.float32)}

        def links(path):
            db = sqlite3.connect(path)
            try:
                return set(db.execute("SELECT earlier, later FROM memories_bursts"))
            finally:
                db.close()

        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "catalog.sqlite")
            paths.build_catalog(path, keys, ["lib"] * 4 + ["other"], np.array([20, 10, 10, 11, 10]), vectors, head, matrices)
            built = links(path)
            self.assertEqual(built, {("c", "b"), ("b", "d"), ("c", "d")})
            db = sqlite3.connect(path)
            with db:
                db.execute("DELETE FROM memories_bursts")  # as if none of them had been indexed
            db.close()
            report = paths.ingest_a(path, head, matrices, sorted(keys))
            self.assertEqual(report["photos"], 5)
            self.assertEqual(links(path), built)
            paths.ingest_a(path, head, matrices, sorted(keys))  # indexed again: the same links, none twice
            self.assertEqual(links(path), built)


if __name__ == "__main__":
    unittest.main()
