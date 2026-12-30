"""The team library as every stage reads it, and the capture times and places guessed for
photos that have none (made-up people, names and places)."""

import contextlib
import csv
import io
import json
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from unittest import mock

try:
    import numpy as np
    from PIL import Image
    from PIL.TiffImagePlugin import IFDRational
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import (
    datasets,
    memories_data,
    memories_signals as signals,
    memories_teamlib as teamlib,
    memories_trips as trips,
)

NOON = datetime(2026, 5, 3, 12)
NOWHERE = (None, None, "")


def row(name, taken="", lat="", lon="", offset="+08:00", camera="", size="100", kind="photo", api=""):
    """A row of the manifest memories_teamlib_fetch writes."""
    return {"relpath": name, "original_name": name, "exif_taken_at": str(taken), "api_taken_at": api, "offset": offset,
            "lat": lat, "lon": lon, "camera": camera, "size": size, "kind": kind}


def leaning(cosine, axis):
    """A unit vector whose cosine with the first axis is this, the rest on an axis of its own."""
    vector = np.zeros(16)
    vector[0], vector[axis] = cosine, (1 - cosine ** 2) ** 0.5
    return vector


class LibraryTest(unittest.TestCase):
    def library(self, **rows_by_person):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for person, rows in rows_by_person.items():
            os.makedirs(os.path.join(folder.name, "teamlib", person))
            with open(os.path.join(folder.name, "teamlib", person, "manifest.csv"), "w", encoding="utf-8",
                      newline="") as file:
                writer = csv.DictWriter(file, list(rows[0]))
                writer.writeheader()
                writer.writerows(rows)
        os.makedirs(os.path.join(folder.name, "runs", "memories"))
        return folder.name

    def test_capture_time_is_local_exif_else_the_nas_utc_moved_by_the_offset(self):
        for exif, api, offset, expected in (
                ("2026-08-05 10:00:00", "2026-08-05T03:00:00Z", "+08:00", datetime(2026, 8, 5, 10)),
                ("", "2026-08-05T02:00:00Z", "+08:00", datetime(2026, 8, 5, 10)),
                ("", "2026-08-05T02:00:00Z", "-05:30", datetime(2026, 8, 4, 20, 30)),
                ("", "2026-08-05T02:00:00Z", "无偏移", datetime(2026, 8, 5, 2)),
                ("", "0001-01-01T00:00:00Z", "-05:00", None), ("", "", "", None)):
            with self.subTest(exif=exif, api=api, offset=offset):
                self.assertEqual(signals.teamlib_capture_time(row("a.jpg", exif, api=api, offset=offset)), expected)

    def test_the_stills_of_everyone_not_excluded_with_their_own_times_and_places(self):
        base = self.library(
            P1=[row("旅行/a.jpg", NOON, "30.5", "120.1"), row("v.mov", kind="live_video"),
                # GPS tags without a fix
                row("b.jpg", lat="0", lon="0", kind="motion_photo"), row("c.jpg", lat="nan", lon="nan")],
            P2=[row("a.jpg", api="2026-08-05T02:00:00Z"), row("d.jpg", NOON, offset="-05:30")],
            P10=[row("a.jpg", NOON)])
        os.makedirs(os.path.join(base, "teamlib", "P1", "旅行"))
        with open(os.path.join(base, "teamlib", "P1", "旅行", "a.jpg"), "wb"):
            pass
        with open(os.path.join(base, "teamlib", "excluded.json"), "w", encoding="utf-8") as file:
            json.dump({"P10": "screenshots"}, file)
        found = signals.teamlib_photos(base, {"teamlib:P1/旅行/a.jpg": [1.0]})
        self.assertEqual([path and os.path.relpath(path, base) for *_photo, path in found],
                         [None, None, os.path.join("teamlib", "P1", "旅行", "a.jpg"), None, None])
        self.assertEqual([(p.key, p.library, p.taken_at, p.lat, p.lon, p.vector) for p in trips.placed(found)], [
            ("teamlib:P1/b.jpg", "P1", None, None, None, None), ("teamlib:P1/c.jpg", "P1", None, None, None, None),
            ("teamlib:P1/旅行/a.jpg", "P1", NOON, 30.5, 120.1, [1.0]),
            ("teamlib:P2/a.jpg", "P2", datetime(2026, 8, 5, 10), None, None, None),
            ("teamlib:P2/d.jpg", "P2", NOON, None, None, None)])
        # Titles trust only a phone's own clock: a time the NAS gave has no offset.
        with contextlib.redirect_stdout(io.StringIO()):
            table, _stacks = signals.teamlib_table(base)
        self.assertEqual({key: found["utc_offset"] for key, found in table.items() if found["utc_offset"] is not None},
                         {"teamlib:P1/旅行/a.jpg": 480, "teamlib:P2/d.jpg": -330})

    def test_the_commands_leave_copies_out_and_fill_what_is_missing_for_every_later_stage(self):
        later = "IMG_20260503_123000.jpg"
        base = self.library(P1=[row("a.jpg", NOON, "30.5", "120.1"), row("a-copy.jpg", camera="X", size="900"),
                                row(later), row("edited.jpg", NOON + timedelta(days=9)), row("v.mov", kind="video")])
        vectors = {"a.jpg": leaning(1, 1), "a-copy.jpg": leaning(0.99, 2), later: leaning(0.1, 3),
                   "edited.jpg": leaning(0.2, 4)}
        memories_data.save_npz(os.path.join(base, "teamlib.npz"),
                               {f"teamlib:P1/{name}": vector for name, vector in vectors.items()})
        for command, name in (("duplicates", "teamlib-duplicates.csv"), ("fill", "teamlib-filled.csv")):
            out = os.path.join(base, "runs", "memories", name)
            with (mock.patch.object(datasets, "ROOT", base), contextlib.redirect_stdout(io.StringIO()),
                  mock.patch("sys.argv", ["teamlib", command, "--model-dir", base, "--out", out])):
                teamlib.main()
        self.assertEqual([(p.key, p.taken_at, p.lat, p.lon) for p in trips.placed(signals.teamlib_photos(base))], [
            ("teamlib:P1/" + later, datetime(2026, 5, 3, 12, 30), 30.5, 120.1), ("teamlib:P1/a.jpg", NOON, 30.5, 120.1),
            ("teamlib:P1/edited.jpg", NOON + timedelta(days=9), None, None)])
        # A borrowed time has no offset, even where the file has one of its own.
        self.assertEqual(signals.teamlib_offsets(base), {"teamlib:P1/a.jpg": 480, "teamlib:P1/edited.jpg": 480})


class FillTest(unittest.TestCase):
    def fill(self, rows, vectors=None, dropped=frozenset(), gps=None):
        # By default no two photos look alike: each has an axis of its own.
        eye = np.eye(16)
        vectors = {f"teamlib:P1/{r['relpath']}": (vectors or {}).get(r["relpath"], eye[15 - i])
                   for i, r in enumerate(rows)}
        with mock.patch.object(teamlib, "gps_time", side_effect=lambda path: (gps or {}).get(os.path.basename(path))):
            found = teamlib.fill(vectors, {"P1": rows}, "root", dropped)
        return {key.split("/", 1)[1]: value for key, value in found.items()}

    def test_a_missing_time(self):
        def at(hour, minute=0, day=3):
            return datetime(2026, 5, day, hour, minute)

        dated, stamped = row("a.jpg", NOON), "IMG_20260503_081530.jpg"
        fix, alike = datetime(2026, 5, 3, 20, tzinfo=UTC), {name: leaning(1, 1) for name in ("a.jpg", "x.jpg", stamped)}
        for name, rows, options, expected in (  # the time expected for the last row
                ("a GPS fix is UTC, moved by the photo's own offset", [dated, row("x.jpg", offset="-05:30")],
                 {"gps": {"x.jpg": fix}}, (at(14, 30), "gps_date")),
                ("or by the library's most common one",
                 [row("a.jpg", NOON, offset="+09:00"), row("b.jpg", NOON, offset="+09:00"), row("c.jpg", NOON),
                  row("x.jpg", offset="")], {"gps": {"x.jpg": fix}}, (at(5, day=4), "gps_date")),
                ("a camera's file name", [dated, row(stamped)], {}, (datetime(2026, 5, 3, 8, 15, 30), "file_name")),
                ("a name with no such month", [dated, row("IMG_20261399_081530.jpg")], {}, (None, "")),
                ("a copy's original", [dated, row("x.jpg")],
                 {"vectors": {"a.jpg": leaning(1, 1), "x.jpg": leaning(0.901, 2)}}, (NOON, "near_copy")),
                ("not alike enough", [dated, row("x.jpg")],
                 {"vectors": {"a.jpg": leaning(1, 1), "x.jpg": leaning(0.899, 2)}}, (None, "")),
                ("between an iPhone's numbers",
                 [row("IMG_0010.HEIC", NOON), row("IMG_0020.HEIC", at(14)), row("IMG_0015.HEIC")], {},
                 (at(13), "iphone_sequence")),
                ("the first of these that applies wins", [dated, row(stamped)],
                 {"vectors": alike, "gps": {stamped: fix}}, (at(4, day=4), "gps_date")),
                ("the name before a copy", [dated, row(stamped)], {"vectors": alike},
                 (datetime(2026, 5, 3, 8, 15, 30), "file_name")),
                ("nothing", [dated, row("x.jpg")], {}, (None, ""))):
            with self.subTest(name):
                found = self.fill(rows, **options)
                self.assertEqual(found[rows[-1]["relpath"]], expected + NOWHERE)
                self.assertEqual(found[rows[0]["relpath"]], (NOON, "file", *NOWHERE))

    def test_iphone_numbers_date_a_photo_only_in_order_and_within_a_day(self):
        for number, hours, expected in ((15, 24, NOON + timedelta(hours=12)), (15, 24.1, None), (15, -2000, None),
                                        (25, 1, None), (5, 1, None)):
            with self.subTest(number=number, hours=hours):
                found = teamlib.iphone_time(number, {10: NOON, 20: NOON + timedelta(hours=hours)})
                self.assertEqual(found, expected)

    def test_a_missing_place(self):
        placed = row("a.jpg", NOON, "18.2", "109.5")
        for name, photo, cosine, expected in (
                ("two hours from a located photo", row("x.jpg", NOON + timedelta(hours=2)), 0,
                 (18.2, 109.5, "time_neighbour")),
                ("later than that", row("x.jpg", NOON + timedelta(hours=2, minutes=1)), 0, NOWHERE),
                ("a copy", row("x.jpg", NOON + timedelta(days=30)), 0.951, (18.2, 109.5, "near_copy")),
                ("not alike enough", row("x.jpg", NOON + timedelta(days=30)), 0.949, NOWHERE),
                ("no time, no place", row("x.jpg"), 0, NOWHERE)):
            with self.subTest(name):
                found = self.fill([placed, photo, row("dup.jpg")],
                                  {"a.jpg": leaning(1, 1), "x.jpg": leaning(cosine, 2)},
                                  dropped={"teamlib:P1/dup.jpg"})
                self.assertEqual(set(found), {"a.jpg", "x.jpg"})
                self.assertEqual((found["a.jpg"], found["x.jpg"][2:]), ((NOON, "file", 18.2, 109.5, "file"), expected))

    def test_the_time_of_a_gps_fix(self):
        # Phones without a fix often write 0/0; Pillow reads it as NaN, or a division by zero, and
        # either used to stop the whole fill.
        for clock, expected in (((9, 30, 15), datetime(2025, 8, 5, 9, 30, 15, tzinfo=UTC)), ((0, 0, 0), None)):
            with self.subTest(clock=clock), tempfile.TemporaryDirectory() as folder:
                path, exif = os.path.join(folder, "fix.jpg"), Image.Exif()
                exif.get_ifd(0x8825).update({29: "2025:08:05",
                                             7: tuple(IFDRational(part, 1 if any(clock) else 0) for part in clock)})
                Image.new("RGB", (8, 8)).save(path, exif=exif)
                self.assertEqual(teamlib.gps_time(path), expected)


class DuplicatesTest(unittest.TestCase):
    def test_the_best_copy_within_a_library_is_kept(self):
        chat, camera = row("chat.jpg", size="900"), row("camera.jpg", camera="X", size="500")
        gps = row("gps.jpg", lat="18.2", lon="109.5")
        small, large = row("small.jpg", size="99"), row("large.jpg", size="100")
        for name, rows, cosine, dropped in (
                ("GPS, then the camera", [chat, camera, gps], 1, ["camera.jpg", "chat.jpg"]),
                ("the camera", [chat, camera], 1, ["chat.jpg"]),
                ("the size", [small, large], 1, ["small.jpg"]),
                ("alike enough", [small, large], 0.981, ["small.jpg"]),
                ("not alike enough", [small, large], 0.979, [])):
            with self.subTest(name):
                kept = f"teamlib:P1/{rows[-1]['relpath']}"
                vectors = {f"teamlib:P1/{r['relpath']}": leaning(cosine, i) for i, r in enumerate(rows[:-1], 1)}
                vectors |= {kept: leaning(1, 1), "teamlib:P2/chat.jpg": leaning(1, 1)}
                found = teamlib.duplicates(vectors, {"P1": [row("no-vector.jpg"), *rows], "P2": [chat]})
                self.assertEqual(sorted(found), [(f"teamlib:P1/{lost}", kept, cosine) for lost in dropped])


if __name__ == "__main__":
    unittest.main()
