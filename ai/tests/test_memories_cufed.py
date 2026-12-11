"""CUFED replay: the signal cache (no images or models needed)."""

import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_cufed as cufed


class SignalCacheTest(unittest.TestCase):
    def test_a_smaller_run_s_cache_is_filled_not_reused_as_is(self):
        albums = {"a": [("u1", "a/1", 1.0)], "b": [("u2", "b/1", 0.5)]}
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(cufed.signals, "query_matrix", return_value=None), \
                mock.patch.object(cufed.signals, "vector_signals", return_value={"document": 0.1}):
            cache = os.path.join(root, "runs", "cufed-signals.json")
            os.makedirs(os.path.dirname(cache))
            with open(cache, "w", encoding="utf-8") as file:
                json.dump({"cufed:a/1": {"document": 0.9}}, file)
            vectors = {"cufed:a/1": None, "cufed:b/1": None}
            table = cufed.compute_signals(root, albums, vectors, {}, cache)
            self.assertEqual(table, {"cufed:a/1": {"document": 0.9}, "cufed:b/1": {"document": 0.1}})
            with open(cache, encoding="utf-8") as file:
                self.assertEqual(json.load(file), table)
            with mock.patch.object(cufed.signals, "vector_signals", side_effect=AssertionError("recomputed")):
                self.assertEqual(cufed.compute_signals(root, albums, vectors, {}, cache), table)


if __name__ == "__main__":
    unittest.main()
