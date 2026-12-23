"""Runtime build evidence, through all three scripts' cached-build entrypoints."""

import hashlib
import json
import os
import shlex
import shutil
import stat
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
TARGET_PYTHON = subprocess.check_output(
    ["bash", "-c", '. "$1"; printf %s "$TARGET_PYTHON"', "-", SCRIPTS / "lib/content.sh"], text=True
)
KINDS = ("ai", "search", "videocut-music")
TARBALL = b"synthetic runtime"
WHEELS = {"madmom-0-cp313-cp313-linux_x86_64.whl": b"one", "natten-0-cp313-cp313-linux_x86_64.whl": b"two"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


class CachedRuntime:
    def __init__(self, root, kind):
        self.root = root
        self.kind = kind
        self.script = root / "scripts" / f"build-{kind}-runtime.sh"
        self.manifest = root / "build" / f"{kind}-runtime.json"
        self.bin = root / "bin"
        self.bin.mkdir(parents=True)
        for name in (f"build-{kind}-runtime.sh", "lib/python-runtime.sh", "lib/content.sh"):
            path = root / "scripts" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(SCRIPTS / name, path)

        self.put("ai/requirements-dev.txt", b"uv==0.0.0\n")
        lock = b"# synthetic lock\n"
        identity = lock + f"python={TARGET_PYTHON}\n".encode()
        if kind == "ai":
            self.put("ai/requirements.txt", lock)
            self.put("ai/requirements.excludes", b"")
        elif kind == "search":
            archive = b"synthetic search source"
            archive_sha = sha(archive)
            self.put("deploy/search/requirements.txt", lock)
            self.put(
                "deploy/search/searxng.json",
                json.dumps(
                    {
                        "commit": "a" * 40,
                        "version": "2026.12.01+aaaaaaa",
                        "source": "https://example.invalid/search",
                        "sizeBytes": len(archive),
                        "sha256": archive_sha,
                    }
                ).encode(),
            )
            self.put(f"build/search-source/{archive_sha}/searxng.tar.gz", archive)
            identity += f"searxng={archive_sha}\n".encode()
        else:
            packages = []
            for name in ("natten", "madmom"):
                file = f"{name}.tar.gz"
                archive = f"synthetic {name} source".encode()
                self.put(f"build/videocut-music-sources/{file}", archive)
                packages.append(
                    {
                        "name": name,
                        "source": "https://example.invalid/music",
                        "file": file,
                        "sizeBytes": len(archive),
                        "sha256": sha(archive),
                    }
                )
            patch = b"synthetic natten patch"
            self.put("deploy/videocut-music/natten.patch", patch)
            packages[0] |= {"patch": "natten.patch", "patchSha256": sha(patch)}
            sources = json.dumps({"packages": packages}).encode()
            self.put("deploy/videocut-music/requirements.txt", lock)
            self.put("deploy/videocut-music/sources.json", sources)
            identity = lock + sources + f"python={TARGET_PYTHON}\n".encode()
        self.id = sha(identity)[:16]
        self.tarball = self.put(f"build/{kind}-runtime/{self.id}.tar.gz", TARBALL)
        self.wheel_dir = self.tarball.with_name(f"{self.id}.wheels")
        if kind == "videocut-music":
            for name, data in WHEELS.items():
                self.put(self.wheel_dir.relative_to(root) / name, data)

        self.stub("uv", '[[ "$*" == --version ]] || exit 96\necho "uv 0.0.0"')
        self.stub("docker", f'[[ "$1 $2 $4" == "run --rm python3" ]] || exit 97\necho "{TARGET_PYTHON}"')
        self.stub("curl", 'echo "unexpected curl" >&2\nexit 98')
        self.environment = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "LC_ALL": "C",
            "TEST_TARBALL": str(self.tarball),
            "TEST_MANIFEST": str(self.manifest),
        }

    def put(self, path, data):
        path = self.root / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def stub(self, name, body):
        target = self.bin / name
        target.write_text(f"#!/bin/bash\n{body}\n", encoding="utf-8")
        target.chmod(0o755)

    def wrapper(self, name, body):
        real = shlex.quote(shutil.which(name))
        self.stub(name, f'real={real}\n{body}\nexec "$real" "$@"')

    def command(self, mask):
        return ["bash", "-c", 'umask "$1"; exec bash "$2"', "runtime-test", mask, str(self.script)]

    def run(self, mask="022", **environment):
        return subprocess.run(
            self.command(mask),
            cwd=self.root,
            env={**self.environment, **environment},
            capture_output=True,
            timeout=10,
            check=False,
        )

    def expected_bytes(self):
        data = {
            "id": self.id,
            "python": TARGET_PYTHON,
            "file": self.tarball.name,
            "sizeBytes": len(TARBALL),
            "sha256": sha(TARBALL),
        }
        if self.kind == "videocut-music":
            data["builtWheels"] = [{"file": name, "sha256": sha(content)} for name, content in sorted(WHEELS.items())]
            return (json.dumps(data, indent=2) + "\n").encode()
        return (json.dumps(data, separators=(",", ":")) + "\n").encode()


class RuntimeManifestTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def runtime(self, kind):
        return CachedRuntime(Path(tempfile.mkdtemp(prefix=f"{kind} ", dir=self.root)), kind)

    def assert_success(self, fixture, *, mask="022"):
        ran = fixture.run(mask=mask)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(ran.stderr, b"")
        self.assertEqual(ran.stdout, fixture.expected_bytes())
        self.assertEqual(fixture.manifest.read_bytes(), ran.stdout)
        self.assert_clean(fixture)

    def assert_clean(self, fixture):
        entries = sorted(item.name for item in fixture.manifest.parent.iterdir())
        self.assertFalse(
            any(name.startswith(".runtime-manifest.") or name.endswith(".json.partial") for name in entries)
        )
        self.assertEqual(fixture.tarball.read_bytes(), TARBALL)

    def assert_failure(self, fixture, *, previous=None, diagnostic=None):
        ran = fixture.run()
        self.assertNotEqual(ran.returncode, 0, ran.stdout)
        self.assertEqual(ran.stdout, b"")
        if diagnostic is not None:
            self.assertIn(diagnostic, ran.stderr)
        if previous is None:
            self.assertFalse(fixture.manifest.exists())
        else:
            self.assertEqual(fixture.manifest.read_bytes(), previous)
        self.assert_clean(fixture)

    def test_successful_output_and_regular_file_modes_unchanged(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                fixture = self.runtime(kind)
                self.assert_success(fixture, mask="027")
                self.assertEqual(stat.S_IMODE(fixture.manifest.stat().st_mode), 0o640)
                fixture.manifest.chmod(0o600)
                self.assert_success(fixture, mask="022")
                expected = 0o644 if kind == "videocut-music" else 0o600
                self.assertEqual(stat.S_IMODE(fixture.manifest.stat().st_mode), expected)

    @unittest.skipIf(os.geteuid() == 0, "root can write a read-only file")
    def test_existing_read_only_ai_and_search_manifests_are_not_replaced(self):
        for kind in ("ai", "search"):
            with self.subTest(kind=kind):
                fixture = self.runtime(kind)
                self.assert_success(fixture)
                fixture.manifest.chmod(0o400)
                self.assert_failure(fixture, previous=fixture.expected_bytes())
                self.assertEqual(stat.S_IMODE(fixture.manifest.stat().st_mode), 0o400)

    def test_failed_tarball_metadata_never_publishes_even_after_output(self):
        for kind in KINDS:
            for tool in ("stat", "sha256sum"):
                for previous in (False, True):
                    for partial in (False, True):
                        with self.subTest(kind=kind, tool=tool, previous=previous, partial=partial):
                            fixture = self.runtime(kind)
                            if previous:
                                self.assert_success(fixture)
                            prefix = '"$real" "$@"' if partial else ':'
                            fixture.wrapper(
                                tool,
                                f"""
if [[ "$*" == *"$TEST_TARBALL"* || /dev/stdin -ef "$TEST_TARBALL" ]]; then
  {prefix}
  echo "synthetic metadata failure" >&2
  exit 43
fi
""",
                            )
                            self.assert_failure(
                                fixture,
                                previous=fixture.expected_bytes() if previous else None,
                                diagnostic=b"synthetic metadata failure",
                            )

    def test_partial_json_or_failed_placement_keeps_last_complete_output(self):
        for kind in KINDS:
            for tool in ("jq", "mv"):
                for previous in (False, True):
                    with self.subTest(kind=kind, tool=tool, previous=previous):
                        fixture = self.runtime(kind)
                        if previous:
                            self.assert_success(fixture)
                        if tool == "jq":
                            condition = '''"$*" == *'$sizeBytes'*'''
                        else:
                            condition = '''"${@: -1}" == "$TEST_MANIFEST"'''
                        prefix = "printf '{'" if tool == "jq" else ":"
                        fixture.wrapper(
                            tool,
                            f"""
if [[ {condition} ]]; then
  {prefix}
  echo "synthetic manifest publication failure" >&2
  exit 44
fi
""",
                        )
                        self.assert_failure(
                            fixture,
                            previous=fixture.expected_bytes() if previous else None,
                            diagnostic=b"synthetic manifest publication failure",
                        )

    def test_two_cold_builds_compile_only_once(self):
        fixture = self.runtime("ai")
        fixture.tarball.unlink()
        fixture.stub("docker", f"""
if [[ "$4" == python3 ]]; then echo "{TARGET_PYTHON}"; exit; fi
mkdir "$TEST_TARBALL.started" || exit 83
sleep 0.3
printf %s 'synthetic runtime' > "$TEST_TARBALL.partial"
""")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: fixture.run(), range(2)))
        for result in results:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, fixture.expected_bytes())
        self.assert_clean(fixture)

    def test_partial_source_list_does_not_replace_the_manifest(self):
        fixture = self.runtime("videocut-music")
        self.assert_success(fixture)
        fixture.wrapper("jq", 'if [[ "$*" == *"@tsv"* ]]; then "$real" "$@" | head -n1; exit 43; fi')
        self.assert_failure(fixture, previous=fixture.expected_bytes())

    def test_a_patch_other_than_the_pinned_one_fails_the_build(self):
        fixture = self.runtime("videocut-music")
        self.assert_success(fixture)
        fixture.put("deploy/videocut-music/natten.patch", b"another patch")
        self.assert_failure(fixture, previous=fixture.expected_bytes(), diagnostic=b"natten.patch: FAILED")

    def test_videocut_music_requires_successful_wheel_reads_as_before(self):
        for failed_wheels in ("missing", "incomplete", "read-failure"):
            with self.subTest(failed_wheels=failed_wheels):
                fixture = self.runtime("videocut-music")
                self.assert_success(fixture)
                if failed_wheels == "missing":
                    fixture.wheel_dir.rename(fixture.wheel_dir.with_name("temporarily-away"))
                elif failed_wheels == "incomplete":
                    (fixture.wheel_dir / next(iter(WHEELS))).unlink()
                else:
                    fixture.wrapper(
                        "sha256sum",
                        """
if [[ "$*" == *.whl* ]]; then
  echo "synthetic wheel read failure" >&2
  exit 45
fi
""",
                    )
                self.assert_failure(fixture, previous=fixture.expected_bytes())

    def test_directory_at_manifest_path_is_not_replaced_or_written_into(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                fixture = self.runtime(kind)
                fixture.manifest.mkdir()
                marker = fixture.manifest / "keep"
                marker.write_bytes(b"existing directory")
                ran = fixture.run()
                self.assertNotEqual(ran.returncode, 0, ran.stdout)
                self.assertEqual(ran.stdout, b"")
                self.assertEqual(list(fixture.manifest.iterdir()), [marker])
                self.assertEqual(marker.read_bytes(), b"existing directory")
                self.assert_clean(fixture)

    def test_readers_never_see_partial_json_while_a_rerun_is_rendering(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                fixture = self.runtime(kind)
                self.assert_success(fixture)
                ready = fixture.root / "json-started"
                resume = fixture.root / "json-resume"
                fixture.wrapper(
                    "jq",
                    r"""
if [[ ${TEST_PAUSE:-} == 1 && "$*" == *'$sizeBytes'* ]]; then
  rendered=$("$real" "$@") || exit
  printf '%s' "${rendered:0:2}"
  : > "$TEST_READY"
  for ((i=0; i<250; i++)); do
    if [[ -f $TEST_RESUME ]]; then
      printf '%s\n' "${rendered:2}"
      exit
    fi
    sleep 0.02
  done
  exit 46
fi
""",
                )
                environment = {
                    **fixture.environment,
                    "TEST_PAUSE": "1",
                    "TEST_READY": str(ready),
                    "TEST_RESUME": str(resume),
                }
                with subprocess.Popen(
                    fixture.command("022"),
                    cwd=fixture.root,
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                ) as pending:
                    try:
                        deadline = time.monotonic() + 5
                        while not ready.exists() and pending.poll() is None and time.monotonic() < deadline:
                            time.sleep(0.01)
                        self.assertTrue(ready.exists(), "first invocation reached JSON rendering")
                        self.assertEqual(fixture.manifest.read_bytes(), fixture.expected_bytes())
                        self.assert_success(fixture)
                    finally:
                        resume.touch()
                        stdout, stderr = pending.communicate(timeout=8)
                    self.assertEqual(pending.returncode, 0, stderr)
                    self.assertEqual(stdout, fixture.expected_bytes())
                    self.assertEqual(fixture.manifest.read_bytes(), stdout)
                    self.assert_clean(fixture)


if __name__ == "__main__":
    unittest.main()
