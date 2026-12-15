"""Exercise the packaged vector-index start command on disposable state only."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

START = Path(__file__).resolve().parents[1] / "deploy/qdrant/start.sh"


class VectorStartTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "instance state"
        self.release = self.root / "release"
        self.stamp = self.state / "qdrant-version"
        self.count = self.state / "failed-starts"
        self.started = self.root / "started"
        self.bin = self.root / "bin"
        self.state.mkdir()
        self.bin.mkdir()
        (self.release / "vectors").mkdir(parents=True)
        self.stub(self.release / "vectors/qdrant", r'''
if [[ $1 == --version ]]; then
    echo "qdrant $VERSION"
    exit 0
fi
printf '%s\n' "$@" >"$STARTED"
exit "$CHILD"
''')
        # The faults below go by how start.sh calls each command: the file it
        # reads is cat's last argument. A read by redirection would pass them by.
        self.stub(self.bin / "find", r'''
if [[ $FAULT == list ]]; then echo storage; exit 40; fi
command -p find "$@"
''')
        self.stub(self.bin / "cat", r'''
case "$FAULT:${!#}" in
  stamp:*/qdrant-version) exit 41 ;;
  counter:*/failed-starts) exit 42 ;;
  partial:*/failed-starts) printf 1; exit 43 ;;
esac
command -p cat "$@"
''')
        self.stub(self.bin / "sort", r'''
case "$FAULT" in
  compare) exit 44 ;;
  partial-compare) head -n 1; exit 45 ;;
esac
command -p sort "$@"
''')
        self.markers = [self.state / name for name in ("storage/index", "tmp/work", "snapshots/copy", ".qdrant-initialized")]
        (self.state / "other").write_bytes(b"keep")

    def stub(self, path, body):
        path.write_text("#!/bin/bash\nset -eu\n" + body)
        path.chmod(0o755)

    def populate(self, written="1.20.10", failed=None):
        for path in self.markers:
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"index bytes")
        if written is not None:
            self.stamp.write_text(written + "\n")
        if failed is not None:
            self.count.write_text(failed + "\n")

    def run_start(self, version="1.20.10", fault="", child=0):
        result = subprocess.run(
            ["bash", START, self.state, self.release],
            env={"PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}", "VERSION": version,
                 "STARTED": str(self.started), "FAULT": fault, "CHILD": str(child)},
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual((self.state / "other").read_bytes(), b"keep")
        return result

    def assert_stopped(self, fault):
        before = {f: f.read_bytes() for f in self.state.rglob("*") if f.is_file()}
        result = self.run_start(fault=fault)
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.started.exists())
        self.assertEqual({f: f.read_bytes() for f in self.state.rglob("*") if f.is_file()}, before)

    def assert_started(self, kept, count=1):
        result = self.run_start()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.started.read_text().splitlines(),
                         ["--config-path", str(self.release / "vectors/config.yaml"), "--disable-telemetry"])
        self.assertEqual(self.stamp.read_text(), "1.20.10\n")
        self.assertEqual(self.count.read_text(), f"{count}\n")
        for path in self.markers:
            self.assertEqual(path.exists(), kept, path)
            if kept:
                self.assertEqual(path.read_bytes(), b"index bytes")

    def test_partial_directory_listing_is_not_a_missing_stamp(self):
        self.populate()
        self.assert_stopped("list")
        self.assert_started(kept=True)

    def test_unavailable_storage_is_not_an_unversioned_index(self):
        self.populate(written=None, failed="1")
        storage = self.state / "storage"
        self.markers[0].unlink()
        storage.rmdir()
        storage.symlink_to("offline", target_is_directory=True)
        self.assert_stopped("")
        self.assertTrue(storage.is_symlink())
        self.stamp.write_text("1.19.9\n")
        self.assert_stopped("")
        self.assertTrue(storage.is_symlink())

    def test_unreadable_stamp_cannot_be_treated_as_another_minor(self):
        self.populate()
        self.assert_stopped("stamp")
        self.assert_started(kept=True)

    def test_failed_comparison_cannot_be_treated_as_a_downgrade(self):
        self.populate("1.20.9")
        self.assert_stopped("compare")
        self.assert_started(kept=True)

    def test_comparison_output_before_failure_is_not_a_verdict(self):
        self.populate("1.20.9")
        self.assert_stopped("partial-compare")
        self.assert_started(kept=True)

    def test_failed_counter_read_does_not_forget_the_previous_failure(self):
        self.populate(failed="1")
        self.assert_stopped("counter")
        self.assert_started(kept=True, count=2)

    def test_partial_counter_read_cannot_trigger_recovery(self):
        self.populate(failed="1")
        self.assert_stopped("partial")
        self.assert_started(kept=True, count=2)

    def test_damaged_stamp_rebuilds_instead_of_stopping_every_start(self):
        for stamp in (b"", b"\n", b"\0" * 8, b"1.20", b"1.2x.7\n", b"1.019.1\n", b"1.2\0000.10\n", b"1.20.10\n\n"):
            with self.subTest(stamp=stamp):
                self.populate(failed="1")
                self.stamp.write_bytes(stamp)
                self.assert_started(kept=False)

    def test_malformed_counter_is_not_evidence_of_two_starts(self):
        for count in ("invalid", "2\0", "2\n", "02", "08", "3", "123456789123456789123456789"):
            with self.subTest(count=count):
                self.populate(failed=count)
                self.assert_started(kept=True)

    def test_fresh_instance_and_known_rebuild_cases(self):
        self.assert_started(kept=False)
        for previous in ("1.20.11", "1.19.9", "2.0.0"):
            with self.subTest(previous=previous):
                self.populate(previous, failed="0")
                self.assert_started(kept=False)

    def test_stale_stamp_does_not_block_an_empty_instance(self):
        self.stamp.write_text("incomplete")
        self.assert_started(kept=False)

    def test_unversioned_storage_still_rebuilds(self):
        self.populate(written=None)
        self.assert_started(kept=False)

    def test_two_real_launch_failures_rebuild_on_the_third_start(self):
        self.populate()
        for attempt in (1, 2):
            self.assertEqual(self.run_start(child=17).returncode, 17)
            self.assertEqual(self.count.read_text(), f"{attempt}\n")
            self.assertEqual(self.markers[0].read_bytes(), b"index bytes")
        self.assert_started(kept=False)
