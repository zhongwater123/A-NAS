"""Exercise public-bundle publication with plain-text exports and no signer or Docker."""

import os
import stat
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("release-key.sh").resolve()
SUBKEY = "B" * 40
ORIGINAL = b"the previous complete public export\n"
NEW = b"the new complete public export\n"


def has_gnu_file_tools():
    # The fake Docker fixture executes the Debian shell code on the host.
    environment = {**os.environ, "LC_ALL": "C"}
    for command in ("chmod", "ln", "mv", "realpath"):
        try:
            version = subprocess.run(
                [command, "--version"], env=environment, capture_output=True, check=False, timeout=5,
            )
        except (OSError, subprocess.TimeoutExpired):
            return False
        if version.returncode != 0 or b"GNU coreutils" not in version.stdout:
            return False
    return True


@unittest.skipUnless(has_gnu_file_tools(), "fake Docker fixture requires GNU coreutils")
class PublishReleaseKeyTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.public = self.root / "public" / "archive bundle.asc"
        self.public.parent.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.primary = self.root / "primary"
        self.primary.write_text("stand-in input", encoding="utf-8")
        self.out = self.root / "output"
        self.passphrase = self.root / "input"
        self.passphrase.write_text("arbitrary text for the wrapper\n", encoding="utf-8")
        # Only translate the CLI's declared mounts. Run the production wrapper
        # (including its umask) and the production Bash command verbatim apart
        # from replacing mount paths with paths in this case's temporary tree.
        self.command("docker", """
            import os
            import sys
            from pathlib import Path

            root = Path(os.environ["TMPDIR"])
            args = iter(sys.argv[3:])  # skip 'run --rm'
            paths = {"/secret/passphrase": str(root / "secret")}
            for arg in args:
                if arg == "-v":
                    source, mount, *_ = next(args).split(":")
                    assert Path(source).is_relative_to(root)
                    paths[mount] = source
                elif arg in ("--user", "-e", "--tmpfs"):
                    next(args)
                elif arg != "-i":
                    assert arg == "no-docker-fixture"
                    break
            command = list(args)
            assert command[0:2] == ["bash", "-c"] and command[4] == "env"
            assert command[6:8] == ["bash", "-c"]
            for mount, path in paths.items():
                command[2] = command[2].replace(mount, path)
                command[8] = command[8].replace(mount, path)
            os.execvp(command[0], command)
        """)
        self.command("gpg", """
            import os
            import sys
            from pathlib import Path

            args = sys.argv[1:]
            home = Path(os.environ["GNUPGHOME"])
            export = Path(os.environ["ANAS_RELEASE_PUBLIC_KEY"])
            fingerprint = "A" * 40
            subkey = "B" * 40
            if "--quick-generate-key" in args:
                revocations = home / "openpgp-revocs.d"
                revocations.mkdir()
                (revocations / f"{fingerprint}.rev").write_text("stub revocation")
            elif "--list-secret-keys" in args:
                print(f"fpr:::::::::{fingerprint}:")
            elif "--list-keys" in args:
                primary = "C" * 40 if os.environ["EXPORT_MODE"] == "wrong-primary" else fingerprint
                print("pub:u:")
                print(f"fpr:::::::::{primary}:")
                print("sub:r:" if (home / "revoked").exists() else "sub:u:")
                print(f"fpr:::::::::{subkey}:")
            elif "--edit-key" in args:
                sys.stdin.read()
                (home / "revoked").touch()
            elif "--export-secret-keys" in args or "--export-secret-subkeys" in args:
                print("stub secret output")
            elif "--export" in args:
                mode = os.environ["EXPORT_MODE"]
                if mode == "partial":
                    print("an incomplete export")
                    sys.exit(7)
                if mode == "empty":
                    sys.exit(0)
                if mode == "competing-create":
                    export.write_bytes(b"another completed export\\n")
                print("the new complete public export")
            else:
                assert "--quick-add-key" in args or "--import" in args, args
        """)

    def command(self, name, body):
        path = self.bin / name
        path.write_text("#!/usr/bin/env python3\n" + textwrap.dedent(body), encoding="utf-8")
        path.chmod(0o755)

    def run_key(self, mode, *args):
        environment = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "TMPDIR": str(self.root),
            "IMAGE": "no-docker-fixture",
            "ANAS_RELEASE_PUBLIC_KEY": str(self.public),
            "ANAS_RELEASE_PASSPHRASE_FILE": str(self.passphrase),
            "EXPORT_MODE": mode,
        }
        return subprocess.run(
            ["bash", str(SCRIPT), *map(str, args)], env=environment,
            capture_output=True, text=True, check=False, timeout=15,
        )

    def assert_export_failed(self, result, mode):
        self.assertEqual(result.returncode, 7 if mode == "partial" else 2, result.stderr)
        self.assertIn("was not changed", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(list(self.public.parent.glob(".archive-key.*")), [])

    def test_create_failure_leaves_no_public_file_and_reports_no_success(self):
        for mode in ("partial", "empty"):
            with self.subTest(mode=mode):
                destination = self.root / f"output-{mode}"
                result = self.run_key(mode, "create", destination, "alpha")
                self.assert_export_failed(result, mode)
                self.assertFalse(self.public.exists())
                self.assertTrue((destination / "primary-secret.asc").is_file())

        result = self.run_key("success", "create", self.out, "alpha")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("primary ", result.stdout)
        self.assertEqual(self.public.read_bytes(), NEW)
        self.assertEqual(stat.S_IMODE(self.public.stat().st_mode), 0o600)
        self.assertEqual(list(self.public.parent.iterdir()), [self.public])
        self.assertNotEqual(self.run_key("success", "create", self.root / "again", "alpha").returncode, 0)

    def test_create_does_not_overwrite_a_destination_that_appears_during_export(self):
        result = self.run_key("competing-create", "create", self.out, "alpha")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn("could not create", result.stderr)
        self.assertEqual(self.public.read_bytes(), b"another completed export\n")
        self.assertEqual(list(self.public.parent.iterdir()), [self.public])

    def test_busy_public_directory_preserves_previous_export(self):
        import fcntl

        self.public.write_bytes(ORIGINAL)
        directory = os.open(self.public.parent, os.O_RDONLY)
        self.addCleanup(os.close, directory)
        fcntl.flock(directory, fcntl.LOCK_EX)
        result = self.run_key("success", "revoke-subkey", self.primary, SUBKEY)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot lock", result.stderr)
        self.assertEqual(self.public.read_bytes(), ORIGINAL)

    def test_wrong_primary_must_not_replace_the_archive_key(self):
        self.public.write_bytes(ORIGINAL)
        result = self.run_key("wrong-primary", "add-subkey", self.primary, self.out, "beta")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.public.read_bytes(), ORIGINAL)
        self.assertFalse((self.out / "signing-beta.asc").exists())

    def test_failed_add_or_revoke_keeps_original_bytes_mode_and_inode(self):
        self.public.write_bytes(ORIGINAL)
        self.public.chmod(0o640)
        inode = self.public.stat().st_ino
        for mode in ("partial", "empty"):
            for command in ("add-subkey", "revoke-subkey"):
                with self.subTest(mode=mode, command=command):
                    args = (self.root / f"output-{mode}", "beta") if command == "add-subkey" else (SUBKEY,)
                    result = self.run_key(mode, command, self.primary, *args)
                    self.assert_export_failed(result, mode)
                    self.assertEqual(self.public.read_bytes(), ORIGINAL)
                    self.assertEqual(self.public.stat().st_ino, inode)
                    self.assertEqual(stat.S_IMODE(self.public.stat().st_mode), 0o640)

    def test_add_and_revoke_publish_by_replacement_and_keep_mode(self):
        self.public.write_bytes(ORIGINAL)
        self.public.chmod(0o640)
        for command, args in (("add-subkey", (self.out, "beta")), ("revoke-subkey", (SUBKEY,))):
            with self.subTest(command=command), self.public.open("rb") as before:
                result = self.run_key("success", command, self.primary, *args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(SUBKEY, result.stdout)
                self.assertEqual(self.public.read_bytes(), NEW)
                self.assertNotEqual(self.public.stat().st_ino, os.fstat(before.fileno()).st_ino)
                self.assertEqual(stat.S_IMODE(self.public.stat().st_mode), 0o640)
                self.assertEqual(list(self.public.parent.iterdir()), [self.public])

    def test_relative_symlink_updates_the_regular_file_without_replacing_the_link(self):
        target = self.public.with_name("target.asc")
        target.write_bytes(ORIGINAL)
        self.public.symlink_to(target.name)
        result = self.run_key("success", "revoke-subkey", self.primary, SUBKEY)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.public.is_symlink())
        self.assertEqual(target.read_bytes(), NEW)


if __name__ == "__main__":
    unittest.main()
