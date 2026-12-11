"""Read-only OCR acceptance counts on a disposable catalog, with bounded row retention."""

import contextlib
import io
import json
import os
import runpy
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("report-photo-text.py")
SCHEMA = """
CREATE TABLE libraries(id TEXT, kind TEXT, texts INTEGER, people INTEGER);
CREATE TABLE objects(id TEXT, media_type TEXT);
CREATE TABLE assets(object_id TEXT, library_id TEXT, name TEXT, trashed_at TEXT);
CREATE TABLE videos(object_id TEXT);
CREATE TABLE embeddings(object_id TEXT, derivation TEXT);
CREATE TABLE jobs(object_id TEXT, derivation TEXT, state TEXT, error_class TEXT, attempts INTEGER);
CREATE TABLE scans(object_id TEXT, derivation TEXT);
CREATE TABLE texts(object_id TEXT, model TEXT, kind TEXT, finish TEXT, fields TEXT, checks TEXT, created_at TEXT);
CREATE TABLE text_corrections(id TEXT);
CREATE TABLE text_changes(id TEXT);
"""


class RetainedText(str):
    """Count how many field JSON values coexist, without prescribing RSS or platform limits."""

    live = peak = 0

    def __new__(cls, value):
        row = super().__new__(cls, value)
        cls.live += 1
        cls.peak = max(cls.peak, cls.live)
        return row

    def __del__(self):
        type(self).live -= 1


class OCRReportTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(directory) / "catalog.db"
        with contextlib.closing(sqlite3.connect(self.path)) as db, db:
            db.executescript(SCHEMA)
            db.executemany("INSERT INTO libraries VALUES (?,?,?,?)",
                           [("personal", "personal", 1, 1), ("shared", "shared", 0, 0)])
            db.executemany("INSERT INTO objects VALUES (?,?)",
                           [("a", "image/jpeg"), ("b", "image/png"), ("c", "video/mp4"), ("d", "image/jpeg")])
            db.executemany("INSERT INTO assets VALUES (?,?,?,?)", [
                ("a", "personal", "synthetic-screenshot-name", None),
                ("a", "shared", "synthetic-duplicate", None),
                ("b", "shared", "synthetic-photo-name", None),
                ("c", "personal", "synthetic-video-name", None),
                ("d", "personal", "synthetic-trash-name", "trashed"),
            ])
            db.execute("INSERT INTO videos VALUES ('c')")
            db.execute("INSERT INTO embeddings VALUES ('a', 'embedding/v1')")
            db.execute("INSERT INTO scans VALUES ('a', 'ocr/v1')")
            db.execute("INSERT INTO jobs VALUES ('b', 'ocr/v1', 'failed', 'io', 2)")
            db.execute("INSERT INTO text_corrections VALUES ('one')")
            db.execute("INSERT INTO text_changes VALUES ('one'), ('two')")
            db.executemany("INSERT INTO texts VALUES (?,?,?,?,?,?,?)", [
                ("a", "second", "doc", "stop", json.dumps({"id": "synthetic-field-do-not-print-a", "date": "synthetic-field-do-not-print-b"}),
                 '{"id":{"passed":true},"date":{"passed":false,"reasons":["fixture", "tie"]}}', "2026-11-02T23:57:00Z"),
                ("b", "first", "text", "length", "null", "null", "2026-11-03T00:01:00Z"),
                ("c", "not-live", "video", "stop", "unused-in-video-json", "unused", "2026-11-02T23:59:00Z"),
                ("d", "not-live", "trash", "stop", "unused-in-trash-json", "unused", "2026-11-03T00:02:00Z"),
            ])

    def report(self, *, count_retained=False):
        before = self.path.read_bytes()
        real_connect = sqlite3.connect

        def connect(database, **options):
            self.assertTrue(database.endswith("?mode=ro"))
            self.assertIs(options.get("uri"), True)
            db = real_connect(database, **options)
            if count_retained:
                def classify(cursor, row):
                    # Detect only the two JSON columns, regardless of the other selected fields.
                    names = [item[0] for item in cursor.description]
                    return tuple(RetainedText(value) if name in ("fields", "checks") else value
                                 for name, value in zip(names, row, strict=True))
                db.row_factory = classify
            return db

        out = io.StringIO()
        try:
            with (
                patch.object(sys, "argv", [str(SCRIPT), str(self.path)]),
                patch.object(sqlite3, "connect", side_effect=connect),
                patch.object(Path, "read_text", side_effect=OSError("resource fixture")),
                patch.dict(os.environ, {"TZ": "UTC"}),
                contextlib.redirect_stdout(out),
            ):
                time.tzset()
                runpy.run_path(str(SCRIPT), run_name="__main__")
        finally:
            time.tzset()
        self.assertEqual(self.path.read_bytes(), before)
        return out.getvalue()

    def test_read_only_aggregate_includes_all_timestamps_but_only_live_photo_fields(self):
        report = self.report()
        for line in (
            "  photos: 2  in a library that reads text: 1",
            "  read: 1  queued: 0  failed: 1",
            "  named like a screenshot: sent 1/1 (100.0%)  with a vector: 1",
            "  readings: 4  of live photos: 2",
            "  models: {'second': 1, 'first': 1}",
            "  finish: {'stop': 1, 'length': 1}",
            "  kinds: {'doc': 1, 'text': 1}",
            "  doc: stored fields 2, passed 1/2 (50.0%)",
            "  why not passed (a field can have several): {'fixture': 1, 'tie': 1}",
            "  corrections: 1  changes: 2",
            "  gaps: 3, median 120 s, p90 120 s",
            "  2026-11-02: 2 read",
            "  2026-11-03: 2 read",
        ):
            self.assertIn(line, report)
        for nonaggregate in ("synthetic-field-do-not-print", "synthetic-screenshot-name", "unused-in-", "not-live"):
            self.assertNotIn(nonaggregate, report)

    def test_ocr_field_and_check_rows_are_not_kept_until_the_report_ends(self):
        with contextlib.closing(sqlite3.connect(self.path)) as db, db:
            db.executemany("INSERT INTO texts VALUES (?,?,?,?,?,?,?)", [
                (f"historical-{i}", "history", "doc", "stop", "unneeded-fields-" * 100, "unneeded-checks-" * 100,
                 "2026-11-03T00:02:00Z") for i in range(45)
            ])
        RetainedText.live = RetainedText.peak = 0
        report = self.report(count_retained=True)
        self.assertIn("  readings: 49  of live photos: 2", report)
        self.assertGreaterEqual(RetainedText.peak, 2)
        self.assertLessEqual(RetainedText.peak, 4)
        self.assertEqual(RetainedText.live, 0)


if __name__ == "__main__":
    unittest.main()
