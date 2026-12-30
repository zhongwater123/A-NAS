"""CUFED replay: the signal cache, external scores and the nested importance head (no images or models needed)."""

import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import importance_head, memories_cufed as cufed, memories_select as select


class CacheAndCoverageTest(unittest.TestCase):
    def test_the_signal_cache_is_filled_where_it_lacks_and_not_reused_for_other_inputs(self):
        a, b = {"a": [("u1", "a/1", 1.0)]}, {"b": [("u2", "b/1", 0.5)]}
        only_a, both = {"cufed:a/1": None}, {"cufed:a/1": None, "cufed:b/1": None}
        with tempfile.TemporaryDirectory() as root, mock.patch.object(cufed.signals, "query_matrix", return_value=None):
            cache = os.path.join(root, "runs", "cufed-signals.json")

            def run(albums, vectors, document, model_id="m1"):
                with mock.patch.object(cufed.signals, "vector_signals", return_value={"document": document}):
                    return cufed.compute_signals(root, albums, vectors, {}, cache, model_id)

            self.assertEqual(run(a, only_a, 0.9), {"cufed:a/1": {"document": 0.9}})
            # More albums, before their vectors were made; then with them; then nothing left to compute.
            self.assertEqual(run(a | b, only_a, 0.8), {"cufed:a/1": {"document": 0.9}, "cufed:b/1": {}})
            full = {"cufed:a/1": {"document": 0.9}, "cufed:b/1": {"document": 0.1}}
            self.assertEqual(run(a | b, both, 0.1), full)
            self.assertEqual(run(a | b, both, 0.7), full)
            with open(cache, encoding="utf-8") as file:
                self.assertEqual(json.load(file)["photos"], full)
            self.assertEqual(run(a, only_a, 0.5, model_id="m2"), {"cufed:a/1": {"document": 0.5}})
            with open(cache, "w", encoding="utf-8") as file:
                json.dump({"cufed:a/1": {"document": 0.9}}, file)  # the format before inputs were kept
            self.assertEqual(run(a, only_a, 0.4, model_id="m2"), {"cufed:a/1": {"document": 0.4}})

    def test_every_method_is_scored_on_the_photos_the_head_covers(self):
        albums = {"a": [("u", "a/1", 1.0), ("u", "a/2", 0.0), ("u", "a/3", 0.5)],
                  "b": [("u", "b/1", 1.0), ("u", "b/2", 0.0)]}
        table = {"cufed:a/1": {"importance": 0.9}, "cufed:a/2": {"importance": 0.0}, "cufed:a/3": {},
                 "cufed:b/1": {"importance": 0.4}}
        kept, coverage = cufed.restrict(albums, table, {"importance"})
        self.assertEqual(kept, {"a": albums["a"][:2]})
        self.assertEqual(coverage,
                         {"signals": ["importance"], "photos_matched": 3, "photos": 5, "albums_kept": 1, "albums": 2})
        self.assertEqual(cufed.restrict(albums, table, set())[0], albums)
        with self.assertRaises(SystemExit):  # no photo with a value: nothing to report
            cufed.restrict(albums, {}, {"importance"})


def synthetic(albums=40, photos=8, dim=6):
    """Albums whose importance follows a direction of the vectors, plus noise."""
    rng = np.random.default_rng(0)
    direction = rng.normal(size=dim)
    data, vectors = {}, {}
    for name in (f"al{a}/{i}" for a in range(albums) for i in range(photos)):
        v = rng.normal(size=dim)
        vectors["cufed:" + name] = v / np.linalg.norm(v)
        data.setdefault(name.split("/")[0], []).append(["u", name, float(v @ direction + rng.normal(0, 0.3))])
    return data, vectors


def fold(key):
    return cufed.fold_of(key.removeprefix("cufed:").split("/")[0])


class NestedHeadTest(unittest.TestCase):
    def test_an_outer_fold_s_ratings_never_reach_the_values_its_weights_are_chosen_on(self):
        albums, vectors = synthetic()
        flipped = {a: [[u, n, -s] for u, n, s in rows] if fold(a) == 0 else rows for a, rows in albums.items()}
        before = cufed.nested_head(albums, vectors)[0]
        self.assertEqual(set(before), set(vectors))
        self.assertEqual(cufed.nested_head(flipped, vectors)[0], before)
        # importance_head's plain out-of-fold predictions of the other folds do move.
        plain, moved = (importance_head.out_of_fold(importance_head.album_rows(a, vectors))[0]
                        for a in (albums, flipped))
        self.assertTrue(any(plain[k] != moved[k] for k in vectors if fold(k) != 0))

    def test_cross_validation_reads_each_fold_s_own_values(self):
        albums, vectors = synthetic(albums=10, photos=6)
        prepared = cufed.prepare(albums, vectors, {key: {} for key in vectors})
        per_fold = {f: {key: 1.0 if f == fold(key) else None for key in vectors} for f in range(cufed.FOLDS)}
        seen = []

        def evaluate(albums, weights, lam):
            seen.append({p.signals["importance"] for _a, photos, _i in albums for p in photos})
            return 0.0, 0.0, [0.0] * len(albums)

        with mock.patch.object(cufed, "evaluate", side_effect=evaluate), \
                mock.patch.object(cufed, "weight_grid", return_value=iter([dict(select.WEIGHTS)])):
            cufed.cross_validate(prepared, select.LAMBDA, per_fold=per_fold)
        # Each fold's training albums (the others) read None, its test albums 1.0: values never mix across folds.
        self.assertEqual(seen, [{None}, {1.0}] * cufed.FOLDS)
        self.assertFalse(any("importance" in p.signals for _a, ps, _i in prepared for p in ps))  # copies, not edits


if __name__ == "__main__":
    unittest.main()
