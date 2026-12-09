import os
import sqlite3
import tempfile
import unittest

from eval import memories_yfcc_scan as scan

SCHEMA = ("CREATE TABLE yfcc100m_dataset (photoid integer primary key, uid text, unickname text, datetaken text, "
          "dateuploaded text, capturedevice text, title text, description text, usertags text, machinetags text, "
          "longitude text, latitude text, accuracy integer, pageurl text, downloadurl text, licensename text, "
          "licenseurl text, serverid integer, farmid integer, secret text, secretoriginal text, ext text, "
          "marker integer)")


def build(rows):
    """A real SQLite file with YFCC's schema and 1,024-byte pages; its bytes."""
    folder = tempfile.mkdtemp()
    path = os.path.join(folder, "y.sql")
    db = sqlite3.connect(path)
    db.execute("PRAGMA page_size = 1024")
    db.execute(SCHEMA)
    db.executemany("INSERT INTO yfcc100m_dataset VALUES (" + ",".join("?" * 23) + ")", rows)  # noqa: S608  placeholders only; the values are bound
    db.commit()
    db.close()
    with open(path, "rb") as file:
        return file.read()


def row(i, description="", marker=0):
    return (1000 + i, f"{i % 3}@N0{i % 3}", "nick", f"2010-07-0{1 + i % 9} 10:00:00.0", "1280000000", "cam",
            f"title {i}", description, "tag", "", str(-122.1 + i / 100), str(37.4 + i / 100), 16,
            "http://www.flickr.com/p", "http://farm5.staticflickr.com/42/x.jpg", "Attribution License",
            "http://creativecommons.org/licenses/by/2.0/", 42, 5, f"s{i}", f"o{i}", "jpg", marker)


class LeafTest(unittest.TestCase):
    def test_every_row_comes_back_and_long_rows_follow_overflow_in_the_chunk(self):
        rows = [row(i, description="x" * (3000 if i % 7 == 0 else 10), marker=1 if i == 5 else 0) for i in range(300)]
        data = build(rows)
        found, missing = scan.leaf_rows(scan.Chunk(1, data))
        self.assertEqual(missing, 0)
        by_id = {r["photoid"]: r for r in found}
        self.assertEqual(sorted(by_id), [r[0] for r in rows])
        self.assertEqual(by_id[1007]["description"], "x" * 3000)  # overflowed, chain inside the chunk
        self.assertEqual((by_id[1003]["uid"], by_id[1003]["secret"], by_id[1003]["ext"]), ("0@N00", "s3", "jpg"))
        self.assertIsNone(scan.compact(by_id[1005]))  # a video
        self.assertEqual(scan.compact(by_id[1003])["license"], "Attribution License")

    def test_overflow_outside_the_chunk_counts_as_missing(self):
        data = build([row(i, description="y" * 5000) for i in range(40)])
        half = (len(data) // 2) // scan.PAGE * scan.PAGE
        found, missing = scan.leaf_rows(scan.Chunk(1, data[:half]))
        self.assertGreater(missing, 0)
        self.assertTrue(all(r["description"] == "y" * 5000 for r in found))


if __name__ == "__main__":
    unittest.main()
