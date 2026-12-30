"""Scoring and picking of the album-memories experiment (NumPy only, no datasets)."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_select as select
from eval.memories_types import Face, Photo


def unit(*vector):
    return np.array(vector, dtype=np.float64) / np.linalg.norm(vector)


class ScoreTest(unittest.TestCase):
    def test_percentiles_share_ties_and_missing_stays_missing(self):
        self.assertEqual(select.percentiles([3, None, 1, 3]), [0.75, None, 0.0, 0.75])
        self.assertEqual(select.percentiles([None, 7]), [None, 0.5])

    def test_people_count_by_identity_size_and_place(self):
        close = (400, 300, 250, 250)
        for name, size, face, protagonist, expected in (
                ("named, close up", (1000, 1000), Face(close, "p1", named=True), None, 0.6110),
                ("the protagonist", (1000, 1000), Face(close, "p1", named=True), "p1", 0.6110),
                ("not the protagonist", (1000, 1000), Face(close, "p1", named=True), "p2", 0.0),
                ("placed, not named", (1000, 1000), Face(close, "p1"), None, 0.2467),
                ("a named cat fills more", (1000, 1000), Face(close, "p1", named=True, kind="cat"), None, 0.3252),
                ("a stranger far away", (1000, 1000), Face((900, 900, 70, 70)), None, 0.0055),
                ("hidden", (1000, 1000), Face(close, "p1", named=True, hidden=True), None, 0.0),
                # The floor is 4% of the long side: 64 px on 1600 px, 20 px on 500 px.
                ("at the floor", (500, 375), Face((200, 100, 20, 30), "p1", named=True), None, 0.0540),
                ("below the floor", (500, 375), Face((200, 100, 19, 30), "p1", named=True), None, 0.0)):
            with self.subTest(name):
                self.assertAlmostEqual(select.people_score(Photo("a", "lib", None, *size, faces=[face]), protagonist),
                                       expected, places=4)
        self.assertEqual(select.min_face_px(Photo("b", "lib", None)), select.MIN_FACE_PX)  # size unknown

    def test_scores_are_weighted_percentiles_with_missing_signals_neutral(self):
        photos = [Photo(key, "lib", None, signals={"sharpness_tiles": sharp, "clipped_high": high, "clipped_low": low})
                  for key, sharp, high, low in (("a", 10.0, 0.0, 0.0), ("b", None, 0.5, 0.4), ("c", 1.0, 0.3, None))]
        # The lower exposure is the better one; c's has a missing part, so it is neutral as b's sharpness is.
        self.assertEqual(select.photo_scores(photos, {"sharpness": 1.0, "exposure": 1.0}), [2.0, 0.5, 0.5])
        # A photo shown recently is marked down.
        self.assertEqual(select.photo_scores(photos, {"sharpness": 1.0, "exposure": 1.0}, shown={"a"}),
                         [2.0 - select.SHOWN_PENALTY, 0.5, 0.5])

    def test_the_odd_one_out_is_the_rarest(self):
        values = select.rarity(np.stack([unit(1, 0, 0), unit(1, 0.05, 0), unit(1, 0, 0.05), unit(0, 1, 0)]), k=2)
        self.assertEqual([round(v, 4) for v in values], [0.0012, 0.0019, 0.0019, 0.975])
        self.assertEqual(select.rarity(np.eye(1)), [None])


class PickTest(unittest.TestCase):
    def test_picks_cover_both_ends_of_the_story_and_avoid_duplicates(self):
        start = datetime(2024, 5, 1, 9)
        # Ten near-identical photos in the morning, five varied ones in the evening, scores close: diversity should
        # win. (True bursts are stacked by S2 before picking, so they never reach this step.)
        photos = [Photo(f"m{i}", "lib", start + timedelta(minutes=i), vector=unit(1, 0.01 * i, 0)) for i in range(10)]
        photos += [Photo(f"e{i}", "lib", start + timedelta(hours=10, minutes=i), vector=unit(0, 1, i))
                   for i in range(5)]
        self.assertEqual(select.pick(photos, [0.6] * 10 + [0.5] * 5, count=6), [0, 2, 4, 9, 10, 14])

    def test_pick_count_is_twice_the_square_root_within_6_and_20(self):
        self.assertEqual([select.pick_count(n) for n in (4, 49, 1000)], [6, 14, 20])

    def test_the_cover_skips_closed_eyes_and_panoramas(self):
        photos = [Photo("blink", "lib", None, 1000, 800, faces=[Face((0, 0, 100, 100), blink=0.9)]),
                  Photo("pano", "lib", None, 4000, 1000), Photo("good", "lib", None, 1000, 800)]
        self.assertEqual(select.cover(photos, [0.9, 0.8, 0.5], [0, 1, 2]), 2)
        self.assertEqual(select.cover(photos, [0.7, 0.8, 0.5], [0, 1]), 1)  # nothing qualifies: best score

    def test_baseline_and_album_photos_keep_the_order_of_the_album(self):
        self.assertEqual(select.baseline_even(list(range(10)), 3), [0, 4, 9])
        photos, importance = select.album_photos([["u1", "alb/1", 0.25], ["u2", "alb/2", 1.5]])
        self.assertEqual([p.key for p in photos], ["cufed:alb/1", "cufed:alb/2"])
        self.assertLess(photos[0].taken_at, photos[1].taken_at)
        self.assertEqual(importance, [0.25, 1.5])


if __name__ == "__main__":
    unittest.main()
