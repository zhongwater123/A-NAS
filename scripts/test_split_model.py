"""Exercise the real shell entry point with tiny fixtures and a deterministic splitter."""

import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("split-model.sh")
PREFIX = "stand-in"
NAMES = [f"{PREFIX}-{number:05d}-of-00002.gguf" for number in (1, 2)]
DATA = [b"first synthetic part\n", b"second synthetic part\n"]


def digest(data):
    return hashlib.sha256(data).hexdigest()


class SplitModelTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.repo = self.root / "repo"
        self.work = self.root / "work"
        self.bin = self.root / "bin"
        self.content = self.root / "content"
        for folder in (self.repo / "scripts", self.repo / "deploy/llama", self.work, self.bin):
            folder.mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.repo / "scripts/split-model.sh")
        (self.repo / "scripts/lib").mkdir()
        shutil.copyfile(SCRIPT.parent / "lib/content.sh", self.repo / "scripts/lib/content.sh")
        model = b"stand-in unsplit model (not real GGUF data)"
        self.original = {"file": f"{PREFIX}.gguf", "sizeBytes": len(model), "sha256": digest(model)}
        self.manifest = self.root / "model.json"
        self.manifest.write_text(json.dumps(self.original) + "\n")
        self.manifest.chmod(0o640)
        self.models = self.content / "models" / digest(model)
        self.models.mkdir(parents=True)
        (self.models / f"{PREFIX}.gguf").write_bytes(model)

        buf = io.BytesIO()
        splitter = b'''#!/usr/bin/env bash
set -eu
if [[ "$FAULT" == missing ]]; then
    echo one >"$5-00001-of-00003.gguf"
    echo three >"$5-00003-of-00003.gguf"
    exit 0
fi
if [[ "$FAULT" == empty ]]; then
    echo one >"$5-00001-of-00002.gguf"
    : >"$5-00002-of-00002.gguf"
    exit 0
fi
printf 'first synthetic part\n' >"$5-00001-of-00002.gguf"
printf 'second synthetic part\n' >"$5-00002-of-00002.gguf"
'''
        with tarfile.open(fileobj=buf, mode="w:gz") as archive:
            entry = tarfile.TarInfo("llama-stand-in/llama-gguf-split")
            entry.size, entry.mode = len(splitter), 0o755
            archive.addfile(entry, io.BytesIO(splitter))
        archive_bytes = buf.getvalue()
        binary = {
            "directory": "llama-stand-in", "file": "llama-stand-in.tar.gz",
            "sizeBytes": len(archive_bytes), "sha256": digest(archive_bytes), "version": "synthetic",
        }
        (self.repo / "deploy/llama/llama.json").write_text(json.dumps(binary))
        binary_dir = self.content / "llama" / binary["sha256"]
        binary_dir.mkdir(parents=True)
        (binary_dir / binary["file"]).write_bytes(archive_bytes)
        self.log = self.root / "copy.log"

        self.shim("cp", r'''case "${!#}" in
  *-00001-of-00002.gguf) printf 'part1\n' >>"$COPY_LOG" ;;
  *-00002-of-00002.gguf)
    printf 'part2\n' >>"$COPY_LOG"
    case "$FAULT" in
      copy) printf 'partial' >"${!#}"; exit 23 ;;
      corrupt) printf 'same sized bad byte!\n\n' >"${!#}"; exit 0 ;;
      edit) printf '{"operatorEdit":true}\n' >"$MANIFEST" ;;
    esac ;;
esac
exec /usr/bin/cp "$@"''')
        self.shim("mv", r'''if [[ "$FAULT" == manifest && "${!#}" == "$MANIFEST" ]]; then exit 29; fi
exec /usr/bin/mv "$@"''')
        self.shim("sha256sum", r'''if [[ "$FAULT" == hash && $# == 1 && "$1" == */work/*/parts/* ]] ||
   [[ "$FAULT" == hash && $# == 0 && -e /proc/self/fd/0 &&
      "$(readlink /proc/self/fd/0)" == */work/*/parts/* ]]; then
  exit 37
fi
exec /usr/bin/sha256sum "$@"''')

    def shim(self, name, body):
        target = self.bin / name
        target.write_text("#!/usr/bin/env bash\nset -eu\n" + body + "\n")
        target.chmod(0o755)

    def run_split(self, fault=""):
        return subprocess.run(
            ["bash", str(self.repo / "scripts/split-model.sh"), str(self.manifest), str(self.content)],
            capture_output=True, text=True, timeout=8, env={
                **os.environ, "PATH": str(self.bin) + ":" + os.environ["PATH"],
                "ANAS_CONTENT_WORK": str(self.work), "COPY_LOG": str(self.log),
                "MANIFEST": str(self.manifest), "FAULT": fault,
            },
        )

    def parts(self):
        return [
            {"file": name, "sizeBytes": len(data), "sha256": digest(data)}
            for name, data in zip(NAMES, DATA, strict=True)
        ]

    def clean(self):
        self.assertEqual(list(self.work.iterdir()), [])
        self.assertEqual(list(self.root.glob(".split-model-manifest.*")), [])
        self.assertEqual(list(self.models.glob(".split-model.*")), [])

    def test_missing_or_empty_parts_never_reach_the_store(self):
        old = self.manifest.read_bytes()
        for fault in ("missing", "empty"):
            with self.subTest(fault=fault):
                self.assertNotEqual(self.run_split(fault).returncode, 0)
                self.assertEqual(self.manifest.read_bytes(), old)
                self.assertFalse(self.log.exists())
                self.clean()

    def test_failed_manifest_query_does_not_overwrite_existing_pins(self):
        pins = {**self.original, "parts": list(reversed(self.parts()))}
        self.manifest.write_text(json.dumps(pins))
        self.shim("jq", 'if [[ "$*" == *has* ]]; then exit 5; fi\nexec /usr/bin/jq "$@"')
        self.assertNotEqual(self.run_split().returncode, 0)
        self.assertEqual(json.loads(self.manifest.read_text()), pins)
        self.assertFalse(self.log.exists())

    def test_existing_pin_check_fails_if_manifest_changes_during_copy(self):
        self.manifest.write_text(json.dumps({**self.original, "parts": self.parts()}))
        result = self.run_split("edit")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.manifest.read_text()), {"operatorEdit": True})

    def test_incomplete_copy_leaves_no_pins_and_retry_reuses_first(self):
        old = self.manifest.read_bytes()
        result = self.run_split("copy")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.manifest.read_bytes(), old)
        self.assertEqual((self.models / NAMES[0]).read_bytes(), DATA[0])
        self.assertFalse((self.models / NAMES[1]).exists())
        self.clean()
        result = self.run_split()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log.read_text().splitlines(), ["part1", "part2", "part2"])
        self.assertEqual(json.loads(self.manifest.read_text())["parts"], self.parts())
        self.assertEqual(self.manifest.stat().st_mode & 0o777, 0o640)
        self.assertEqual(result.stdout, "".join(
            f"{part['file']} {part['sizeBytes']} {part['sha256']}\n" for part in self.parts()
        ))
        self.assertEqual([(self.models / name).read_bytes() for name in NAMES], DATA)
        self.clean()

    def test_mismatching_copy_is_not_exposed(self):
        result = self.run_split("corrupt")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("copy does not match split part", result.stderr)
        self.assertFalse((self.models / NAMES[1]).exists())
        self.assertEqual(json.loads(self.manifest.read_text()), self.original)
        self.clean()

    def test_manifest_rename_failure_retains_complete_parts(self):
        result = self.run_split("manifest")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.manifest.read_text()), self.original)
        self.assertEqual([(self.models / name).read_bytes() for name in NAMES], DATA)
        result = self.run_split()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log.read_text().splitlines(), ["part1", "part2"])
        self.clean()

    def test_existing_pins_are_checked_before_any_copy(self):
        pins = {**self.original, "parts": self.parts()}
        self.manifest.write_text(json.dumps(pins))
        inode = self.manifest.stat().st_ino
        self.assertEqual(self.run_split().returncode, 0)
        self.assertEqual(self.manifest.stat().st_ino, inode)
        self.assertEqual(json.loads(self.manifest.read_text()), pins)
        pins["parts"].reverse()
        self.manifest.write_text(json.dumps(pins))
        with self.log.open("w"):
            pass
        result = self.run_split()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("parts differ", result.stderr)
        self.assertEqual(self.log.read_text(), "")
        self.assertEqual(json.loads(self.manifest.read_text()), pins)
        self.clean()

    def test_hash_failure_and_changed_manifest_never_replace_pins(self):
        result = self.run_split("hash")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.manifest.read_text()), self.original)
        self.assertFalse(self.log.exists())
        result = self.run_split("edit")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("changed while splitting", result.stderr)
        self.assertEqual(json.loads(self.manifest.read_text()), {"operatorEdit": True})
        self.clean()

    def test_directory_target_does_not_nest_a_part(self):
        directory = self.models / NAMES[1]
        directory.mkdir()
        result = self.run_split()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual(json.loads(self.manifest.read_text()), self.original)
        self.clean()
