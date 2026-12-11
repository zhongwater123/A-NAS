"""Page-by-page lookups in a SQLite file shaped like YFCC100M's (a local file, no network)."""

import csv
import os
import random
import sqlite3
import tempfile
import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_yfcc as yfcc

SCHEMA = ("CREATE TABLE yfcc100m_dataset (photoid integer primary key, uid text, unickname text, datetaken text, "
          "dateuploaded text, capturedevice text, title text, description text, usertags text, machinetags text, "
          "longitude text, latitude text, accuracy integer, pageurl text, downloadurl text, licensename text, "
          "licenseurl text, serverid integer, farmid integer, secret text, secretoriginal text, ext text, marker integer)")


def local_file(path):
    def read(offset, length):
        with open(path, "rb") as file:
            file.seek(offset)
            return file.read(length)
    return read


class YfccTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.mkdtemp()
        cls.path = os.path.join(cls.directory, "y.sql")
        rng = random.Random(7)  # noqa: S311  a repeatable order, not a secret
        connection = sqlite3.connect(cls.path)
        connection.execute("PRAGMA page_size = 1024")
        connection.execute(SCHEMA)
        cls.rows = {}
        for i in range(4000):
            photo = 1_000_000 + i * 37
            # Every fifth row has a description long enough to spill over several pages.
            description = "x" * (rng.randint(2000, 6000) if i % 5 == 0 else rng.randint(0, 200))
            located = i % 3 != 0
            lon, lat = (f"{120 + i / 1000:.6f}", f"{30 + i / 2000:.6f}") if located else ("", "")
            row = (photo, f"{i}@N0{i % 9}", "nick", "2010-01-01 10:00:00.0", "1262340000", "Canon", "t",
                   description, "tag", "", lon, lat, 16 if located else 0, "u", "d", "CC", "l", 1, 1, "s", "o", "jpg", 0)
            connection.execute(f"INSERT INTO yfcc100m_dataset VALUES ({','.join('?' * 23)})", row)  # noqa: S608  placeholders only; the values are bound
            cls.rows[photo] = row
        connection.commit()
        connection.close()

    def setUp(self):
        self.pages = yfcc.Pages(local_file(self.path))
        self.root = yfcc.root_page(self.pages)

    def test_finds_rows_through_interior_pages_and_overflow(self):
        self.assertEqual(self.pages.size, 1024)
        for photo in (1_000_000, 1_000_000 + 37 * 5, 1_000_000 + 37 * 1234, 1_000_000 + 37 * 3999):
            row = yfcc.find(self.pages, self.root, photo)
            expected = self.rows[photo]
            self.assertEqual(row["photoid"], photo)
            self.assertEqual(row["uid"], expected[1])
            self.assertEqual((row["longitude"], row["latitude"], row["accuracy"]), expected[10:13])

    def test_absent_rowids_are_none(self):
        self.assertIsNone(yfcc.find(self.pages, self.root, 1_000_001))
        self.assertIsNone(yfcc.find(self.pages, self.root, 5))
        self.assertIsNone(yfcc.find(self.pages, self.root, 10**12))

    def test_overflow_is_read_only_as_far_as_needed(self):
        long_row = 1_000_000  # i = 0: a long description, before the location columns
        before = self.pages.requests
        yfcc.find(self.pages, self.root, long_row)
        followed = self.pages.requests - before
        full_chain = len(self.rows[long_row][7]) // (self.pages.usable - 4) + 1
        self.assertLessEqual(followed, full_chain + 6)  # the path down, plus the chain up to the location
        short_row = 1_000_000 + 37  # i = 1: fits on its leaf
        before = self.pages.requests
        yfcc.find(self.pages, self.root, short_row)
        self.assertLessEqual(self.pages.requests - before, 3)  # upper levels are cached

    def test_budget_stops_the_run(self):
        pages = yfcc.Pages(local_file(self.path), budget=4096)
        with self.assertRaises(yfcc.BudgetExceeded):
            root = yfcc.root_page(pages)
            for photo in list(self.rows)[:50]:
                yfcc.find(pages, root, photo)

    def test_lookup_writes_geo_csv_and_checks_the_owner(self):
        out = os.path.join(self.directory, "geo.csv")
        items = [("1_N01", "1000037"), ("2_N02", "1000074"), ("x_N00", "1000000"), ("y", "1000001")]
        stats = yfcc.lookup(self.pages, self.root, items, out, connections=4)
        self.assertEqual((stats["photos"], stats["found"], stats["uid_mismatch"]), (4, 3, 1))
        with open(out, encoding="utf-8", newline="") as file:
            rows = {row["photoid"]: row for row in csv.DictReader(file)}
        self.assertEqual(rows["1000037"]["latitude"], "30.0005")
        self.assertEqual(rows["1000000"]["latitude"], "")  # i = 0 has no location
        self.assertEqual(rows["1000001"]["uid"], "")  # not in the table
        self.assertEqual(yfcc.done_ids(out), {"1000037", "1000074", "1000000", "1000001"})

    def test_varint(self):
        self.assertEqual(yfcc.varint(bytes([0x7F]), 0), (127, 1))
        self.assertEqual(yfcc.varint(bytes([0x81, 0x00]), 0), (128, 2))
        self.assertEqual(yfcc.varint(bytes([0xFF] * 8 + [0x01]), 0)[1], 9)


if __name__ == "__main__":
    unittest.main()
