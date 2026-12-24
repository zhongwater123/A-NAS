"""Team library: capture times guessed for photos that have none (no photos needed)."""

import os
import unittest
from datetime import UTC, datetime, timedelta
from unittest import mock

try:
    import numpy
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_teamlib as teamlib


class IphoneTimeTest(unittest.TestCase):
    def test_between_two_dated_neighbours(self):
        noon = datetime(2026, 5, 3, 12)
        self.assertEqual(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=2)}), noon + timedelta(hours=1))

    def test_no_time_when_the_numbers_run_backwards_or_far_apart(self):
        noon = datetime(2026, 5, 3, 12)
        # Numbers reset or two phones: the higher number was taken months earlier.
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon - timedelta(days=90)}))
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=30)}))
        self.assertIsNone(teamlib.iphone_time(25, {10: noon, 20: noon}))  # no later neighbour


class GpsTimeTest(unittest.TestCase):
    def write(self, clock):
        """A JPEG whose GPS block has a date stamp and clock as the time stamp."""
        import tempfile
        from pathlib import Path

        from PIL import Image

        path = Path(tempfile.mkdtemp()) / "fix.jpg"
        exif = Image.Exif()
        exif.get_ifd(0x8825).update({29: "2025:08:05", 7: clock})
        Image.new("RGB", (8, 8)).save(path, exif=exif)
        return path

    def test_a_fix_gives_its_utc_time(self):
        from PIL.TiffImagePlugin import IFDRational

        path = self.write((IFDRational(9, 1), IFDRational(30, 1), IFDRational(15, 1)))
        self.assertEqual(teamlib.gps_time(path), datetime(2025, 8, 5, 9, 30, 15, tzinfo=UTC))

    def test_a_time_stamp_of_zero_over_zero_is_no_time(self):
        # Phones without a fix often write 0/0; Pillow reads it as NaN, or a division
        # by zero, and either used to stop the whole fill.
        from PIL.TiffImagePlugin import IFDRational

        path = self.write((IFDRational(0, 0), IFDRational(0, 0), IFDRational(0, 0)))
        self.assertIsNone(teamlib.gps_time(path))


def row(name, taken="", lat="", lon="", offset="+08:00", camera="", size="100"):
    return {"relpath": name, "original_name": name, "exif_taken_at": taken, "api_taken_at": "", "offset": offset,
            "lat": lat, "lon": lon, "camera": camera, "size": size, "kind": "photo"}


def leaning(cosine, axis):
    """A unit vector whose cosine with the first axis is this, the rest on an axis of its own."""
    vector = numpy.zeros(16)
    vector[0], vector[axis] = cosine, (1 - cosine ** 2) ** 0.5
    return vector


class FillTest(unittest.TestCase):
    """One library where each photo can be filled by exactly one rule (made-up names and places)."""

    NOON = "2026-05-03T12:00:00"

    def fill(self, rows, vectors=None, dropped=frozenset(), gps=None):
        # By default no two photos look alike: each has an axis of its own.
        eye = numpy.eye(16)
        vectors = {f"teamlib:P1/{r['relpath']}": (vectors or {}).get(r["relpath"], eye[15 - i]) for i, r in enumerate(rows)}
        with mock.patch.object(teamlib, "gps_time", side_effect=lambda path: (gps or {}).get(os.path.basename(path))):
            found = teamlib.fill(vectors, {"P1": rows}, "root", dropped)
        return {key.split("/", 1)[1]: value for key, value in found.items()}

    def test_what_the_file_says_is_kept(self):
        found = self.fill([row("a.jpg", self.NOON, "18.2", "109.5")])
        self.assertEqual(found["a.jpg"], (datetime(2026, 5, 3, 12), "file", 18.2, 109.5, "file"))

    def test_gps_date_is_utc_moved_by_the_librarys_most_common_offset(self):
        rows = [row("x.jpg", offset=""), row("a.jpg", self.NOON, offset="+09:00"), row("b.jpg", self.NOON, offset="+09:00"),
                row("c.jpg", self.NOON, offset="+08:00")]
        found = self.fill(rows, gps={"x.jpg": datetime(2026, 5, 3, 20, tzinfo=UTC)})
        self.assertEqual(found["x.jpg"][:2], (datetime(2026, 5, 4, 5), "gps_date"))

    def test_a_photos_own_offset_comes_before_the_librarys(self):
        rows = [row("x.jpg", offset="-05:30"), row("a.jpg", self.NOON), row("b.jpg", self.NOON)]
        found = self.fill(rows, gps={"x.jpg": datetime(2026, 5, 3, 20, tzinfo=UTC)})
        self.assertEqual(found["x.jpg"][:2], (datetime(2026, 5, 3, 14, 30), "gps_date"))

    def test_file_name(self):
        found = self.fill([row("IMG_20260503_081530.jpg"), row("IMG_20261399_081530.jpg"), row("photo.jpg")])
        self.assertEqual(found["IMG_20260503_081530.jpg"][:2], (datetime(2026, 5, 3, 8, 15, 30), "file_name"))
        self.assertEqual(found["IMG_20261399_081530.jpg"][:2], (None, ""))  # no such month: no time
        self.assertEqual(found["photo.jpg"][:2], (None, ""))

    def test_near_copy_gives_the_time_of_the_photo_it_copies(self):
        rows = [row("a.jpg", self.NOON), row("copy.jpg"), row("other.jpg")]
        found = self.fill(rows, {"a.jpg": leaning(1, 1), "copy.jpg": leaning(0.91, 2), "other.jpg": leaning(0.89, 3)})
        self.assertEqual(found["copy.jpg"][:2], (datetime(2026, 5, 3, 12), "near_copy"))
        self.assertEqual(found["other.jpg"][:2], (None, ""))  # just under NEAR_COPY

    def test_iphone_sequence(self):
        found = self.fill([row("IMG_0010.HEIC", self.NOON), row("IMG_0015.HEIC"), row("IMG_0020.HEIC", "2026-05-03T14:00:00")])
        self.assertEqual(found["IMG_0015.HEIC"][:2], (datetime(2026, 5, 3, 13), "iphone_sequence"))

    def test_iphone_numbers_that_run_backwards_date_nothing(self):
        # The review's case: it used to come out as October 2021.
        found = self.fill([row("IMG_0100.JPG", "2024-06-01T10:00:00"), row("IMG_0150.JPG"), row("IMG_0200.JPG", "2019-03-01T10:00:00")])
        self.assertEqual(found["IMG_0150.JPG"][:2], (None, ""))

    def test_the_first_rule_that_applies_wins(self):
        rows = [row("a.jpg", self.NOON), row("IMG_20260101_000000.jpg")]
        same = {"a.jpg": leaning(1, 1), "IMG_20260101_000000.jpg": leaning(1, 1)}
        self.assertEqual(self.fill(rows, same)["IMG_20260101_000000.jpg"][1], "file_name")
        self.assertEqual(self.fill(rows, same, gps={"IMG_20260101_000000.jpg": datetime(2026, 1, 2, tzinfo=UTC)})
                         ["IMG_20260101_000000.jpg"][1], "gps_date")

    def test_time_neighbour_gives_the_place(self):
        rows = [row("a.jpg", self.NOON, "18.2", "109.5"), row("near.jpg", "2026-05-03T13:59:00"), row("far.jpg", "2026-05-03T14:01:00")]
        found = self.fill(rows)
        self.assertEqual(found["near.jpg"][2:], (18.2, 109.5, "time_neighbour"))
        self.assertEqual(found["far.jpg"][2:], (None, None, ""))  # two hours and a minute away

    def test_near_copy_gives_the_place(self):
        rows = [row("a.jpg", self.NOON, "18.2", "109.5"), row("copy.jpg", "2026-06-01T12:00:00"), row("other.jpg", "2026-07-01T12:00:00")]
        found = self.fill(rows, {"a.jpg": leaning(1, 1), "copy.jpg": leaning(0.96, 2), "other.jpg": leaning(0.94, 3)})
        self.assertEqual(found["copy.jpg"][2:], (18.2, 109.5, "near_copy"))
        self.assertEqual(found["other.jpg"][2:], (None, None, ""))

    def test_a_photo_without_a_time_gets_no_place_and_dropped_copies_are_left_out(self):
        rows = [row("a.jpg", self.NOON, "18.2", "109.5"), row("x.jpg"), row("dup.jpg")]
        found = self.fill(rows, dropped={"teamlib:P1/dup.jpg"})
        self.assertEqual(found["x.jpg"], (None, "", None, None, ""))
        self.assertNotIn("dup.jpg", found)


class DuplicatesTest(unittest.TestCase):
    def test_the_copy_with_gps_then_camera_then_size_is_kept(self):
        rows = [row("chat.jpg", size="900"), row("camera.jpg", camera="X", size="500"), row("gps.jpg", lat="18.2", lon="109.5", size="100")]
        vectors = {f"teamlib:P1/{r['relpath']}": leaning(1, 1) for r in rows}
        found = teamlib.duplicates(vectors, {"P1": rows})
        self.assertEqual(sorted(found), [("teamlib:P1/camera.jpg", "teamlib:P1/gps.jpg", 1.0), ("teamlib:P1/chat.jpg", "teamlib:P1/gps.jpg", 1.0)])

    def test_only_above_the_bar_and_only_within_one_library(self):
        rows = [row("a.jpg", size="900"), row("b.jpg", size="800"), row("c.jpg", size="700"), row("no-vector.jpg")]
        vectors = {"teamlib:P1/a.jpg": leaning(1, 1), "teamlib:P1/b.jpg": leaning(0.981, 2), "teamlib:P1/c.jpg": leaning(0.979, 3),
                   "teamlib:P2/a.jpg": leaning(1, 1)}
        self.assertEqual(teamlib.duplicates(vectors, {"P1": rows, "P2": rows[:1]}), [("teamlib:P1/b.jpg", "teamlib:P1/a.jpg", 0.981)])


if __name__ == "__main__":
    unittest.main()
