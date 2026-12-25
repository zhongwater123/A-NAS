"""Test the image host's actual input selection without starting a builder or signer."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BASH = ["/bin/bash", "--noprofile", "--norc"]
BOUNDARY = 73


@unittest.skipUnless(shutil.which("jq", path=os.defpath), "requires jq")
class ImageInputsTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.trace = self.root / "builder-inputs"
        self.env = {"PATH": f"{self.root / 'bin'}:{os.defpath}", "LC_ALL": "C", "TRACE": str(self.trace),
                    "WORK": str(self.root / "work"), "TMPDIR": str(self.root)}
        self.tree = self.root / "src"
        for path in ("scripts/build-image.sh", "scripts/lib/content.sh", "scripts/lib/image-updates.sh",
                     "scripts/lib/stage.sh", "deploy/qdrant/qdrant.json", "deploy/llama/llama.json",
                     "deploy/search/searxng.json", "deploy/search/requirements.txt", "ai/requirements.txt",
                     "ai/assistant/runtime.json"):
            dest = self.tree / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / path, dest)
        shutil.copytree(REPO / "deploy/models", self.tree / "deploy/models")
        self.put("src/scripts/lib/signing.sh", "signs_without_passphrase() { return 0; }\n")
        self.put("src/scripts/apt-repository.sh", '[[ "$1" == signing-key ]] && echo mock\n')
        self.put("src/scripts/image-builder.sh", r"""
image_builder_start() { : >"$TRACE.start"; }
image_builder_run() {
  (cd "$inputs"; find base content product -type f | LC_ALL=C sort) >"$TRACE"
  return 73
}
""")
        self.put("bin/dpkg-deb", '#!/bin/bash\n[[ "$1" == --field ]] && cat -- "$2"\n').chmod(0o755)
        self.put("src/deploy/upstream/packages.json", '{"packages":[{"name":"fixture-upstream","version":"2"}]}')
        self.put("updates/x86-64/index/sequence", "1\n")
        self.previous = self.put("updates/x86-64/product/a-nas-product_1.raw", "previous")
        for package in ("a-nas-host", "a-nas-console", "a-nas-archive-keyring", "a-nas-docker-policy", "a-nas"):
            self.deb(package, "1")
        self.deb("fixture-upstream", "2")
        roles = subprocess.check_output(
            [*BASH, "-e", "-o", "pipefail", "-c", '. "$1/scripts/lib/content.sh"; content_roles "$1"',
             "fixture", self.tree],
            env=self.env, text=True, timeout=10,
        )
        self.expected_content = set()
        self.roles = {}
        for line in roles.splitlines():
            role, *packages = line.split()
            self.assertTrue(packages, role)
            self.roles[role] = packages
            for package in packages:
                self.expected_content.add(f"content/{role}/{self.deb(package, '1').name}")

    def put(self, path, data):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(data, encoding="utf-8")
        return target

    def deb(self, name, version):
        return self.put(f"repository/pool/{name}_{version}_all.deb", f"Package: {name}\nVersion: {version}\n")

    def run_image(self):
        self.trace.unlink(missing_ok=True)
        self.trace.with_suffix(".start").unlink(missing_ok=True)
        return subprocess.run(
            [*BASH, self.tree / "scripts/build-image.sh", self.root / "repository", "1", "2",
             self.root / "updates", self.root],
            env=self.env, text=True, capture_output=True, timeout=20, check=False,
        )

    def test_valid_inputs_keep_the_full_package_list(self):
        self.assertGreater(len(self.roles["model-ocr-model"]), 1)  # split model
        for empty in (False, True):
            with self.subTest(empty_upstream=empty):
                if empty:
                    self.put("src/deploy/upstream/packages.json", '{"packages":[]}')
                result = self.run_image()
                self.assertEqual(result.returncode, BOUNDARY, result.stderr)
                base = {f"base/{package}_1_all.deb" for package in (
                    "a-nas-host", "a-nas-console", "a-nas-archive-keyring", "a-nas-docker-policy"
                )}
                if not empty:
                    base.add("base/fixture-upstream_2_all.deb")
                self.assertEqual(set(self.trace.read_text().splitlines()),
                                 self.expected_content | base | {"product/a-nas.deb"})

    def assert_rejected(self, failure):
        result = self.run_image()
        observed = self.trace.read_text().splitlines() if self.trace.exists() else []
        self.assertNotEqual(result.returncode, BOUNDARY, (failure, result.stderr, observed))
        self.assertNotEqual(result.returncode, 0, failure)
        self.assertFalse(self.trace.exists(), failure)
        self.assertFalse(self.trace.with_suffix(".start").exists(), failure)
        self.assertEqual(self.previous.read_text(), "previous")
        self.assertEqual((self.root / "updates/x86-64/index/sequence").read_text(), "1\n")

    def test_stops_before_builder_if_model_rows_are_empty_or_partial(self):
        for manifest, change in (
            ("dfine-m-obj365.json", lambda info: info.pop("file")),
            ("qwen3.5-4b-q4_k_m.json", lambda info: info["parts"][1].pop("file")),
        ):
            with self.subTest(manifest=manifest):
                path = self.tree / "deploy/models" / manifest
                original = path.read_bytes()
                info = json.loads(original)
                change(info)
                path.write_text(json.dumps(info))
                try:
                    self.assert_rejected(manifest)
                finally:
                    path.write_bytes(original)

    def test_stops_before_builder_if_upstream_list_is_not_complete(self):
        for manifest in (
            '{"packages":[{"name":"fixture-upstream","version":"2"},',
            '{"packages":{}}',
            '{"packages":[{"name":"fixture-upstream","version":null}]}',
            '{"packages":[]} {"packages":[{"name":"fixture-upstream","version":"2"}]}',
        ):
            with self.subTest(manifest=manifest):
                self.put("src/deploy/upstream/packages.json", manifest)
                self.assert_rejected("upstream")
        self.put("src/deploy/upstream/packages.json", '{"packages":[{"name":"fixture-upstream","version":"2"}]}')
        self.put("bin/jq", r"""#!/bin/bash
set -e
if [[ ${!#} == */upstream/packages.json ]]; then
    command -p jq "$@"
    exit 87
fi
command -p jq "$@"
""").chmod(0o755)
        self.assert_rejected("upstream producer ended unsuccessfully after output")
