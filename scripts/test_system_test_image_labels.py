"""The environment check must not accept an image labelled with later build inputs."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parent
DOCKER = """
import json
import os
from pathlib import Path
import sys

repo = Path(os.environ["FAKE_REPO"])
args = sys.argv[1:]
receipt = repo / "receipt.json"
if args[:2] == ["run", "--rm"] and "--privileged" in args:
    work = Path(args[args.index("-v") + 1].removesuffix(":/out"))
    (repo / "build-dir").write_text(str(work))
    (repo / "package-plan").write_text(args[args.index("-e") + 1])
    (work / "rootfs.tar.gz").write_bytes(b"synthetic-rootfs")
    if os.environ["CASE"] == "changed":
        lock = repo / "deploy/upstream/packages.json"
        lock.write_text(json.dumps({"packages": [{"name": "fixture", "depends": "later-package"}]}))
    elif os.environ["CASE"] == "removed":
        (repo / "deploy/upstream/packages.json").unlink()
    elif os.environ["CASE"] == "docker failure":
        raise SystemExit(19)
    elif os.environ["CASE"] == "week":
        (repo / "week").write_text("2026-W51")
    elif os.environ["CASE"] == "head":
        (repo / "commit").write_text("later-commit")
elif args[0] == "import":
    labels = dict(a.removeprefix("LABEL ").split("=", 1) for a in args if a.startswith("LABEL "))
    assert Path(args[-2]).read_bytes() == b"synthetic-rootfs"
    receipt.write_text(json.dumps(labels))
elif args[:2] == ["image", "inspect"]:
    labels = json.loads(receipt.read_text())
    print("|".join(labels["anas.image." + key] for key in ("inputs", "week", "commit")))
elif args == ["run", "--rm", "fixture:image", "systemctl", "--version"]:
    print("systemd synthetic")
else:
    raise AssertionError(args)
"""


class SystemTestImageLabelTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        for name in ("scripts", "deploy/debian/a-nas-host/DEBIAN", "deploy/debian/a-nas-docker-policy/DEBIAN",
                     "deploy/upstream", "bin"):
            (self.repo / name).mkdir(parents=True)
        for name in ("build-system-test-image.sh", "system-test-image-key.sh", "check-system-test-env.sh"):
            shutil.copyfile(SCRIPTS / name, self.repo / "scripts" / name)
        for pkg in ("a-nas-host", "a-nas-docker-policy"):
            (self.repo / f"deploy/debian/{pkg}/DEBIAN/control").write_text("Depends: base-package\n")
        (self.repo / "deploy/upstream/packages.json").write_text(
            json.dumps({"packages": [{"name": "fixture", "depends": "initial-package"}]}),
        )
        (self.repo / "week").write_text("2026-W50")
        (self.repo / "commit").write_text("initial-commit")
        self.command("docker", "#!" + sys.executable + "\n" + DOCKER)
        self.command("date", '#!/bin/bash\n[[ "$*" == "-u +%G-W%V" ]] && cat "$FAKE_REPO/week"\n')
        self.command(
            "git", '#!/bin/bash\n[[ "$*" == "-C $FAKE_REPO rev-parse HEAD" ]] && cat "$FAKE_REPO/commit"\n',
        )
        self.env = {**os.environ, "PATH": str(self.repo / "bin") + os.pathsep + os.environ["PATH"],
                    "FAKE_REPO": str(self.repo), "CASE": "normal", "ANAS_SYSTEM_TEST_ALLOW_ENV_MISMATCH": "0",
                    "ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME": ""}

    def command(self, name, body):
        script = self.repo / "bin" / name
        script.write_text(body)
        script.chmod(0o755)

    def run_script(self, name, *args):
        return subprocess.run(["bash", str(self.repo / "scripts" / name), *args],
                              env=self.env, text=True, capture_output=True, check=False)

    def build(self):
        result = self.run_script("build-system-test-image.sh", "fixture:image", "fixture:builder")
        self.assertIn("initial-package", (self.repo / "package-plan").read_text())
        self.assertFalse(Path((self.repo / "build-dir").read_text()).exists())
        return result

    def check(self):
        return self.run_script("check-system-test-env.sh", "--image", "fixture:image")

    def test_unchanged_inputs_build_and_check(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        checked = self.check()
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn("image matches: initial-commit", checked.stdout)

    def test_changed_inputs_do_not_replace_existing_label(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = self.repo / "receipt.json"
        labels = receipt.read_bytes()
        self.env["CASE"] = "changed"
        result = self.build()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("inputs changed during the build", result.stderr)
        self.assertEqual(receipt.read_bytes(), labels)
        self.assertEqual(self.check().returncode, 1)

    def test_removed_input_or_builder_failure_does_not_import(self):
        for fault in ("removed", "docker failure"):
            with self.subTest(fault=fault):
                self.env["CASE"] = fault
                self.assertNotEqual(self.build().returncode, 0)
                self.assertFalse((self.repo / "receipt.json").exists())
                if fault == "removed":
                    (self.repo / "deploy/upstream/packages.json").write_text(
                        json.dumps({"packages": [{"name": "fixture", "depends": "initial-package"}]}),
                    )

    def test_week_rollover_uses_build_start_week(self):
        self.env["CASE"] = "week"
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        checked = self.check()
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn("image is from week 2026-W50", checked.stderr)

    def test_unrelated_head_change_uses_build_start_commit(self):
        self.env["CASE"] = "head"
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        checked = self.check()
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn("image matches: initial-commit", checked.stdout)
