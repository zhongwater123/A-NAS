"""Page-by-page lookups in a SQLite file shaped like YFCC100M's (a local file, no network)."""

import contextlib
import io
import os
import random
import sqlite3
import struct
import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import datasets, memories_data, memories_yfcc as yfcc

SCHEMA = ("CREATE TABLE yfcc100m_dataset (photoid integer primary key, uid text, unickname text, datetaken text, "
          "dateuploaded text, capturedevice text, title text, description text, usertags text, machinetags text, "
          "longitude text, latitude text, accuracy integer, pageurl text, downloadurl text, licensename text, "
          "licenseurl text, serverid integer, farmid integer, secret text, secretoriginal text, ext text, "
          "marker integer)")


class YfccTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        path = os.path.join(folder.name, "y.sql")
        rng = random.Random(7)  # noqa: S311  a repeatable order, not a secret
        cls.rows = {}
        for i in range(4000):
            # Every fifth row has a description long enough to spill over several pages, every third no location.
            description = "x" * (rng.randint(2000, 6000) if i % 5 == 0 else rng.randint(0, 200))
            where = (f"{120 + i / 1000:.6f}", f"{30 + i / 2000:.6f}", 16) if i % 3 else ("", "", 0)
            cls.rows[1_000_000 + i * 37] = (f"{i}@N0{i % 9}", "nick", "2010-01-01 10:00:00.0", "1262340000", "Canon",
                                            "t", description,
                                            "tag", "", *where, "u", "d", "CC", "l", 1, 1, "s", "o", "jpg", 0)
        with contextlib.closing(sqlite3.connect(path)) as connection, connection:
            connection.execute("PRAGMA page_size = 1024")
            connection.execute(SCHEMA)
            connection.executemany(f"INSERT INTO yfcc100m_dataset VALUES ({','.join('?' * 23)})",  # noqa: S608  the values are bound
                                   [(photo, *row) for photo, row in cls.rows.items()])
        with open(path, "rb") as file:
            cls.data = file.read()

    def read(self, offset, length):
        return self.data[offset:offset + length]

    def test_finds_rows_through_interior_pages_and_overflow(self):
        pages = yfcc.Pages(self.read)
        root = yfcc.root_page(pages)
        for photo in [*self.rows][::7]:
            self.assertEqual(yfcc.find(pages, root, photo),
                             dict(zip(yfcc.COLUMNS, (photo, *self.rows[photo]), strict=False)))
        self.assertEqual([yfcc.find(pages, root, absent) for absent in (5, 1_000_001, 10**12)], [None] * 3)
        # One row costs its own pages: the upper levels are kept, and an overflow chain is read only to its end.
        for photo, most in ((1_000_037, 1), (1_000_000, len(self.rows[1_000_000][6]) // 1020 + 2)):
            before = pages.requests
            yfcc.find(pages, root, photo)
            self.assertLessEqual(pages.requests - before, most)

    def test_a_run_writes_geo_csv_and_goes_on_where_the_budget_stopped_it(self):
        with tempfile.TemporaryDirectory() as base:
            camroll = os.path.join(base, memories_data.CAMROLL)
            for user, photos in (("1_N01", ["1000037"]), ("2_N02", ["1000074"]), ("x_N00", ["1000000", "1000001"])):
                os.makedirs(os.path.join(camroll, user))
                with open(os.path.join(camroll, user, "metadata.csv"), "w", encoding="utf-8") as file:
                    file.writelines(["image,datetaken\n",
                                     *(f"{photo}.jpg,2010-01-01 10:00:00.0\n" for photo in photos)])

            def run(*options):
                """The rows of geo.csv after a run, and what it printed."""
                with (mock.patch.object(datasets, "ROOT", base),
                      mock.patch.object(yfcc, "http_range", lambda: self.read),
                      mock.patch("sys.argv", ["yfcc", "run", *options]),
                      contextlib.redirect_stdout(io.StringIO()) as out):
                    yfcc.main()
                with open(os.path.join(camroll, "geo.csv"), encoding="utf-8") as file:
                    return file.read().splitlines(), out.getvalue()

            found = ["photoid,uid,latitude,longitude,accuracy", "1000037,1@N01,30.0005,120.001,16",
                     "1000074,2@N02,30.001,120.002,16"]
            rows, printed = run("--connections", "1", "--budget-mb", str(6 / 1024))
            self.assertEqual((rows, printed[:8]), (found, "stopped:"))
            # One photo has no location, one is not in the table; x_N00 is not the owner the table names.
            rows = run()[0]
            self.assertEqual((rows[:3], sorted(rows[3:])), (found, ["1000000,0@N00,,,", "1000001,,,,"]))
            self.assertEqual(run()[0], rows)  # nothing is looked up twice
            os.remove(os.path.join(camroll, "geo.csv"))
            self.assertIn("found 3, located 2, uid mismatches 1", run()[1])

    def test_damaged_files_fail_cleanly_and_finish(self):
        """Fuzz: flipped bytes and cut files either read or raise one of the parser's
        errors, never hang (a small budget bounds overflow chains, MAX_DEPTH loops)."""
        refused = 0
        # Seeds 103 and 108 flip sqlite_master's rootpage type byte (it then decoded as text
        # or a blob and failed in Pages.page with a TypeError).
        for seed in (11, 103, 108):
            rng = random.Random(seed)  # noqa: S311  repeatable damage, not a secret
            for trial in range(300):
                data = bytearray(self.data)
                if trial % 4 == 0:
                    del data[rng.randrange(100, len(data)):]
                for _ in range(rng.randint(1, 40)):
                    # Most damage lands in the first pages: the header, sqlite_master and the upper b-tree.
                    data[rng.randrange(min(len(data), 16384) if rng.random() < 0.7 else len(data))] = rng.randrange(256)
                try:
                    pages = yfcc.Pages(lambda offset, length, data=data: bytes(data[offset:offset + length]),
                                       budget=2_000_000)
                    root = yfcc.root_page(pages)
                    for photo in [*self.rows][::400]:
                        yfcc.find(pages, root, photo)
                except (ValueError, OSError, IndexError, struct.error, yfcc.BudgetExceeded):
                    refused += 1
        self.assertTrue(0 < refused < 900)

    def test_a_page_that_points_to_itself_is_refused(self):
        head, page = bytearray(1024), bytearray(1024)
        head[:18] = b"SQLite format 3\x00" + (1024).to_bytes(2, "big")
        page[0], page[8:12] = 5, (2).to_bytes(4, "big")  # an interior page without cells, its right-most child: itself
        data = bytes(head + page)
        pages = yfcc.Pages(lambda offset, length: data[offset:offset + length])
        with self.assertRaisesRegex(ValueError, "deeper than"):
            yfcc.find(pages, 2, 5)


class HttpRangeTest(unittest.TestCase):
    def test_only_a_part_of_the_right_length_is_returned(self):
        whole, cut = (206, b"0123456789"), (206, b"0123")
        for name, answers, expected in (
                ("the part", [whole], b"0123456789"), ("cut, then the part", [cut, whole], b"0123456789"),
                ("cut twice", [cut, cut], ConnectionError), ("too long", [(206, b"x" * 1000)] * 2, ConnectionError),
                ("the whole file, which is 65 GB", [(200, b"x" * 1000)], ValueError)):
            with self.subTest(name):
                left, asked = list(answers), []

                def urlopen(request, timeout, left=left, asked=asked):
                    status, body = left.pop(0)
                    asked.append(request.get_header("Range"))
                    response = mock.MagicMock(status=status)
                    response.__enter__.return_value = response
                    response.read.side_effect = lambda n: body[:n]
                    return response

                with mock.patch.object(yfcc.urllib.request, "urlopen", urlopen), mock.patch.object(yfcc.time, "sleep"):
                    read = yfcc.http_range("https://example.invalid/db", retries=2)
                    if isinstance(expected, bytes):
                        self.assertEqual(read(100, 10), expected)
                    else:
                        self.assertRaises(expected, read, 100, 10)
                self.assertEqual((left, set(asked)), ([], {"bytes=100-109"}))


if __name__ == "__main__":
    unittest.main()
