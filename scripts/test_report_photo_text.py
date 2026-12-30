"""Check the read-only photo OCR report on a disposable synthetic catalog."""

import contextlib
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("report-photo-text.py")

# Only cgroup and uptime reads are fixtures; run the actual CLI with its
# read-only SQLite connection and no access to the host's device metrics.
RUN_REPORT = """
import contextlib
import runpy
import sqlite3
import sys
from pathlib import Path
from unittest.mock import patch

script, catalog, measure_retention = sys.argv[1:4]
sys.argv[:] = [script, catalog]

def fixture_metric(path):
    if path == Path("/proc/uptime"):
        return "3600 0"
    if path.parent == Path("/sys/fs/cgroup/anas.slice/anas-ai.slice"):
        return "0"
    raise AssertionError(f"unexpected read: {path}")

class RetainedJSON(str):
    # Count the heavy JSON values without a platform-specific RSS limit.

    live = peak = 0

    def __new__(cls, value):
        instance = super().__new__(cls, value)
        cls.live += 1
        cls.peak = max(cls.peak, cls.live)
        return instance

    def __del__(self):
        type(self).live -= 1


connect = sqlite3.connect


def tracked_connect(database, **options):
    def track_columns(cursor, row):
        names = [column[0] for column in cursor.description]
        return tuple(
            RetainedJSON(value) if name in ("fields", "checks") else value
            for name, value in zip(names, row, strict=True)
        )

    db = connect(database, **options)
    db.row_factory = track_columns
    return db


with contextlib.ExitStack() as stack:
    stack.enter_context(patch.object(Path, "read_text", fixture_metric))
    if measure_retention == "True":
        stack.enter_context(patch.object(sqlite3, "connect", tracked_connect))
    runpy.run_path(script, run_name="__main__")
if measure_retention == "True":
    assert 2 <= RetainedJSON.peak <= 4, f"retained {RetainedJSON.peak} field/check values"
    assert RetainedJSON.live == 0, f"{RetainedJSON.live} field/check values still live"
"""

SCHEMA = """
CREATE TABLE libraries (id TEXT PRIMARY KEY, kind TEXT, texts INTEGER, people INTEGER);
CREATE TABLE objects (id TEXT PRIMARY KEY, media_type TEXT);
CREATE TABLE videos (object_id TEXT PRIMARY KEY);
CREATE TABLE assets (object_id TEXT, library_id TEXT, name TEXT, trashed_at TEXT);
CREATE TABLE embeddings (object_id TEXT, derivation TEXT);
CREATE TABLE jobs (object_id TEXT, derivation TEXT, state TEXT, error_class TEXT, attempts INTEGER);
CREATE TABLE scans (object_id TEXT, derivation TEXT);
CREATE TABLE texts (object_id TEXT PRIMARY KEY, model TEXT, kind TEXT, finish TEXT,
                    fields TEXT, checks TEXT, created_at TEXT);
CREATE TABLE text_corrections (object_id TEXT);
CREATE TABLE text_changes (object_id TEXT);
"""


class ReportPhotoTextTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.catalog = root / "catalog.db"
        with contextlib.closing(sqlite3.connect(self.catalog)) as db, db:
            db.executescript(SCHEMA)

    def report(self, *, check=True, measure_retention=False):
        return subprocess.run(
            [sys.executable, "-I", "-B", "-c", RUN_REPORT, str(SCRIPT), str(self.catalog), str(measure_retention)],
            env={**os.environ, "TZ": "UTC"},
            check=check,
            capture_output=True,
            encoding="utf-8",
            timeout=5,
        )

    def add_data(self):
        with contextlib.closing(sqlite3.connect(self.catalog)) as db, db:
            db.execute("INSERT INTO libraries VALUES ('lib','person',1,0)")
            db.executemany(
                "INSERT INTO objects VALUES (?,?)",
                [("a", "image/png"), ("b", "image/jpeg"), ("c", "image/jpeg"), ("v", "video/mp4")],
            )
            db.execute("INSERT INTO videos VALUES ('v')")
            db.executemany(
                "INSERT INTO assets VALUES (?,'lib',?,?)",
                [
                    ("a", "截图.png", None),
                    ("b", "note.jpg", None),
                    ("c", "gone.jpg", "trashed"),
                    ("v", "video.mp4", None),
                ],
            )
            db.execute("INSERT INTO embeddings VALUES ('a','embedding/v1')")
            db.execute("INSERT INTO jobs VALUES ('b','ocr/v1','running','',1)")
            db.execute("INSERT INTO scans VALUES ('a','ocr/v1')")
            db.executemany(
                "INSERT INTO texts VALUES (?,?,?,?,?,?,?)",
                [
                    (
                        "a", "older", "form", "stop", '{"合成字段":"合成值","保留":""}',
                        '{"合成字段":{"passed":true},"保留":{"reasons":["one","two"]}}',
                        "2026-01-02T00:00:20.123456789Z",
                    ),
                    (
                        "c", "ignored", "missing", "ignored", "not JSON", "not JSON",
                        "2026-01-01T19:00:20.123456-05:00",
                    ),
                    (
                        "v", "ignored", "video", "ignored", "not JSON", "not JSON",
                        "2026-01-02T00:15:20.123456+00:00",
                    ),
                    ("b", "newer", "screen", "length", "", "null", "2026-01-01T23:59:20.123456Z"),
                ],
            )
            db.execute("INSERT INTO text_corrections VALUES ('a')")
            db.execute("INSERT INTO text_changes VALUES ('a')")

    def test_counts_use_live_photos_but_timing_covers_all_readings(self):
        self.add_data()
        before = self.catalog.read_bytes()
        report = self.report().stdout
        self.assertEqual(self.catalog.read_bytes(), before)
        self.assertIn("  photos: 2  in a library that reads text: 2\n", report)
        self.assertIn("  read: 1  queued: 1  failed: 0\n", report)
        self.assertIn(
            """== readings
  readings: 4  of live photos: 2
  models: {'older': 1, 'newer': 1}
  finish: {'stop': 1, 'length': 1}
  kinds: {'form': 1, 'screen': 1}
  form: stored fields 2, passed 1/2 (50.0%)
  why not passed (a field can have several): {'one': 1, 'two': 1}
  corrections: 1  changes: 1
""",
            report,
        )
        self.assertNotIn("合成值", report)
        self.assertIn("  gaps: 1, median 60 s, p90 60 s\n  2026-01-01: 1 read\n  2026-01-02: 3 read\n", report)

    def test_field_and_check_columns_are_not_kept_until_the_report_ends(self):
        self.add_data()
        with contextlib.closing(sqlite3.connect(self.catalog)) as db, db:
            db.executemany(
                "INSERT INTO texts VALUES (?,?,?,?,?,?,?)",
                [
                    (f"retired-{index}", "fixture", "form", "stop", "{}" * 100, "{}" * 100, "2026-01-02T00:00:20Z")
                    for index in range(45)
                ],
            )
            # Exercise both skipped and processed JSON columns, including the last row.
            for index in range(45):
                key = f"active-{index}"
                db.execute("INSERT INTO objects VALUES (?, 'image/jpeg')", (key,))
                db.execute("INSERT INTO assets VALUES (?, 'lib', 'image.jpg', NULL)", (key,))
                db.execute("INSERT INTO texts VALUES (?, 'fixture', 'form', 'stop', ?, '{}', ?)",
                           (key, '{"field":"synthetic"}', "2026-01-02T00:00:20Z"))
        before = self.catalog.read_bytes()
        result = self.report(check=False, measure_retention=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("  readings: 94  of live photos: 47", result.stdout)
        self.assertIn("  form: stored fields 47, passed 1/47", result.stdout)
        self.assertEqual(self.catalog.read_bytes(), before)

    def test_empty_catalog_does_not_invent_statistics(self):
        report = self.report().stdout
        self.assertIn("  readings: 0  of live photos: 0\n  models: {}\n  finish: {}\n  kinds: {}\n", report)
        self.assertNotIn("  gaps:", report)

    def test_live_malformed_fields_still_fail(self):
        self.add_data()
        with contextlib.closing(sqlite3.connect(self.catalog)) as db, db:
            db.execute("UPDATE texts SET fields = 'not JSON' WHERE object_id = 'a'")
        result = self.report(check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("JSONDecodeError", result.stderr)
        # The summary covers all rows even when the first row is malformed.
        self.assertIn("  readings: 4  of live photos: 2\n  models: {'older': 1, 'newer': 1}\n"
                      "  finish: {'stop': 1, 'length': 1}\n  kinds: {'form': 1, 'screen': 1}\n", result.stdout)
        self.assertNotIn("stored fields", result.stdout)
        self.assertNotIn("time between stored", result.stdout)


if __name__ == "__main__":
    unittest.main()
