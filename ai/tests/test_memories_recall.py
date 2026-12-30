"""Recall rules of the album-memories experiment (NumPy only, no datasets)."""

import unittest
from datetime import date, datetime

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_recall as recall
from eval.memories_types import Face, Photo, wilson_lower


def photo(key, *when, faces=(), labels=()):
    return Photo(key=key, library="lib", taken_at=datetime(*when) if when else None, faces=list(faces),
                 labels=frozenset(labels))


def keys(photos):
    return [p.key for p in photos]


class RecallTest(unittest.TestCase):
    def test_wilson_matches_the_known_bound(self):
        # 54 of 60 right: the one-sided 95% Wilson lower bound is about 0.818,
        # the figure the plan's "100 samples a threshold" rests on.
        self.assertAlmostEqual(wilson_lower(54, 60), 0.818, places=3)
        self.assertEqual(wilson_lower(0, 0), 0.0)

    def test_an_event_ends_at_a_gap_of_six_hours(self):
        photos = [photo("d", 2024, 5, 1, 21, 4), photo("a", 2024, 5, 1, 9), photo("b", 2024, 5, 1, 9, 5),
                  photo("undated"), photo("c", 2024, 5, 1, 15, 4), photo("e", 2024, 5, 1, 21, 5)]
        found = recall.events(photos)
        self.assertEqual([keys(e) for e in found], [["a", "b", "c"], ["d", "e"]])
        self.assertEqual(recall.event_key(found[1]), "event:2024-05-01T21:04")

    def test_on_this_day_takes_past_years_from_four_in_the_morning_and_folds_leap_day(self):
        index = recall.on_this_day_index([
            photo("eve", 2023, 11, 12, 23, 30), photo("night", 2023, 11, 13, 3, 59), photo("next", 2023, 11, 13, 4),
            photo("now", 2026, 11, 12, 10), photo("earlier", 2019, 11, 12, 10), photo("undated"),
            photo("leap", 2020, 2, 29, 12), photo("before march", 2021, 3, 1, 3)])
        for today, expected in ((date(2026, 11, 12), [(2019, ["earlier"]), (2023, ["eve", "night"])]),
                                (date(2025, 2, 28), [(2020, ["leap"]), (2021, ["before march"])]),
                                (date(2025, 6, 1), [])):
            self.assertEqual([(year, keys(photos)) for year, photos in recall.on_this_day(index, today).items()],
                             expected)
        self.assertEqual(recall.on_this_day_key(date(2026, 11, 2), 2023), "on_this_day:11-02:2023")

    def test_of_two_overlapping_stories_the_higher_priority_is_kept(self):
        stories = [{"kind": "event", "key": "event:x", "picks": ["a", "b", "c", "d", "e", "f"]},
                   {"kind": "on_this_day", "key": "otd", "picks": ["a", "b", "c"]},  # half of them: too many
                   {"kind": "theme", "key": "theme:snow", "picks": ["a", "x", "y"]}]
        kept, dropped = recall.dedupe(stories)
        self.assertEqual([s["key"] for s in kept], ["otd", "theme:snow"])
        self.assertEqual([s["key"] for s in dropped], ["event:x"])

    def test_overlap_with_a_story_shown_within_a_year_counts_as_shown(self):
        shown = [(date(2025, 1, 10), ["a", "b", "c", "d"])]
        self.assertTrue(recall.shown_recently(["a", "b", "c"], shown, date(2026, 1, 9)))
        self.assertFalse(recall.shown_recently(["a", "x", "y", "z"], shown, date(2025, 3, 3)))  # 1/7 shared
        self.assertFalse(recall.shown_recently(["a", "b", "c"], shown, date(2026, 1, 10)))  # a year later

    def test_person_stories_need_a_named_person_and_skip_hidden_ones(self):
        mia, leo = (Face((0, 0, 100, 100), name, named=True) for name in ("mia", "leo"))
        photos = [photo(f"{year}-{i}", year, 10, 1 + i, faces=[mia, leo] if i < 6 else [mia])
                  for year in (2021, 2022, 2023, 2026) for i in range(8)]
        photos.append(photo("hidden", 2025, 1, 1, faces=[mia, leo, Face((0, 0, 90, 90), "x", hidden=True)]))
        photos += [photo(f"unnamed{i}", 2021, 1, 1 + i, faces=[Face((0, 0, 9, 9), "y")]) for i in range(25)]
        found = {s["key"]: keys(s["photos"]) for s in recall.person_stories(photos, date(2026, 11, 12))}
        past = [f"{year}-{i}" for year in (2021, 2022, 2023) for i in range(8)]
        self.assertEqual(found, {
            "person_recent:mia:2026-Q4": [f"2026-{i}" for i in range(8)], "person_years:mia": past,
            "person_years:leo": [key for key in past if int(key[-1]) < 6],  # six this year: too few for a recent one
            **{f"person_together:leo+mia:{year}": [f"{year}-{i}" for i in range(6)] for year in (2021, 2022, 2023)}})

    def test_theme_needs_ten_photos_in_a_past_year(self):
        photos = [photo(f"s{i}", 2024, 1, 1 + i, labels=["snow"]) for i in range(10)]
        ((story),) = recall.theme_stories([*photos, photo("other", 2024, 1, 5)], date(2026, 1, 1))
        self.assertEqual((story["key"], keys(story["photos"])), ("theme:snow:2024", keys(photos)))
        self.assertEqual(recall.theme_stories(photos[:9], date(2026, 1, 1)), [])
        self.assertEqual(recall.theme_stories(photos, date(2024, 12, 1)), [])


if __name__ == "__main__":
    unittest.main()
