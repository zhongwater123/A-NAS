"""Recall rules of the album-memories experiment (NumPy only, no datasets)."""

import unittest
from datetime import date, datetime, timedelta

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_recall as recall
from eval.memories_types import Photo, wilson_lower


def photo(key, when):
    return Photo(key=key, library="lib", taken_at=when)


class WilsonTest(unittest.TestCase):
    def test_matches_the_known_bound(self):
        # 54 of 60 right: the one-sided 95% Wilson lower bound is about 0.818,
        # the figure the plan's "100 samples a threshold" rests on.
        self.assertAlmostEqual(wilson_lower(54, 60), 0.818, places=3)
        self.assertEqual(wilson_lower(0, 0), 0.0)


class EventsTest(unittest.TestCase):
    def setUp(self):
        start = datetime(2024, 5, 1, 9, 0)
        # Morning walk, lunch 4 hours later (same event), dinner next day.
        self.photos = [photo("a", start), photo("b", start + timedelta(minutes=5)),
                       photo("c", start + timedelta(hours=4)),
                       photo("d", start + timedelta(days=1, hours=10)),
                       photo("e", start + timedelta(days=1, hours=10, minutes=1)),
                       Photo(key="n", library="lib", taken_at=None)]

    def test_fixed_gap_cuts_overnight_but_not_within_the_day(self):
        found = recall.events(self.photos)
        self.assertEqual([[p.key for p in e] for e in found], [["a", "b", "c"], ["d", "e"]])
        self.assertEqual(recall.event_key(found[1]), "event:2024-05-02T19:00")

    def test_photos_without_capture_time_are_left_out(self):
        keys = {p.key for e in recall.events(self.photos) for p in e}
        self.assertNotIn("n", keys)

    def test_phototoc_cuts_a_gap_far_above_its_neighbours(self):
        times = [datetime(2024, 1, 1) + timedelta(seconds=10 * i) for i in range(20)]
        times += [times[-1] + timedelta(days=2) + timedelta(seconds=10 * i) for i in range(20)]
        self.assertEqual(recall.phototoc_cuts(times), [20])

    def test_boundary_scores_with_tolerance(self):
        self.assertEqual(recall.boundary_scores([5, 9], [4, 20], tolerance=0)["right"], 0)
        scores = recall.boundary_scores([5, 9], [4, 20], tolerance=1)
        self.assertEqual((scores["right"], scores["precision"], scores["recall"]), (1, 0.5, 0.5))


class OnThisDayTest(unittest.TestCase):
    def test_late_night_counts_as_the_day_before_and_leap_day_folds(self):
        photos = [photo("eve", datetime(2023, 11, 12, 23, 30)), photo("night", datetime(2023, 11, 13, 2, 0)),
                  photo("next", datetime(2023, 11, 13, 9, 0)), photo("leap", datetime(2020, 2, 29, 12, 0)),
                  photo("now", datetime(2026, 11, 12, 10, 0))]
        years = recall.on_this_day(photos, date(2026, 11, 12))
        self.assertEqual({y: [p.key for p in ps] for y, ps in years.items()}, {2023: ["eve", "night"]})
        self.assertEqual(list(recall.on_this_day(photos, date(2025, 2, 28))), [2020])
        self.assertEqual(recall.on_this_day_key(date(2026, 11, 12), 2023), "on_this_day:11-12:2023")


class DedupeTest(unittest.TestCase):
    def test_keeps_the_higher_priority_story_of_an_overlapping_pair(self):
        stories = [{"kind": "event", "key": "event:x", "picks": ["a", "b", "c", "d"]},
                   {"kind": "on_this_day", "key": "otd", "picks": ["a", "b", "c"]},
                   {"kind": "theme", "key": "theme:snow", "picks": ["x", "y"]}]
        kept, dropped = recall.dedupe(stories)
        self.assertEqual([s["key"] for s in kept], ["otd", "theme:snow"])
        self.assertEqual([s["key"] for s in dropped], ["event:x"])

    def test_overlap_with_a_story_shown_within_a_year_counts_as_shown(self):
        shown = [(date(2025, 1, 10), ["a", "b", "c", "d"])]
        self.assertTrue(recall.shown_recently(["a", "b", "c"], shown, date(2025, 3, 3)))
        self.assertFalse(recall.shown_recently(["a", "x", "y", "z"], shown, date(2025, 3, 3)))  # 1/7 shared
        self.assertFalse(recall.shown_recently(["a", "b", "c"], shown, date(2026, 1, 10)))  # a year later


class PersonAndThemeTest(unittest.TestCase):
    def test_person_stories_need_a_named_person_and_skip_hidden_ones(self):
        from eval.memories_types import Face
        photos = []
        for year in (2021, 2022, 2023, 2026):
            for i in range(8):
                faces = [Face((0, 0, 100, 100), "mia", named=True)]
                if i < 6:
                    faces.append(Face((200, 0, 100, 100), "leo", named=True))
                photos.append(photo(f"{year}-{i}", datetime(year, 10, 1 + i, 12)))
                photos[-1].faces = faces
        photos.append(photo("hidden", datetime(2025, 1, 1)))
        photos[-1].faces = [Face((0, 0, 100, 100), "mia", named=True), Face((0, 0, 90, 90), "x", hidden=True)]
        keys = {s["key"] for s in recall.person_stories(photos, date(2026, 11, 12))}
        self.assertIn("person_recent:mia:2026-Q4", keys)
        self.assertIn("person_years:mia", keys)
        self.assertIn("person_together:leo+mia:2021", keys)
        self.assertNotIn("person_together:leo+mia:2026", keys)  # this year is not a memory yet
        self.assertNotIn("hidden", {p.key for s in recall.person_stories(photos, date(2026, 11, 12)) for p in s["photos"]})

    def test_theme_needs_ten_photos_in_a_past_year(self):
        photos = [photo(f"s{i}", datetime(2024, 1, 1 + i)) for i in range(10)]
        for p in photos:
            p.labels = frozenset({"snow"})
        self.assertEqual([s["key"] for s in recall.theme_stories(photos, date(2026, 1, 1))], ["theme:snow:2024"])
        self.assertEqual(recall.theme_stories(photos[:9], date(2026, 1, 1)), [])


class OnThisDayIndexTest(unittest.TestCase):
    def test_the_index_gives_every_day_what_the_scan_gives(self):
        import random

        rng = random.Random(7)  # noqa: S311  made-up capture times, not a secret
        start = datetime(2019, 1, 1)
        photos = [Photo(f"u/{i}", "u", start + timedelta(minutes=rng.randrange(6 * 366 * 24 * 60)))
                  for i in range(3000)]
        photos += [Photo("u/leap", "u", datetime(2020, 2, 29, 12)), Photo("u/night", "u", datetime(2021, 3, 1, 3)),
                   Photo("u/none", "u", None)]
        index = recall.on_this_day_index(photos)
        for offset in range(366):
            today = date(2025, 1, 1) + timedelta(days=offset)
            slow = recall.on_this_day(photos, today)
            years = {}
            for photo in recall.timed(photos):
                day = recall.story_day(photo.taken_at)
                if day.year < today.year and recall.month_day(day) == recall.month_day(today):
                    years.setdefault(day.year, []).append(photo)
            self.assertEqual(recall.on_this_day(photos, today, index), years)
            self.assertEqual(slow, years)
            self.assertEqual(list(years), sorted(years))
        # 29 February is read on the 28th; 03:00 on 1 March belongs to the day before.
        self.assertIn("u/leap", [p.key for p in recall.on_this_day(photos, date(2025, 2, 28), index)[2020]])
        self.assertIn("u/night", [p.key for p in recall.on_this_day(photos, date(2025, 2, 28), index)[2021]])
        # Only years before today's.
        self.assertNotIn(2025, recall.on_this_day(photos, date(2025, 6, 1), index))


if __name__ == "__main__":
    unittest.main()
