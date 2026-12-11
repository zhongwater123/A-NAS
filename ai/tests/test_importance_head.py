"""The importance head's training and evaluation (NumPy only, synthetic albums)."""

import os
import tempfile
import unittest

try:
    import numpy as np
except ImportError:  # make ai-test runs without NumPy; the evaluation needs it
    np = None


def synthetic(albums=40, size=12, seed=0):
    """Albums whose importance is the first vector coordinate plus noise."""
    from eval import importance_head as head

    rng = np.random.default_rng(seed)
    rows = []
    for a in range(albums):
        x = rng.normal(size=(size, 8))
        importance = (x[:, 0] + 0.1 * rng.normal(size=size)).tolist()
        keys = [f"cufed:album{a}/{i}" for i in range(size)]
        rows.append((f"album{a}", keys, x, np.asarray(head.percentiles(importance)), importance))
    return rows


@unittest.skipIf(np is None, "the evaluation needs NumPy")
class ImportanceHeadTest(unittest.TestCase):
    def test_percentiles_share_ties(self):
        from eval import importance_head as head

        self.assertEqual(head.percentiles([3.0, 1.0, 2.0]), [1.0, 0.0, 0.5])
        self.assertEqual(head.percentiles([1.0, 1.0, 2.0]), [0.25, 0.25, 1.0])
        self.assertEqual(head.percentiles([7.0]), [0.5])

    def test_spearman_shares_tied_ranks(self):
        from eval import importance_head as head

        self.assertAlmostEqual(head.spearman([1, 2, 3], [0, 0, 1]), 0.866, places=3)
        self.assertEqual(head.spearman([1, 2, 3], [5, 5, 5]), 0.0)  # constant ratings carry no order

    def test_spearman_of_two_photos(self):
        from eval import importance_head as head

        # album_rows keeps albums with two embedded photos; their order still counts.
        self.assertAlmostEqual(head.spearman([1, 2], [1, 2]), 1.0)
        self.assertAlmostEqual(head.spearman([1, 2], [2, 1]), -1.0)
        self.assertEqual(head.spearman([1, 2], [3, 3]), 0.0)
        self.assertEqual(head.spearman([7], [7]), 0.0)

    def test_recovers_a_planted_signal_out_of_fold(self):
        from eval import importance_head as head

        rows = synthetic()
        predictions, chosen = head.out_of_fold(rows)
        self.assertEqual(len(chosen), head.FOLDS)
        self.assertEqual(len(predictions), sum(len(r[1]) for r in rows))
        albums = head.evaluate(rows, predictions)
        result = head.summary(albums, chosen)
        self.assertGreater(result["spearman"], 0.8)
        self.assertGreater(result["ndcg_head"], result["ndcg_random"])
        self.assertGreater(result["interval_95"][0], 0)

    def test_no_album_is_predicted_by_a_head_trained_on_it(self):
        from eval import importance_head as head

        rows = synthetic()
        seen = []
        original = head.fit

        def spy(train, alpha):
            seen.append({r[0] for r in train})
            return original(train, alpha)

        head.fit = spy
        try:
            head.out_of_fold(rows)
        finally:
            head.fit = original
        # Each fold fits once per strength to choose it, then once to predict; the
        # predicting fit never holds that fold's albums.
        finals = seen[len(head.ALPHAS)::len(head.ALPHAS) + 1]
        self.assertEqual(len(finals), head.FOLDS)
        for fold, train in enumerate(finals):
            self.assertFalse({r[0] for r in rows if head.fold_of(r[0]) == fold} & train)

    def test_shuffled_ratings_give_no_signal(self):
        from eval import importance_head as head

        rng = np.random.default_rng(1)
        rows = [(a, k, x, rng.permutation(y), i) for a, k, x, y, i in synthetic(seed=2)]
        predictions, _chosen = head.out_of_fold(rows)
        rho = np.mean([head.spearman([predictions[k] for k in keys], y) for _a, keys, _x, y, _i in rows])
        self.assertLess(abs(rho), 0.15)

    def test_ndcg_is_one_for_the_ideal_order(self):
        from eval import importance_head as head

        importance = [0.1, 0.9, 0.5]
        self.assertAlmostEqual(head.ndcg([1, 2], importance), 1.0)
        self.assertLess(head.ndcg([0, 2], importance), 1.0)

    def test_exported_head_predicts_the_same_as_fit(self):
        from eval import importance_head as head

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
        from eval import importance_head as head

        albums = {"a": [["u", "a/1", 0.2], ["u", "a/2", 0.8]], "b": [["u", "b/1", 0.5]]}
        vectors = {"cufed:a/1": np.ones(4), "cufed:a/2": np.zeros(4), "cufed:b/1": np.ones(4)}
        rows = head.album_rows(albums, vectors)
        self.assertEqual([r[0] for r in rows], ["a"])
        self.assertEqual(rows[0][3].tolist(), [0.0, 1.0])


if __name__ == "__main__":
    unittest.main()
