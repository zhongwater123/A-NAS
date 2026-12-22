"""Stage 7's stand-in measurement: the libraries it builds, and rarity left out at weight 0."""

import argparse
import contextlib
import io
import json
import unittest
from datetime import date, datetime
from unittest import mock

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_cost as cost, memories_pipeline as pipeline
from tests.test_memories_pipeline import library


class LibrariesTest(unittest.TestCase):
    def setUp(self):
        photos = library()
        self.by_user = {"u": photos[:10], "v": photos[10:]}
        self.stacks = {"u": [[photos[0].key, photos[1].key]]}
        self.trips = {"v": [{"key": "trip:2024-06-01", "start": "2024-06-01 10:00:00", "end": "2024-06-01 12:00:00",
                             "photos": [p.key for p in photos[10:]]}]}

    def test_user_keeps_each_library_apart(self):
        rows = cost.libraries("user", self.by_user, self.stacks, self.trips)
        self.assertEqual([(name, len(photos)) for name, photos, _, _ in rows], [("u", 10), ("v", 10)])

    def test_all3_adds_two_copies_moved_by_whole_years_under_new_keys(self):
        [(name, photos, stacks, trips)] = cost.libraries("all3", self.by_user, self.stacks, self.trips)
        self.assertEqual(name, "all3")
        self.assertEqual(len(photos), 60)
        self.assertEqual(len({p.key for p in photos}), 60)
        self.assertEqual(len(stacks), 3)
        self.assertEqual({t["key"] for t in trips}, {"v|trip:2024-06-01", "v|trip:2024-06-01#+12y",
                                                     "v|trip:2024-06-01#+24y"})
        moved = next(t for t in trips if t["key"].endswith("+24y"))
        self.assertEqual(moved["start"], datetime(2048, 6, 1, 10))
        self.assertTrue(all(k.endswith("#+24y") for k in moved["photos"]))
        keys = {p.key for p in photos}
        self.assertTrue(all(k in keys for members in stacks for k in members))
        self.assertEqual(max(p.taken_at for p in photos).year, 2048)

    def test_29_february_survives_the_move(self):
        photo = library()[0]
        photo.taken_at = datetime(2008, 2, 29, 12)
        self.assertEqual(cost.shifted(photo, 12, "+12y").taken_at, datetime(2020, 2, 29, 12))


class MeasureTest(unittest.TestCase):
    def test_rarity_is_timed_only_after_the_daily_passes_peak_was_read(self):
        order = []
        photos = library()
        rows = [("u", photos, [], []), ("v", photos, [], [])]
        with mock.patch.object(cost, "peak_mib", side_effect=lambda: order.append("peak") or 1.0), \
                mock.patch.object(cost.select, "rarity", side_effect=lambda _vectors: order.append("rarity")), \
                mock.patch.object(cost, "libraries", return_value=rows), mock.patch.object(cost, "threads", return_value=1), \
                mock.patch.object(cost.signals, "read_table"), mock.patch.object(cost.memories_data, "cached_vectors"), \
                mock.patch.object(cost.pipeline, "load_photos"), mock.patch.object(cost.pipeline, "read_stacks"), \
                mock.patch.object(cost.importance_head, "load_head", return_value=(np.ones(8) / 8, 0.0)), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            cost.child(argparse.Namespace(child="user", signals="", stacks="", model_dir="", head="", trips=None, adopted=False))
        self.assertEqual(order, ["peak", "peak", "peak", "rarity", "rarity"])
        self.assertTrue(all("rarity_cpu_s" in row for row in json.loads(out.getvalue())["libraries"]))

    def test_one_library_reports_the_daily_pass(self):
        photos = library()
        head = (np.ones(8) / 8, 0.0)
        row = cost.measure("u", photos, [], [], head, {"sharpness": 0.5, "importance": 0.5})
        self.assertEqual(row["photos"], 20)
        self.assertEqual(row["today"], "2025-01-01")
        self.assertEqual(row["stories_considered"]["events"], 2)
        self.assertGreaterEqual(row["daily_cpu_s"], 0)
        self.assertEqual(row["rarity_matrix_mib"], 0)


class RarityTest(unittest.TestCase):
    def test_rarity_is_only_worked_out_when_k1_weighs_it(self):
        photos = library()
        pipeline.run_user(photos, {"sharpness": 1.0, "rarity": 0.0}, [], date(2025, 1, 1), 1)
        self.assertTrue(all("rarity" not in p.signals for p in photos))
        pipeline.run_user(photos, {"sharpness": 0.5, "rarity": 0.5}, [], date(2025, 1, 1), 1)
        self.assertTrue(all(p.signals.get("rarity") is not None for p in photos))


if __name__ == "__main__":
    unittest.main()
