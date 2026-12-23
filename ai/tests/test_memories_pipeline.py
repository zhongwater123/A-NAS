"""Stage 4's day-by-day pipeline on a tiny synthetic library (NumPy only, no datasets)."""

import unittest
from datetime import date, datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_pipeline as pipeline
from eval.memories_types import Photo


def library():
    """Two events a year apart (10 photos each, one a burst of 3), plus photos on
    3 March 2023 for "on this day"."""
    rng = np.random.default_rng(1)
    photos = []
    for start in (datetime(2023, 3, 3, 10), datetime(2024, 6, 1, 10)):
        for i in range(10):
            v = rng.normal(size=8)
            photos.append(Photo(f"camroll:u/{start:%Y%m%d}-{i}", "u", start + timedelta(minutes=10 * i),
                                vector=v / np.linalg.norm(v),
                                signals={"sharpness_tiles": float(i), "clipped_high": 0.0, "clipped_low": 0.0,
                                         "aesthetic": float(i % 3)}))
    return photos


class StackTest(unittest.TestCase):
    def test_a_stack_keeps_only_its_best_photo(self):
        photos = library()
        scores = list(range(len(photos)))
        stack = [photos[0].key, photos[1].key, photos[2].key]
        keep = pipeline.keep_best_of_stacks(photos, scores, [stack])
        self.assertNotIn(0, keep)
        self.assertNotIn(1, keep)
        self.assertIn(2, keep)
        self.assertEqual(len(keep), len(photos) - 2)


class TimingTest(unittest.TestCase):
    def test_anniversary_peaks_and_never_falls_below_the_floor(self):
        anchor = date(2023, 3, 3)
        self.assertAlmostEqual(pipeline.timing("event", anchor, date(2025, 3, 3)), 1.0)
        self.assertLess(pipeline.timing("event", anchor, date(2025, 3, 10)), 1.0)
        self.assertEqual(pipeline.timing("event", anchor, date(2025, 9, 3)), pipeline.TIMING_FLOOR)
        self.assertEqual(pipeline.timing("trip", date(2024, 2, 29), date(2025, 2, 28)), 1.0)


class RunTest(unittest.TestCase):
    def test_a_year_of_days_respects_limits_and_cooldowns(self):
        photos = library()
        summary, log = pipeline.run_user(photos, {"sharpness": 0.5, "aesthetic": 0.5}, [], date(2025, 1, 1), 365,
                                         cross_day=False)
        self.assertEqual(summary["events"], 2)
        by_day = {}
        for entry in log:
            by_day.setdefault(entry["day"], []).append(entry)
        for entries in by_day.values():
            self.assertLessEqual(len(entries), pipeline.DAILY_LIMIT)
            self.assertEqual(len({e["kind"] for e in entries}), len(entries))
        # Each story is shown at most once in the year (365-day story cooldown).
        keys = [e["key"] for e in log]
        self.assertEqual(len(keys), len(set(keys)))
        # On 3 March both the 2023 event and "on this day" overlap fully: R6 keeps
        # "on this day" (higher priority) and drops the event that day.
        # The dropped event shares the cooldown, so it is not shown later that year.
        march = [e["kind"] for e in by_day.get("2025-03-03", [])]
        self.assertEqual(march, ["on_this_day"])
        self.assertFalse(any(e["key"].startswith("event:2023-03-03") and e["day"] > "2025-03-03" for e in log))

    def test_cross_day_overlap_counts_as_shown(self):
        # Without cross-day R6, the 2023 event is shown on a quiet day before
        # 3 March and "on this day" shows the same photos again on 3 March.
        _summary, plain = pipeline.run_user(library(), {"sharpness": 1.0}, [], date(2025, 1, 1), 365, cross_day=False)
        _summary, cross = pipeline.run_user(library(), {"sharpness": 1.0}, [], date(2025, 1, 1), 365)
        march = ("event:2023", "on_this_day:03-03")
        self.assertEqual([e["kind"] for e in plain if e["key"].startswith(march)], ["event", "on_this_day"])
        self.assertEqual([e["kind"] for e in cross if e["key"].startswith(march)], ["event"])

    def test_window_waits_for_the_anniversary(self):
        _summary, log = pipeline.run_user(library(), {"sharpness": 1.0}, [], date(2025, 1, 1), 365, floor=0.0,
                                          window=3)
        # Nothing before the anniversary; on the day "on this day" holds the same
        # photos and wins under R6, so a single-day event is never shown at all.
        self.assertFalse([e for e in log if e["kind"] == "event"])
        self.assertEqual([e["kind"] for e in log if e["day"] == "2025-06-01"], ["on_this_day"])

    def test_a_trip_in_its_cooldown_does_not_push_out_an_event(self):
        rng = np.random.default_rng(4)
        photos = []
        for start, count, sharp in ((datetime(2023, 1, 10, 10), 8, 5), (datetime(2023, 1, 30, 10), 11, 0)):
            for i in range(count):
                v = rng.normal(size=8)
                photos.append(Photo(f"u/{start:%m%d}-{i}", "u", start + timedelta(minutes=10 * i),
                                    vector=v / np.linalg.norm(v), signals={"sharpness_tiles": float(sharp + i)}))
        # The first trip is the sharper one, so it is shown first. The second starts after the event's
        # first three photos, so the event is a story of its own.
        trips = [{"key": f"trip:{members[0].taken_at:%Y-%m-%d}", "start": members[0].taken_at,
                  "end": members[-1].taken_at, "photos": [p.key for p in members]}
                 for members in (photos[:8], photos[11:])]
        _summary, log = pipeline.run_user(photos, {"sharpness": 1.0}, [], date(2025, 1, 1), 28, trips=trips)
        kinds = [(entry["kind"], entry["day"]) for entry in log if entry["kind"] != "on_this_day"]
        # One trip, then no other for 60 days; the event it overlaps does not wait with it.
        self.assertEqual([kind for kind, _day in kinds], ["trip", "event"])
        self.assertLessEqual(kinds[1][1], "2025-01-08")

    def test_a_trip_that_waits_shares_the_cooldown_of_the_event_it_overlaps(self):
        # Without cross_day nothing else remembers the event: the trip came back with its photos
        # once its kind's 60 days were over.
        rng = np.random.default_rng(4)
        photos = []
        for start, count, sharp in ((datetime(2023, 1, 10, 10), 8, 5), (datetime(2023, 1, 30, 10), 11, 0)):
            for i in range(count):
                v = rng.normal(size=8)
                photos.append(Photo(f"u/{start:%m%d}-{i}", "u", start + timedelta(minutes=10 * i),
                                    vector=v / np.linalg.norm(v), signals={"sharpness_tiles": float(sharp + i)}))
        trips = [{"key": f"trip:{members[0].taken_at:%Y-%m-%d}", "start": members[0].taken_at,
                  "end": members[-1].taken_at, "photos": [p.key for p in members]}
                 for members in (photos[:8], photos[11:])]
        for cross_day in (True, False):
            with self.subTest(cross_day=cross_day):
                _summary, log = pipeline.run_user(photos, {"sharpness": 1.0}, [], date(2025, 1, 1), 120, trips=trips,
                                                  cross_day=cross_day)
                self.assertEqual([entry["key"].split(":")[0] for entry in log if entry["kind"] != "on_this_day"],
                                 ["trip", "event"])

    def test_an_event_inside_a_trip_is_not_a_story_of_its_own(self):
        photos = library()
        june = [p.key for p in photos if "20240601" in p.key]
        trip = {"key": "trip:2024-05-31", "start": "2024-05-31 08:00:00", "end": "2024-06-03 20:00:00",
                "photos": june}
        summary, log = pipeline.run_user(photos, {"sharpness": 1.0}, [], date(2025, 1, 1), 365, trips=[trip])
        self.assertEqual((summary["events"], summary["trips"]), (1, 1))
        self.assertFalse(any(e["key"].startswith("event:2024-06-01") for e in log))
        self.assertTrue(any(e["kind"] == "trip" for e in log))

    def test_events_wait_a_year(self):
        photos = library()
        _summary, log = pipeline.run_user(photos, {"sharpness": 1.0}, [], date(2025, 1, 1), 365)
        june = [e for e in log if e["key"].startswith("event:2024-06-01")]
        self.assertTrue(all(e["day"] >= "2025-06-01" for e in june))

    def test_standing_lists_every_trip_on_its_anniversary(self):
        photos = library()
        march = [p.key for p in photos if "20230303" in p.key]
        june = [p.key for p in photos if "20240601" in p.key]
        trips = [{"key": "trip:2024-06-01", "start": "2024-06-01 10:00:00", "end": "2024-06-01 11:30:00", "photos": june},
                 {"key": "trip:2023-03-03", "start": "2023-03-03 10:00:00", "end": "2023-03-03 11:30:00",
                  "photos": march}]
        entries = pipeline.standing_entries(photos, {"sharpness": 1.0}, [], trips, date(2025, 1, 1))
        self.assertEqual([(e["kind"], e["key"], e["day"]) for e in entries],
                         [("trip", "trip:2023-03-03", "2025-03-03"), ("trip", "trip:2024-06-01", "2025-06-01")])
        self.assertTrue(all(e["picks"] and e["cover"] for e in entries))
        self.assertEqual(pipeline.anniversary(date(2024, 2, 29), 2025), date(2025, 2, 28))


class CoverTest(unittest.TestCase):
    """K5: the cover's sharpness is at least the library median (the case in review: 1, 3, 4)."""

    @staticmethod
    def photos():
        rng = np.random.default_rng(5)
        out = []
        for i, (sharp, aesthetic) in enumerate(((1.0, 0.9), (3.0, 0.5), (4.0, 0.1))):
            v = rng.normal(size=8)
            out.append(Photo(f"camroll:u/{i}", "u", datetime(2023, 3, 3, 10, i), vector=v / np.linalg.norm(v),
                             signals={"sharpness_tiles": sharp, "aesthetic": aesthetic}))
        return out

    def test_the_best_scoring_blurred_pick_is_not_the_cover(self):
        photos = self.photos()
        self.assertEqual(pipeline.sharpness_median(photos), 3.0)
        scores = [0.9, 0.5, 0.1]
        story = pipeline.build_story("event", "event:1", [0, 1, 2], photos, scores, date(2023, 3, 3),
                                     median_sharpness=pipeline.sharpness_median(photos))
        self.assertEqual(story["cover"], "camroll:u/1")
        # Without a line the best pick is the cover, as before.
        self.assertEqual(pipeline.build_story("event", "event:1", [0, 1, 2], photos, scores, date(2023, 3, 3))["cover"],
                         "camroll:u/0")

    def test_on_this_day_and_standing_stories_use_the_library_median(self):
        _summary, log = pipeline.run_user(self.photos(), {"aesthetic": 1.0}, [], date(2024, 3, 3), 1)
        self.assertEqual([(e["kind"], e["cover"]) for e in log], [("on_this_day", "camroll:u/1")])
        photos = self.photos()
        trip = {"key": "trip:1", "start": "2023-03-03T10:00:00", "end": "2023-03-03T10:02:00",
                "photos": [p.key for p in photos]}
        (entry,) = pipeline.standing_entries(photos, {"aesthetic": 1.0}, [], [trip], date(2024, 1, 1))
        self.assertEqual(entry["cover"], "camroll:u/1")

    def test_no_sharpness_means_no_line(self):
        self.assertIsNone(pipeline.sharpness_median([Photo("k", "u", None, signals={"sharpness_tiles": None})]))


if __name__ == "__main__":
    unittest.main()


class BlockedTest(unittest.TestCase):
    def test_a_blocked_photo_is_never_picked_or_a_cover(self):
        photos = library()
        blocked = {photos[3].key, photos[14].key}
        kept = pipeline.drop_blocked(photos, blocked)
        self.assertEqual(len(kept), len(photos) - 2)
        _, log = pipeline.run_user(kept, {"sharpness": 0.5, "aesthetic": 0.5}, [], date(2025, 1, 1), 365)
        self.assertTrue(log)
        for entry in log:
            self.assertFalse(blocked & set(entry["picks"]))
            self.assertNotIn(entry["cover"], blocked)

    def test_read_blocked_takes_the_key_column(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "s7.csv")
            with open(path, "w", encoding="utf-8", newline="") as file:
                file.write("key,reasons,vector,marqo,falconsai\ncamroll:u/1,Marqo ≥ 0.5,0.6,0.7,0.0\n")
            self.assertEqual(pipeline.read_blocked(path), {"camroll:u/1"})


class OwnerReviewRulesTest(unittest.TestCase):
    """The three fixes from the team library's first owner review (2026-12-07)."""

    @staticmethod
    def photo(key, when, vector, document=0.1):
        v = np.asarray(vector, dtype=np.float64)
        return Photo(key, "u", when, vector=v / np.linalg.norm(v),
                     signals={"sharpness_tiles": 1.0, "clipped_high": 0.0, "clipped_low": 0.0, "document": document})

    def test_s3_takes_out_pngs_screenshot_names_and_documents(self):
        when = datetime(2024, 5, 1, 10)
        photos = [self.photo("teamlib:P1/IMG_0001.PNG", when, [1, 0]),  # an iPhone screenshot has a time
                  self.photo("teamlib:P1/Screenshot_2024.jpg", when, [1, 0]),
                  self.photo("teamlib:P1/IMG_0002.jpg", when, [1, 0], document=pipeline.S3_DOC_LINE),
                  self.photo("teamlib:P1/IMG_0003.jpg", when, [1, 0], document=pipeline.S3_DOC_LINE - 0.01)]
        kept, reasons = pipeline.drop_s3(photos)
        self.assertEqual([p.key for p in kept], ["teamlib:P1/IMG_0003.jpg"])
        self.assertEqual(reasons, {"png": 1, "screenshot": 1, "document": 1})

    def test_s3_takes_out_a_png_whose_key_has_no_extension(self):
        # camroll's keys are photo IDs: the type comes from the signal table.
        table = {f"camroll:1_N01/{number}": {"library": "1_N01", "taken_at": "2010-01-01 10:00:00", "media_type": kind}
                 for number, kind in (("10", "image/jpeg"), ("11", "image/png"), ("12", ""))}
        kept, reasons = pipeline.drop_s3(pipeline.load_photos(table, {})["1_N01"])
        self.assertEqual([p.key for p in kept], ["camroll:1_N01/10", "camroll:1_N01/12"])
        self.assertEqual(reasons, {"png": 1})

    def test_no_two_picks_are_near_copies(self):
        when = datetime(2024, 5, 1, 10)
        base = np.eye(8)
        photos = []
        for i in range(8):  # four scenes, each shot twice almost the same way
            v = base[i // 2] + (0.05 if i % 2 else 0.0) * base[(i // 2 + 4) % 8]
            photos.append(self.photo(f"u/{i}", when + timedelta(minutes=i), v))
        scores = [1.0 - 0.01 * i for i in range(8)]
        loose = pipeline.select.pick(photos, scores, count=8)
        strict = pipeline.select.pick(photos, scores, count=8, max_cos=0.95)
        self.assertEqual(len(loose), 8)
        self.assertEqual(len(strict), 4)
        vectors = pipeline.select.vector_matrix(photos)[strict]
        similarity = vectors @ vectors.T
        self.assertLessEqual(similarity[~np.eye(len(strict), dtype=bool)].max(), 0.95)

    def test_on_this_day_keeps_the_best_scene_of_the_day(self):
        rng = np.random.default_rng(2)
        morning, evening = datetime(2023, 3, 3, 9), datetime(2023, 3, 3, 20)
        photos = [self.photo(f"u/m{i}", morning + timedelta(minutes=5 * i), rng.normal(size=8)) for i in range(6)]
        photos += [self.photo(f"u/e{i}", evening + timedelta(minutes=5 * i), rng.normal(size=8)) for i in range(3)]
        scores = [1.0] * 6 + [2.0] * 3  # the evening scores higher per photo, the morning in sum
        self.assertEqual([len(g) for g in pipeline.scenes(list(range(9)), photos, 3.0)], [6, 3])
        self.assertEqual(pipeline.one_scene(list(range(9)), photos, scores, 3.0), list(range(6)))
        # a scene too small for a story is not topped up from another one
        self.assertEqual(pipeline.one_scene([0, 1, 6, 7, 8], photos, [5.0, 5.0] + [0] * 4 + [1.0] * 3, 3.0), [0, 1])

    def test_content_cut_splits_where_the_photos_change(self):
        a, b = [1, 0, 0, 0], [0, 1, 0, 0]
        day = datetime(2023, 3, 3)
        stamps = [(9, a), (9.1, a), (9.2, a),          # same content after 1.3 h: no split
                  (10.5, a), (10.6, a), (10.7, a),     # changed content after 1.3 h: split
                  (12, b), (12.1, b), (12.2, b),       # same content after 4.8 h (>= long): split
                  (17, b), (17.1, b), (17.2, b)]
        photos = [self.photo(f"u/{i}", day + timedelta(hours=h), v) for i, (h, v) in enumerate(stamps)]
        cut = pipeline.ContentCut(np.linspace(0, 1, 11))
        self.assertEqual([len(g) for g in pipeline.scenes(list(range(12)), photos, None, cut)], [6, 3, 3])
        self.assertEqual([len(g) for g in pipeline.scenes(list(range(12)), photos, 3.0)], [9, 3])
        # without vectors a gap falls back to SCENE_GAP_HOURS
        bare = [Photo(p.key, "u", p.taken_at) for p in photos]
        self.assertEqual([len(g) for g in pipeline.scenes(list(range(12)), bare, None, cut)], [9, 3])

    def test_change_scale_samples_within_day_gaps_of_20_minutes_or_more(self):
        day = datetime(2023, 3, 3, 9)
        photos = [self.photo(f"u/{i}", day + timedelta(minutes=m), [1, i % 2 * 0.5])
                  for i, m in enumerate((0, 5, 40, 45, 120))]
        photos.append(self.photo("u/next", datetime(2023, 3, 4, 9), [0, 1]))  # another day: no gap
        self.assertEqual(len(pipeline.change_scale(photos)), 2)

    def test_a_run_with_the_rules_shows_one_scene_per_day(self):
        rng = np.random.default_rng(3)
        photos = [self.photo(f"u/{h}-{i}", datetime(2023, 3, 3, h, 5 * i), rng.normal(size=8))
                  for h in (9, 20) for i in range(5)]
        _summary, log = pipeline.run_user(photos, {"sharpness": 1.0}, [], date(2024, 3, 3), 1, max_cos=0.95,
                                          scene_gap=3.0)
        self.assertEqual(len(log), 1)
        hours = {next(p for p in photos if p.key == k).taken_at.hour for k in log[0]["picks"]}
        self.assertEqual(len(hours), 1)


class SimulationStartTest(unittest.TestCase):
    def test_a_library_without_capture_times_has_no_year_to_simulate(self):
        dated = Photo("k1", "lib", datetime(2023, 5, 3, 12))
        self.assertEqual(pipeline.simulation_start([dated, Photo("k2", "lib", None)]), date(2024, 1, 1))
        self.assertIsNone(pipeline.simulation_start([Photo("k2", "lib", None)]))
        self.assertIsNone(pipeline.simulation_start([]))


class SharedPhotoTest(unittest.TestCase):
    def test_a_story_sharing_a_photo_with_one_shown_this_week_waits(self):
        today = date(2024, 3, 10)
        shown = [(date(2024, 3, 4), ["u/1", "u/2", "u/3"])]
        self.assertTrue(pipeline.shares_photo(["u/3", "u/8", "u/9"], shown, today, 7))
        self.assertFalse(pipeline.shares_photo(["u/7", "u/8", "u/9"], shown, today, 7))
        self.assertFalse(pipeline.shares_photo(["u/3", "u/8", "u/9"], shown, date(2024, 3, 11), 7))  # a week on
