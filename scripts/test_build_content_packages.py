"""Pack disposable content with the real local builder, jq, tar, and dpkg-deb."""

import gzip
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

REPO = Path(__file__).resolve().parents[1]
SCORER = "deploy/models/qwen35-4b-aesthetic-scorer.json"
LLAMA = "deploy/llama/llama.json"


@unittest.skipUnless(
    all(shutil.which(command) for command in ("jq", "dpkg-deb", "tar")),
    "content package tests need Debian packaging tools",
)
class BuildContentPackagesTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(prefix="anas-content-test-")
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.repo = self.root / "checkout"
        self.out = self.root / "packages"
        self.content = self.root / "content"
        work = self.root / "work"
        for folder in (self.out, self.content, work):
            folder.mkdir()
        for path in ("scripts/build-content-packages.sh", "scripts/lib/content.sh", "scripts/lib/deb-metadata.sh"):
            self.copy(path)
        self.env = {
            "PATH": os.environ.get("PATH", os.defpath),
            "HOME": str(self.root),
            "TMPDIR": str(work),
            "ANAS_CONTENT_WORK": str(work),
            "SOURCE_DATE_EPOCH": "1",
        }

    def copy(self, path):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO / path, target)

    def write_pin(self, path, pin):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(pin), encoding="utf-8")

    def store_content(self, kind, filename, data):
        digest = hashlib.sha256(data).hexdigest()
        directory = self.content / kind / digest
        directory.mkdir(parents=True, exist_ok=True)
        (directory / filename).write_bytes(data)
        return {"sha256": digest, "sizeBytes": len(data), "file": filename}

    @staticmethod
    def bundle(members):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w") as archive:
            for name, contents in members.items():
                item = tarfile.TarInfo(f"fixture/{name}")
                item.size = len(contents)
                archive.addfile(item, io.BytesIO(contents))
        return data.getvalue()

    def scorer_bundle(self, members):
        pin = self.store_content("models", "fixture.tar", self.bundle({"model/head.pt": b"fixture model"}))
        self.write_pin(SCORER, {"name": "fixture", "directory": "fixture", "members": members, **pin})
        return pin["sha256"]

    def scorer_parts(self, broken):
        first = self.store_content("models", "one.gguf", b"first")
        second = self.store_content("models", "two.gguf", b"second")
        # Split pieces use the original model digest as their common store directory.
        sha = hashlib.sha256(b"combined model").hexdigest()
        directory = self.content / "models" / sha
        directory.mkdir()
        for piece in (first, second):
            shutil.copy2(self.content / "models" / piece["sha256"] / piece["file"], directory)
        self.write_pin(
            SCORER,
            {
                "name": "fixture",
                "sha256": sha,
                "parts": [first, "incomplete" if broken else second],
            },
        )
        return sha

    def llama_bundle(self, members):
        for manifest in sorted((REPO / "deploy/models").glob("*.json")):
            self.copy(manifest.relative_to(REPO))
        for path in (
            "ai/requirements.txt",
            "ai/assistant/runtime.json",
            "deploy/qdrant/qdrant.json",
            "deploy/search/requirements.txt",
            "deploy/search/searxng.json",
        ):
            self.copy(path)
        archive = self.bundle({
            "llama-server": b"test binary",
            "libfixture.so.1": b"test library",
            "not-selected": b"unneeded",
        })
        arch = gzip.compress(archive, mtime=0)
        pin = self.store_content("llama", "fixture.tar.gz", arch)
        self.write_pin(
            LLAMA,
            {
                "name": "fixture",
                "version": "1",
                "directory": "fixture",
                "binary": "llama-server",
                "members": members,
                "source": "fixture",
                "license": "fixture",
                **pin,
            },
        )
        # Pre-seed only the names checked by have() for other content roles;
        # they are not read, released, extracted, or installed.
        cached = subprocess.check_output(
            ["bash", "-c", 'set -euo pipefail; . "$1/scripts/lib/content.sh"; content_packages "$1"', "-", self.repo],
            env=self.env,
            text=True,
        )
        for name in cached.splitlines():
            if name.startswith("a-nas-llama-"):
                continue
            platform = "all" if name.startswith("a-nas-model-") else "amd64"
            (self.out / f"{name}_1_{platform}.deb").touch()
        return pin["sha256"]

    def build(self, *options):
        return subprocess.run(
            ["bash", self.repo / "scripts/build-content-packages.sh", *options, self.out, self.content],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=30,
        )

    def unpack(self, name):
        target = self.root / "unpacked" / name
        target.mkdir(parents=True)
        subprocess.run(["dpkg-deb", "-x", self.out / f"{name}.deb", target], env=self.env, check=True)
        return target

    def test_package_valid_model_bundle_extracts_named_members(self):
        sha = self.scorer_bundle(["model/head.pt"])
        result = self.build("--aesthetic-scorer-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        root = self.unpack(f"a-nas-model-fixture-{sha[:12]}_1_all")
        bundle = root / "opt/a-nas/models" / sha
        self.assertEqual((bundle / "model/head.pt").read_bytes(), b"fixture model")
        self.assertFalse((bundle / "fixture.tar").exists())

    def test_plain_model_accepts_absent_or_null_members(self):
        for fields in ({}, {"members": None}):
            with self.subTest(fields=fields):
                name = "null" if fields else "absent"
                payload = f"{name} model".encode()
                pin = self.store_content("models", "fixture.gguf", payload)
                self.write_pin(SCORER, {"name": name, **pin, **fields})
                result = self.build("--aesthetic-scorer-only")
                self.assertEqual(result.returncode, 0, result.stderr)
                sha = pin["sha256"]
                root = self.unpack(f"a-nas-model-{name}-{sha[:12]}_1_all")
                self.assertEqual((root / "opt/a-nas/models" / sha / "fixture.gguf").read_bytes(), payload)

    def test_invalid_bundle_members_fails_instead_of_packaging_the_whole_archive(self):
        invalid_lists = (
            42, [], [""], ["model/head.pt\rignored"], ["model/head.pt\nignored"], ["model/head.pt\x00"],
        )
        for index, invalid in enumerate(invalid_lists):
            with self.subTest(invalid=invalid):
                # The old builder could create an archive on this failure.
                # A later case must not accidentally hit that cached name.
                self.out = self.root / f"bad-model-{index}"
                self.out.mkdir()
                self.scorer_bundle(invalid)
                result = self.build("--aesthetic-scorer-only")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("cannot read model members", result.stderr)
                self.assertEqual(list(self.out.glob("*.deb")), [])

    def test_valid_split_model_keeps_part_order_and_bytes(self):
        sha = self.scorer_parts(broken=False)
        result = self.build("--aesthetic-scorer-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [f"a-nas-model-fixture-{sha[:12]}-part{number}" for number in (1, 2)]
        self.assertEqual(result.stdout.splitlines(), names)
        for name, file, payload in zip(names, ("one.gguf", "two.gguf"), (b"first", b"second"), strict=True):
            root = self.unpack(f"{name}_1_all")
            self.assertEqual((root / "opt/a-nas/models" / sha / file).read_bytes(), payload)

    def test_model_file_enumeration_failure_does_not_publish_first_part(self):
        self.scorer_parts(broken=True)
        result = self.build("--aesthetic-scorer-only")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot read model package list", result.stderr)
        self.assertEqual(list(self.out.glob("*.deb")), [])

    def test_missing_lock_does_not_build_an_empty_runtime_id(self):
        self.llama_bundle(["llama-server"])
        (self.repo / "ai/requirements.txt").unlink()
        previous = set(self.out.iterdir())
        result = self.build("--stand-in")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requirements.txt", result.stderr)
        self.assertEqual(set(self.out.iterdir()), previous)

    def test_valid_llama_bundle_keeps_only_named_members(self):
        sha = self.llama_bundle(["llama-server", "libfixture.so*"])
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        root = self.unpack(f"a-nas-llama-{sha[:12]}_1_amd64")
        target = root / ("opt/a-nas/llama/" + sha)
        self.assertEqual((target / "llama-server").read_bytes(), b"test binary")
        self.assertEqual((target / "libfixture.so.1").read_bytes(), b"test library")
        self.assertFalse((target / "not-selected").exists())

    def test_llama_members_fail_instead_of_extracting_everything(self):
        for index, invalid in enumerate((42, [])):
            with self.subTest(invalid=invalid):
                self.out = self.root / f"bad-llama-{index}"
                self.out.mkdir()
                sha = self.llama_bundle(invalid)
                result = self.build()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("cannot read llama.cpp member list", result.stderr)
                self.assertFalse((self.out / f"a-nas-llama-{sha[:12]}_1_amd64.deb").exists())
