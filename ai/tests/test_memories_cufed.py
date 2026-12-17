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


class SignalCacheTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.cache = os.path.join(self.root, "runs", "cufed-signals.json")
        self.albums = {"a": [("u1", "a/1", 1.0)], "b": [("u2", "b/1", 0.5)]}
        patches = [mock.patch.object(cufed.signals, "query_matrix", return_value=None)]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def run_with(self, vectors, model_id="m1", document=0.1):
        with mock.patch.object(cufed.signals, "vector_signals", return_value={"document": document}) as computed:
            table = cufed.compute_signals(self.root, self.albums, vectors, {}, self.cache, model_id)
        return table, computed.call_count

    def test_a_smaller_run_s_cache_is_filled_not_reused_as_is(self):
        vectors = {"cufed:a/1": None, "cufed:b/1": None}
        self.albums, albums = {"a": self.albums["a"]}, self.albums
        self.run_with(vectors, document=0.9)
        self.albums = albums
        table, calls = self.run_with(vectors)
        self.assertEqual(table, {"cufed:a/1": {"document": 0.9}, "cufed:b/1": {"document": 0.1}})
        self.assertEqual(calls, 1)
        with open(self.cache, encoding="utf-8") as file:
            self.assertEqual(json.load(file)["photos"], table)
        self.assertEqual(self.run_with(vectors), (table, 0))

    def test_vectors_made_after_the_first_run_are_added_to_its_photos(self):
        table, calls = self.run_with({})
        self.assertEqual((table, calls), ({"cufed:a/1": {}, "cufed:b/1": {}}, 0))
        table, calls = self.run_with({"cufed:a/1": None, "cufed:b/1": None})
        self.assertEqual((table, calls), ({"cufed:a/1": {"document": 0.1}, "cufed:b/1": {"document": 0.1}}, 2))

    def test_another_vector_model_or_an_old_cache_is_not_reused(self):
        vectors = {"cufed:a/1": None, "cufed:b/1": None}
        self.run_with(vectors, model_id="m1", document=0.9)
        self.assertEqual(self.run_with(vectors, model_id="m2")[1], 2)
        with open(self.cache, "w", encoding="utf-8") as file:
            json.dump({"cufed:a/1": {"document": 0.9}}, file)  # the format before inputs were kept
        self.assertEqual(self.run_with(vectors, model_id="m2")[1], 2)


class ScoresTest(unittest.TestCase):
    def test_an_empty_cell_does_not_wipe_an_earlier_file_s_score(self):
        root = tempfile.mkdtemp()
        para, spaq = os.path.join(root, "para.csv"), os.path.join(root, "spaq.csv")
        with open(para, "w", encoding="utf-8") as file:
            file.write("key,charm_para,charm_spaq\ncufed:a/1,3.5,\n")
        with open(spaq, "w", encoding="utf-8") as file:
            file.write("key,charm_para,charm_spaq\ncufed:a/1,,0.7\n")
        self.assertEqual(cufed.read_scores([para, spaq]), {"cufed:a/1": {"charm_para": 3.5, "charm_spaq": 0.7}})

    def test_every_method_is_scored_on_the_photos_the_column_covers(self):
        albums = {"a": [("u", "a/1", 1.0), ("u", "a/2", 0.0), ("u", "a/3", 0.5)], "b": [("u", "b/1", 1.0), ("u", "b/2", 0.0)]}
        table = {"cufed:a/1": {"importance": 0.9}, "cufed:a/2": {"importance": 0.1}, "cufed:a/3": {},
                 "cufed:b/1": {"importance": 0.4}}
        kept, coverage = cufed.restrict(albums, table, {"importance"})
        self.assertEqual(kept, {"a": albums["a"][:2]})
        self.assertEqual(coverage, {"signals": ["importance"], "photos_matched": 3, "photos": 5, "albums_kept": 1,
                                    "albums": 2})
        self.assertEqual(cufed.restrict(albums, table, set())[0], albums)

    def test_a_column_that_matches_no_photo_stops_the_run(self):
        albums = {"a": [("u", "a/1", 1.0), ("u", "a/2", 0.0)]}
        table = cufed.with_external({"cufed:a/1": {}, "cufed:a/2": {}}, {"cufed:x/1": {"learned": 0.3}},
                                    "importance", "learned")
        with self.assertRaises(SystemExit):
            cufed.restrict(albums, table, {"importance"})


def synthetic(seed=0, albums=40, photos=8, dim=6):
    """Albums whose importance follows a direction of the vectors, plus noise."""
    rng = np.random.default_rng(seed)
    direction = rng.normal(size=dim)
    data, vectors = {}, {}
    for a in range(albums):
        rows = []
        for i in range(photos):
            v = rng.normal(size=dim)
            v /= np.linalg.norm(v)
            vectors[f"cufed:al{a}/{i}"] = v
            rows.append([f"u{a}-{i}", f"al{a}/{i}", float(v @ direction + rng.normal(0, 0.3))])
        data[f"al{a}"] = rows
    return data, vectors


class NestedHeadTest(unittest.TestCase):
    def test_an_outer_fold_s_ratings_never_reach_the_values_its_weights_are_chosen_on(self):
        albums, vectors = synthetic()
        self.assertEqual(len({cufed.fold_of(a) for a in albums}), cufed.FOLDS)
        flipped = {a: [[u, n, -s] for u, n, s in rows] if cufed.fold_of(a) == 0 else rows for a, rows in albums.items()}
        before, after = cufed.nested_head(albums, vectors)[0], cufed.nested_head(flipped, vectors)[0]
        training = [k for k in before if cufed.fold_of(k.removeprefix("cufed:").split("/")[0]) != 0]
        self.assertEqual(len(before), len(vectors))
        self.assertEqual(max(abs(before[k] - after[k]) for k in training), 0.0)
        # The fold's own albums are predicted by a head that never saw them either.
        testing = [k for k in before if k not in set(training)]
        self.assertEqual(max(abs(before[k] - after[k]) for k in testing), 0.0)
        # importance_head's plain out-of-fold predictions, which --importance learned read, do move.
        plain = importance_head.out_of_fold(importance_head.album_rows(albums, vectors))[0]
        moved = importance_head.out_of_fold(importance_head.album_rows(flipped, vectors))[0]
        self.assertGreater(max(abs(plain[k] - moved[k]) for k in training), 0.0)

    def test_cross_validation_reads_each_fold_s_own_values(self):
        albums, vectors = synthetic(albums=10, photos=6)
        table = {"cufed:" + name: {} for rows in albums.values() for _u, name, _s in rows}
        prepared = cufed.prepare(albums, vectors, table)
        per_fold = {f: {key: (1.0 if f == cufed.fold_of(key.split(":")[1].split("/")[0]) else None) for key in table}
                    for f in range(cufed.FOLDS)}
        seen = []

        def evaluate(albums, weights, lam):
            seen.extend(p.signals.get("importance") for _a, photos, _i in albums for p in photos)
            return 0.0, 0.0, [0.0] * len(albums)

        with mock.patch.object(cufed, "evaluate", side_effect=evaluate), \
                mock.patch.object(cufed, "weight_grid", return_value=iter([dict(select.WEIGHTS)])):
            cufed.cross_validate(prepared, select.LAMBDA, per_fold=per_fold)
        # Training albums (other folds) read None, the test fold 1.0: values never mix across folds.
        self.assertEqual(seen.count(1.0), len(table))
        self.assertFalse(any("importance" in p.signals for _a, ps, _i in prepared for p in ps))  # copies, not edits


if __name__ == "__main__":
    unittest.main()
