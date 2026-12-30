"""Drive the actual make check entry with disposable Git and check-step fixtures."""

import hashlib
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CHECK_STEP = """\
.PHONY: fixture-gate
fixture-gate:
	@mkdir -p build
	@input=product-input; if [ -f local-source ]; then input=local-source; fi; cp "$$input" build/anas-api
	@printf 'host agent\\n' > build/anas-host-agent
	@case "$(FIXTURE_MODE)" in \\
	  switch) git switch -q --detach "$(FIXTURE_TARGET)" ;; \\
	  retag) git tag "$(FIXTURE_TARGET)" ;; \\
	  version-failed) touch build/git-version-failed ;; \\
	  dirty) printf 'late edit\\n' > product-input ;; \\
	  clean) git restore product-input ;; \\
	  missing) rm build/anas-host-agent ;; \\
	  failed) exit 23 ;; \\
	  *) : ;; esac
"""


@unittest.skipUnless(all(shutil.which(tool) for tool in ("git", "make", "sha256sum")), "requires Git and Make")
class ValidationManifestTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="anas-check-fixture-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.checkout = self.root / "checkout"
        self.checkout.mkdir()
        home = self.root / "home"
        home.mkdir()
        for path in ("Makefile", "scripts/release-version.sh", "scripts/check-times.sh"):
            target = self.checkout / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO / path, target)
        (self.checkout / ".gitignore").write_text("build/\n", encoding="utf-8")
        # Replace the default step list only in the disposable project.
        with (self.checkout / "Makefile").open("a", encoding="utf-8") as makefile:
            makefile.write("\nCHECK_STEPS = fixture-gate\n" + CHECK_STEP)
        self.source = self.checkout / "product-input"
        self.source.write_text("source at commit A\n", encoding="utf-8")
        self.manifest = self.checkout / "build/.validated-build"
        self.api = self.checkout / "build/anas-api"
        self.host = self.checkout / "build/anas-host-agent"
        self.env = {
            "HOME": str(home),
            "PATH": os.environ.get("PATH", os.defpath),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Fixture",
            "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
            "GIT_COMMITTER_NAME": "Fixture",
            "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
            "GIT_AUTHOR_DATE": "2026-12-12T00:00:00Z",
            "GIT_COMMITTER_DATE": "2026-12-12T00:00:00Z",
        }
        self.git("-c", "init.defaultBranch=main", "init", "-q")
        self.git("add", ".gitignore", "Makefile", "scripts", "product-input")
        self.git("commit", "-qm", "initial")
        self.commit = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.checkout, env=self.env, text=True).strip()

    def check(self, *, mode="", target="", git_dir=None, make_target="check", flags=()):
        env = {**self.env, "FIXTURE_MODE": mode, "FIXTURE_TARGET": target}
        if git_dir is not None:
            env["GIT_DIR"] = str(git_dir)
        return subprocess.run(
            ["make", *flags, make_target, "CHECK_JOBS=1", "CHECK_LOAD=100000"],
            cwd=self.checkout, env=env, text=True, capture_output=True, timeout=20,
        )

    def assert_no_receipt(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("no release validation manifest", result.stderr)
        self.assertFalse(self.manifest.exists())

    def test_custom_steps_cannot_certify_a_full_check(self):
        self.assert_no_receipt(self.check(flags=("CHECK_STEPS=fixture-gate",)))
        self.assertTrue(self.api.exists())

    def test_ignored_errors_cannot_certify_a_full_check(self):
        self.assert_no_receipt(self.check(flags=("-i",), mode="failed"))

    def test_empty_version_cannot_shift_the_build_directory_into_package_version(self):
        result = self.check(make_target="packages", flags=("-n", "-o", "build-binaries", "VERSION="))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot package without a product version", result.stderr)

    def test_clean_check_keeps_release_receipt_format_and_hashes(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        version = subprocess.check_output(
            ["scripts/release-version.sh"], cwd=self.checkout, env=self.env, text=True,
        ).strip()
        self.assertEqual(self.manifest.read_text(encoding="utf-8").splitlines(), [
            f"commit={self.git('rev-parse', '--short=12', 'HEAD')}",
            f"product_version={version}",
            f"api_sha256={hashlib.sha256(self.api.read_bytes()).hexdigest()}",
            f"host_agent_sha256={hashlib.sha256(self.host.read_bytes()).hexdigest()}",
        ])

    def test_empty_or_different_build_version_does_not_write_receipt(self):
        for version in ("", "1.2.3"):
            with self.subTest(version=version):
                self.assert_no_receipt(self.check(flags=(f"VERSION={version}",)))
                self.assertTrue(self.api.exists())

    def test_tag_change_without_a_commit_change_refuses_old_version_receipt(self):
        self.assertEqual(self.check().returncode, 0)
        self.assertIn("product_version=0~dev", self.manifest.read_text(encoding="utf-8"))
        self.assert_no_receipt(self.check(mode="retag", target="v2.0.0"))
        self.assertEqual(self.git("rev-parse", "HEAD"), self.commit)
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.check().returncode, 0)
        self.assertIn("product_version=2.0.0", self.manifest.read_text(encoding="utf-8"))

    def test_git_version_failure_during_completed_check_does_not_write_receipt(self):
        git = shutil.which("git")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        wrapper = bin_dir / "git"
        wrapper.write_text(
            f"""#!/bin/bash
if [[ "$3" == describe && -e build/git-version-failed ]]; then
  echo "fixture Git version read failed" >&2
  exit 76
fi
exec {shlex.quote(git)} "$@"
""",
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        self.env["PATH"] = f"{bin_dir}{os.pathsep}{self.env['PATH']}"
        self.assertEqual(self.check().returncode, 0)
        self.assertTrue(self.manifest.exists())
        result = self.check(mode="version-failed")
        self.assert_no_receipt(result)
        self.assertIn("fixture Git version read failed", result.stderr)

    def test_dirty_start_even_if_clean_later_does_not_label_output_with_head(self):
        self.assertEqual(self.check().returncode, 0)
        self.assertTrue(self.manifest.exists())
        self.source.write_text("local edits used by the gate\n", encoding="utf-8")
        result = self.check(mode="clean")
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.api.read_text(encoding="utf-8"), "local edits used by the gate\n")
        self.assert_no_receipt(result)

    def test_untracked_build_input_is_dirty_even_with_hidden_git_status(self):
        self.git("config", "status.showUntrackedFiles", "no")
        (self.checkout / "local-source").write_text("untracked build input\n", encoding="utf-8")
        result = self.check()
        self.assertEqual(self.api.read_text(encoding="utf-8"), "untracked build input\n")
        self.assert_no_receipt(result)

    def test_head_switch_during_check_does_not_label_old_artifacts_with_new_head(self):
        self.source.write_text("source at commit B\n", encoding="utf-8")
        self.git("commit", "-qam", "second")
        target = self.git("rev-parse", "HEAD")
        self.git("switch", "-q", "--detach", self.commit)
        result = self.check(mode="switch", target=target)
        self.assertEqual(self.git("rev-parse", "HEAD"), target)
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.api.read_text(encoding="utf-8"), "source at commit A\n")
        self.assert_no_receipt(result)

    def test_checkout_left_dirty_during_check_does_not_get_receipt(self):
        self.assert_no_receipt(self.check(mode="dirty"))

    def test_failed_check_invalidates_prior_receipt(self):
        self.assertEqual(self.check().returncode, 0)
        self.assertTrue(self.manifest.exists())
        self.assertNotEqual(self.check(mode="failed").returncode, 0)
        self.assertFalse(self.manifest.exists())

    def test_make_modes_without_execution_do_not_refresh_release_receipt(self):
        self.assertEqual(self.check().returncode, 0)
        prior = self.manifest.read_bytes()
        self.api.write_text("unvalidated replacement\n", encoding="utf-8")
        for flag in ("-n", "-t", "-q"):
            with self.subTest(flag=flag):
                result = self.check(flags=(flag,))
                if flag != "-q":
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(self.manifest.read_bytes(), prior)
                self.assertEqual(self.api.read_text(encoding="utf-8"), "unvalidated replacement\n")

    def test_direct_check_steps_runs_but_cannot_write_release_receipt(self):
        result = self.check(make_target="check-steps")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(self.api.exists())
        self.assertFalse(self.manifest.exists())

    def test_artifact_missing_does_not_write_empty_digest_or_report_pass(self):
        result = self.check(mode="missing")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.manifest.exists())

    def test_missing_git_does_not_write_an_empty_commit_or_report_pass(self):
        self.assertEqual(self.check().returncode, 0)
        self.assertTrue(self.manifest.exists())
        result = self.check(git_dir=self.root / "does-not-exist")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.manifest.exists())
