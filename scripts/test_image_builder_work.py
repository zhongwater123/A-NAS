"""Test the image builder's work-file readiness using only disposable flat files."""

import os
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SOURCE = Path(__file__).with_name("image-builder.sh")
IMAGE_TEST = Path(__file__).with_name("image-test.sh")
FORMATTED = "fixture format complete\n"


class ImageBuilderWorkTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.work = self.root / "nested path" / "build.img"
        self.log = self.root / "calls"
        (self.root / "bin").mkdir()
        self.stub(
            "docker",
            r'''
case "$1" in
  image)
    [[ "$2" == inspect ]]
    exit "$IMAGE_STATUS"
    ;;
  build)
    printf 'build\n' >>"$CALLS"
    cat >/dev/null
    exit "$BUILD_STATUS"
    ;;
  run)
    [[ "$2" == --rm && "$3" == -v && "$4" == *:/store && "$6" == bash && "$7" == -c ]]
    store=${4%:/store}
    # Execute the original nested command with only the container mount rebased.
    command=${8//\/store\//\$FIXTURE_STORE\/}
    shift 8
    FIXTURE_STORE=$store bash -c "$command" "$@"
    ;;
  *) exit 91 ;;
esac
''',
        )
        self.stub(
            "truncate",
            r'''
[[ "$1" == -s && "$2" == 40G ]]
printf 'truncate\n' >>"$CALLS"
: >"$3"
''',
        )
        self.stub(
            "mkfs.ext4",
            r'''
[[ "$1" == -q ]]
printf 'format\n' >>"$CALLS"
if ((FORMAT_STATUS != 0)); then
  printf 'fixture format incomplete\n' >"$2"
  exit "$FORMAT_STATUS"
fi
if [[ -n "$PARALLEL" ]]; then
  printf '%s\n' "$FIXTURE_STORE" >"$READY/$PARALLEL"
  for ((i=0; i<500; i++)); do
    [[ -s "$READY/first" && -s "$READY/second" ]] && break
    sleep 0.01
  done
  [[ -s "$READY/first" && -s "$READY/second" ]]
  printf '%s\n' "$PARALLEL" >"$2"
else
  printf 'fixture format complete\n' >"$2"
fi
if [[ -n "$CONCURRENT_WORK" ]]; then
  printf 'other initializer\n' >"$CONCURRENT_WORK"
fi
''',
        )

    def stub(self, name, body):
        target = self.root / "bin" / name
        target.write_text(f"#!/usr/bin/env bash\nset -eu\n{body}")
        target.chmod(0o755)

    def prepare(self, *, image=0, build=0, mkfs=0, concurrent=False, parallel="", dispatch=False):
        env = {
            **os.environ,
            "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "CALLS": str(self.log),
            "IMAGE_STATUS": str(image),
            "BUILD_STATUS": str(build),
            "FORMAT_STATUS": str(mkfs),
            "CONCURRENT_WORK": str(self.work) if concurrent else "",
            "PARALLEL": parallel,
            "READY": str(self.root / "ready"),
            "CALLER_EXIT": str(self.root / f"exit-{parallel}"),
        }
        setup = """. "$1"; trap 'echo preserved > "$CALLER_EXIT"' EXIT; """
        if dispatch:
            source = IMAGE_TEST
            env["IMAGE_TEST_DIR"] = str(self.work.parent)
            command = setup + "step_build() { echo step-build; }; step_vm() { echo step-vm; }; run_steps"
        else:
            source = SOURCE
            command = setup + 'image_builder_start "$2" && echo prospective-build'
        return subprocess.run(
            ["bash", "-euo", "pipefail", "-c", command, "fixture", source, self.work],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
            env=env,
        )

    def test_busy_work_image_never_reaches_docker(self):
        self.work.parent.mkdir()
        self.work.write_text(FORMATTED)
        command = """
. "$1"
image_builder_work=$2
docker() { echo unexpected; }
exec 7<"$2"
flock -n 7
image_builder_run -- true
"""
        result = subprocess.run(
            ["bash", "-euo", "pipefail", "-c", command, "fixture", SOURCE, self.work],
            capture_output=True, text=True, timeout=5, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already in use", result.stderr)
        self.assertEqual(result.stdout, "")

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def assert_no_staging(self):
        self.assertEqual(list(self.work.parent.glob(".image-work.*")), [])

    def test_failed_format_does_not_publish_and_can_be_retried(self):
        failed = self.prepare(mkfs=73)
        self.assertEqual(failed.returncode, 73, failed.stderr)
        self.assertNotIn("prospective-build", failed.stdout)
        published_on_failure = self.work.exists()
        self.assert_no_staging()

        retried = self.prepare()
        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertIn("prospective-build", retried.stdout)
        self.assertEqual(
            (published_on_failure, self.work.read_text(), self.calls()),
            (False, FORMATTED, ["truncate", "format", "truncate", "format"]),
        )
        self.assert_no_staging()
        self.assertEqual((self.root / "exit-").read_text(), "preserved\n")

    def test_stage_of_a_killed_initializer_is_removed(self):
        self.work.parent.mkdir()
        ended = subprocess.Popen(["true"])
        ended.wait()
        running = self.work.parent / f".image-work.{os.getpid()}.abcdef"
        for stage in self.work.parent / f".image-work.{ended.pid}.abcdef", running:
            stage.mkdir()
            (stage / ".a-nas-stage").touch()
            (stage / "work.img").write_text("half formatted")
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.work.read_text(), FORMATTED)
        self.assertEqual(list(self.work.parent.glob(".image-work.*")), [running])

    def test_existing_work_file_is_reused_without_formatting(self):
        self.work.parent.mkdir()
        self.work.write_text("existing build cache")
        first = self.prepare(mkfs=73)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.work.read_text(), "existing build cache")
        self.assertEqual(self.calls(), [])

    def test_failed_container_build_stops_even_when_the_helper_is_conditional(self):
        for name in ("build.img", "build directory"):
            with self.subTest(name=name):
                self.work = self.work.parent / name
                self.log.unlink(missing_ok=True)
                result = self.prepare(image=1, build=71)
                self.assertEqual(result.returncode, 71, result.stderr)
                self.assertNotIn("prospective-build", result.stdout)
                self.assertFalse(self.work.parent.exists())
                self.assertEqual(self.calls(), ["build"])

    def test_no_clobber_if_another_initializer_finished_first(self):
        result = self.prepare(concurrent=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.work.read_text(), "other initializer\n")
        self.assertEqual(self.calls(), ["truncate", "format"])
        self.assert_no_staging()

    def test_concurrent_winner_is_reused_even_if_no_clobber_returns_nonzero(self):
        self.stub("mv", "exit 1\n")
        result = self.prepare(concurrent=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.work.read_text(), "other initializer\n")
        self.assert_no_staging()

    def test_default_image_test_dispatch_stops_when_initialization_fails(self):
        for kwargs, status in (({"image": 1, "build": 71}, 71), ({"mkfs": 73}, 73)):
            with self.subTest(status=status):
                self.work = self.root / str(status) / "build.img"
                result = self.prepare(dispatch=True, **kwargs)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertNotIn("step-build", result.stdout)
                self.assertNotIn("step-vm", result.stdout)

    def test_default_image_test_dispatch_keeps_build_and_vm_order(self):
        result = self.prepare(dispatch=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["step-build", "step-vm"])

    def test_parallel_initializers_use_separate_staging(self):
        ready = self.root / "ready"
        ready.mkdir()
        with ThreadPoolExecutor(max_workers=2) as pool:
            calls = [pool.submit(self.prepare, parallel=tag) for tag in ("first", "second")]
            for call in calls:
                result = call.result(timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual((ready / "first").read_text(), (ready / "second").read_text())
        self.assertIn(self.work.read_text(), ("first\n", "second\n"))
        self.assertCountEqual(self.calls(), ["truncate", "format", "truncate", "format"])
        self.assert_no_staging()

    def test_failed_publish_cleans_staging_and_does_not_advertise_work(self):
        self.stub("mv", "exit 78\n")
        failed = self.prepare()
        self.assertEqual(failed.returncode, 78, failed.stderr)
        self.assertFalse(self.work.exists())
        self.assertEqual(self.calls(), ["truncate", "format"])
        self.assert_no_staging()

    def test_directory_workspace_is_still_created_without_formatting(self):
        self.work = self.root / "a directory"
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.work.is_dir())
        self.assertEqual(self.calls(), [])
