"""The importance head's training and evaluation (NumPy only, synthetic albums)."""

import os
import tempfile
import unittest

try:
    import numpy as np
except ImportError:  # make ai-test runs without NumPy; the evaluation needs it
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import importance_head as head


def synthetic(albums=40, size=12, seed=0, noise=0.1, width=8):
    """Albums whose importance is the first vector coordinate plus noise."""
    rng = np.random.default_rng(seed)
    rows = []
    for a in range(albums):
        x = rng.normal(size=(size, width))
        importance = (x[:, 0] + noise * rng.normal(size=size)).tolist()
        keys = [f"cufed:album{a}/{i}" for i in range(size)]
        rows.append((f"album{a}", keys, x, np.asarray(head.percentiles(importance)), importance))
    return rows


class ImportanceHeadTest(unittest.TestCase):
    def test_percentiles_and_rank_correlation_share_tied_ranks(self):
        for values, expected in (([3.0, 1.0, 2.0], [1.0, 0.0, 0.5]), ([1.0, 1.0, 2.0], [0.25, 0.25, 1.0]),
                                 ([7.0], [0.5])):
            self.assertEqual(head.percentiles(values), expected)
        for a, b, expected in (([1, 2, 3], [0, 0, 1], 0.866),
                               ([1, 2, 3], [5, 5, 5], 0.0),  # constant ratings carry no order
                               ([1, 2], [1, 2], 1.0), ([1, 2], [2, 1], -1.0), ([7], [7], 0.0)):
            self.assertAlmostEqual(head.spearman(a, b), expected, places=3, msg=(a, b))

    def test_recovers_a_planted_signal_with_heads_not_trained_on_the_album(self):
        rows = synthetic()
        predictions, chosen = head.out_of_fold(rows)
        self.assertEqual(set(predictions), {key for r in rows for key in r[1]})
        result = head.summary(head.evaluate(rows, predictions), chosen)
        self.assertEqual((result["albums"], result["photos"], len(result["alpha_per_fold"])), (40, 480, head.FOLDS))
        self.assertGreater(result["spearman"], 0.8)
        self.assertGreater(result["ndcg_head"], result["ndcg_random"])
        self.assertGreater(result["interval_95"][0], 0)
        self.assertGreater(result["interval_95_raw"][0], 0)
        # Other ratings for one fold's albums change nothing about that fold, neither its strength nor its predictions.
        changed = [(a, keys, x, 1 - y, i) if head.fold_of(a) == 0 else (a, keys, x, y, i) for a, keys, x, y, i in rows]
        again, chosen_again = head.out_of_fold(changed)
        same = {a for a, keys, *_ in rows if all(again[key] == predictions[key] for key in keys)}
        self.assertEqual(same, {r[0] for r in rows if head.fold_of(r[0]) == 0})
        self.assertEqual(chosen_again[0], chosen[0])

    def test_the_strength_is_chosen_on_albums_kept_out_of_the_training(self):
        rows = synthetic(albums=30, size=6, noise=1.0, width=20)  # so little signal that a head trained on all overfits
        held = [r for r in rows if head.fold_of(r[0] + "#inner") == 0]
        train = [r for r in rows if head.fold_of(r[0] + "#inner") != 0]

        def best(training):
            def score(alpha):
                w, b = head.fit(training, alpha)
                return np.mean([head.spearman(r[2] @ w + b, r[3]) for r in held])
            return max(head.ALPHAS, key=score)

        self.assertNotEqual(best(rows), best(train))
        self.assertEqual(head.choose_alpha(rows), best(train))

    def test_the_gain_is_the_percentile_so_ndcg_is_never_negative(self):
        self.assertAlmostEqual(head.ndcg([1, 2], [0.1, 0.9, 0.5]), 1.0)  # the ideal order
        self.assertAlmostEqual(head.ndcg([0, 2], [0.1, 0.9, 0.5]), 0.3418, places=4)
        # Ratings run from -2 to 2. The picks below are the album's six worst photos.
        importance = [2.0, 1.0, -0.5, -0.8, -1.0, -1.2, -1.5, -2.0]
        y = np.asarray(head.percentiles(importance))
        rows = [("a", [f"cufed:a/{i}" for i in range(8)], np.zeros((8, 2)), y, importance)]
        album = head.evaluate(rows, {f"cufed:a/{i}": float(i) for i in range(8)})[0]
        self.assertAlmostEqual(album["ndcg"], head.ndcg([7, 6, 5, 4, 3, 2], y.tolist()))
        self.assertAlmostEqual(album["ndcg_raw"], head.ndcg([7, 6, 5, 4, 3, 2], importance))
        self.assertLess(album["ndcg_raw"], 0)
        self.assertTrue(0 < album["ndcg"] < album["random"])

    def test_exported_head_predicts_the_same_as_fit(self):
        rows = synthetic()
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "head.npz")
            alpha = head.export(rows, path)
            loaded = head.load_head(path)
        w, b = head.fit(rows, alpha)
        x = rows[0][2][0]
        self.assertAlmostEqual(head.predict(loaded, x), float(x @ w + b))
        self.assertIsNone(head.predict(loaded, None))

    def test_album_rows_skip_albums_without_two_vectors(self):
        albums = {"a": [["u", "a/1", 0.2], ["u", "a/2", 0.8], ["u", "a/3", 0.5]], "b": [["u", "b/1", 0.5]]}
        vectors = {"cufed:a/1": np.ones(4), "cufed:a/2": np.zeros(4), "cufed:b/1": np.ones(4)}
        ((album, keys, x, y, importance),) = head.album_rows(albums, vectors)
        self.assertEqual((album, keys, x.tolist(), y.tolist(), importance),
                         ("a", ["cufed:a/1", "cufed:a/2"], [[1] * 4, [0] * 4], [0.0, 1.0], [0.2, 0.8]))


if __name__ == "__main__":
    unittest.main()
