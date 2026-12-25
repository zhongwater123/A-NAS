"""Scoring and picking of the album-memories experiment (NumPy only, no datasets)."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import importance_head, memories_select as select
from eval.memories_types import Face, Photo


def unit(vector):
    v = np.asarray(vector, dtype=np.float64)
    return v / np.linalg.norm(v)


class PercentileTest(unittest.TestCase):
    def test_ties_share_a_rank_and_missing_stays_missing(self):
        self.assertEqual(select.percentiles([3, None, 1, 3]), [0.75, None, 0.0, 0.75])
        self.assertEqual(select.percentiles([None, 7]), [None, 0.5])


class PeopleTest(unittest.TestCase):
    def test_named_close_up_beats_a_stranger_far_away(self):
        close = Photo("a", "lib", None, 1000, 1000, faces=[Face((400, 300, 250, 250), "p1", named=True)])
        far = Photo("b", "lib", None, 1000, 1000, faces=[Face((900, 900, 70, 70))])
        # The floor on a 1000 px image is 40 px (4% of the long side).
        tiny = Photo("c", "lib", None, 1000, 1000, faces=[Face((0, 0, 30, 30), "p1", named=True)])
        self.assertGreater(select.people_score(close), select.people_score(far))
        self.assertEqual(select.people_score(tiny), 0.0)
        self.assertEqual(select.people_score(close, protagonist="p2"), 0.0)

    def test_face_size_floor_scales_with_the_analysed_size(self):
        # 30 px on a 500 px image is above 64 px on 1600 px (4% of the long side).
        small_image = Photo("a", "lib", None, 500, 375, faces=[Face((200, 100, 30, 30), "p1", named=True)])
        self.assertGreater(select.people_score(small_image), 0.0)
        self.assertAlmostEqual(select.min_face_px(small_image), 20.0)
        self.assertEqual(select.min_face_px(Photo("b", "lib", None)), select.MIN_FACE_PX)

    def test_hidden_faces_do_not_count(self):
        hidden = Photo("a", "lib", None, 1000, 1000, faces=[Face((400, 300, 250, 250), "p1", True, hidden=True)])
        self.assertEqual(select.people_score(hidden), 0.0)


class ScoreTest(unittest.TestCase):
    def test_missing_signal_is_neutral_and_lower_exposure_is_better(self):
        photos = [Photo("a", "lib", None, signals={"sharpness_tiles": 10.0, "clipped_high": 0.0, "clipped_low": 0.0}),
                  Photo("b", "lib", None, signals={"sharpness_tiles": None, "clipped_high": 0.5, "clipped_low": 0.4}),
                  Photo("c", "lib", None, signals={"sharpness_tiles": 1.0, "clipped_high": 0.3, "clipped_low": None})]
        weights = {"sharpness": 1.0, "exposure": 1.0}
        scores = select.photo_scores(photos, weights)
        self.assertAlmostEqual(scores[0], 2.0)
        self.assertAlmostEqual(scores[1], 0.5 + 0.0)
        self.assertAlmostEqual(scores[2], 0.0 + 0.5)  # exposure has a missing part: neutral

    def test_recently_shown_photo_is_marked_down(self):
        photos = [Photo("a", "lib", None, signals={"sharpness_tiles": 1.0}),
                  Photo("b", "lib", None, signals={"sharpness_tiles": 1.0})]
        scores = select.photo_scores(photos, {"sharpness": 1.0}, shown={"b"})
        self.assertAlmostEqual(scores[0] - scores[1], select.SHOWN_PENALTY)


class PickTest(unittest.TestCase):
    def setUp(self):
        start = datetime(2024, 5, 1, 9)
        # Ten near-identical photos in the morning, five varied ones in the evening.
        self.photos = [Photo(f"m{i}", "lib", start + timedelta(minutes=i), vector=unit([1, 0.01 * i, 0]))
                       for i in range(10)]
        self.photos += [Photo(f"e{i}", "lib", start + timedelta(hours=10, minutes=i), vector=unit([0, 1, i]))
                        for i in range(5)]
        # Close scores: diversity should win. (With a wide score gap MMR at lambda
        # 0.7 still takes near-duplicates; true bursts are stacked by S2 before
        # picking, so they never reach this step.)
        self.scores = [0.6] * 10 + [0.5] * 5

    def test_picks_cover_both_ends_of_the_story_and_avoid_duplicates(self):
        chosen = select.pick(self.photos, self.scores, count=6)
        keys = [self.photos[i].key for i in chosen]
        self.assertEqual(chosen, sorted(chosen))
        self.assertTrue(any(k.startswith("e") for k in keys))
        self.assertLessEqual(sum(k.startswith("m") for k in keys), 4)

    def test_pick_count(self):
        self.assertEqual(select.pick_count(4), 6)
        self.assertEqual(select.pick_count(49), 14)
        self.assertEqual(select.pick_count(1000), 20)


class RarityTest(unittest.TestCase):
    def test_the_odd_one_out_is_the_rarest(self):
        vectors = np.stack([unit([1, 0, 0]), unit([1, 0.05, 0]), unit([1, 0, 0.05]), unit([0, 1, 0])])
        values = select.rarity(vectors, k=2)
        self.assertEqual(int(np.argmax(values)), 3)
        self.assertEqual(select.rarity(vectors[:1]), [None])


class CoverTest(unittest.TestCase):
    def test_skips_closed_eyes_and_panoramas(self):
        photos = [Photo("blink", "lib", None, 1000, 800, faces=[Face((0, 0, 100, 100), blink=0.9)]),
                  Photo("pano", "lib", None, 4000, 1000),
                  Photo("good", "lib", None, 1000, 800)]
        self.assertEqual(select.cover(photos, [0.9, 0.8, 0.5], [0, 1, 2]), 2)
        self.assertEqual(select.cover(photos[:2], [0.9, 0.8], [0, 1]), 0)  # nothing qualifies: best score


class NdcgTest(unittest.TestCase):
    def test_perfect_and_baselines(self):
        importance = [0.0, 2.0, 1.0, 3.0]
        self.assertAlmostEqual(importance_head.ndcg([3, 1], importance), 1.0)
        self.assertLess(importance_head.ndcg([0, 2], importance), 1.0)
        self.assertEqual(select.baseline_even(list(range(10)), 3), [0, 4, 9])

    def test_album_rows_keep_chronological_order(self):
        rows = [["u1", "alb/1", 0.25], ["u2", "alb/2", 1.5]]
        photos, importance = select.album_photos(rows)
        self.assertEqual([p.key for p in photos], ["cufed:alb/1", "cufed:alb/2"])
        self.assertLess(photos[0].taken_at, photos[1].taken_at)
        self.assertEqual(importance, [0.25, 1.5])


if __name__ == "__main__":
    unittest.main()
