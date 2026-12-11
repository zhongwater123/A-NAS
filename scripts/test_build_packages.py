"""Rehearse package output before and after a disposable build failure; nothing is installed."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("build-packages.sh").resolve()
DPKG = shutil.which("dpkg-deb", path=os.defpath)
PKG_ARCHES = {
    "a-nas": "amd64",
    "a-nas-host": "all",
    "a-nas-console": "all",
    "a-nas-docker-policy": "all",
    "a-nas-assistant-trial": "all",
    "a-nas-hotspot-radio": "amd64",
}


@unittest.skipUnless(DPKG and shutil.which("jq", path=os.defpath), "requires dpkg-deb and jq")
class BuildPackageOutputTest(unittest.TestCase):
    def setUp(self):
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.output = scratch / "debs"
        self.output.mkdir()
        self.unrelated = self.output / "local-note.deb"
        self.unrelated.write_bytes(b"not made by the product build")
        self.build = scratch / "programs"
        self.build.mkdir()
        for name in ("anas-api", "anas-host-agent", "anas-container-agent"):
            program = self.build / name
            program.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            program.chmod(0o755)
        bin_dir = scratch / "bin"
        bin_dir.mkdir()
        dpkg = bin_dir / "dpkg-deb"
        dpkg.write_text(
            r"""#!/bin/bash
if [[ "${@: -2:1}" == */"$FAIL_PACKAGE" ]]; then
    printf 'incomplete package bytes' > "${@: -1}"
    echo "injected late dpkg-deb failure: $FAIL_PACKAGE" >&2
    exit 48
fi
exec "$REAL_DPKG" "$@"
""",
            encoding="utf-8",
        )
        dpkg.chmod(0o755)
        self.environment = {
            "PATH": f"{bin_dir}:{os.defpath}",
            "LC_ALL": "C",
            "ANAS_TARGET_ARCH": "amd64",
            "REAL_DPKG": DPKG,
            "SOURCE_DATE_EPOCH": "1700000000",
            "TMPDIR": str(scratch),
        }

    def build_packages(self, version, optional=False, fail_package="none"):
        flags = ["--montage-music"] if optional else []
        return subprocess.run(
            ["/bin/bash", "--noprofile", "--norc", str(SCRIPT), *flags, self.output, version, self.build],
            env={**self.environment, "FAIL_PACKAGE": fail_package},
            capture_output=True, text=True, check=False, timeout=30,
        )

    def snapshot(self):
        return {entry.name: entry.read_bytes() if entry.is_file() else None for entry in self.output.iterdir()}

    def assert_complete(self, version, optional=False):
        packages = {**PKG_ARCHES, **({"a-nas-montage-music": "all"} if optional else {})}
        expected = {f"{name}_{version}_{arch}.deb" for name, arch in packages.items()}
        expected.add(self.unrelated.name)
        self.assertEqual(set(self.snapshot()), expected)
        for name, arch in packages.items():
            path = self.output / f"{name}_{version}_{arch}.deb"
            received = subprocess.check_output([DPKG, "--field", path, "Package", "Version", "Architecture"], text=True)
            self.assertEqual(received, f"Package: {name}\nVersion: {version}\nArchitecture: {arch}\n")
        self.assertEqual(self.unrelated.read_bytes(), b"not made by the product build")

    def test_late_builder_failures_retain_the_complete_previous_set(self):
        ran = self.build_packages("1.2.3")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_complete("1.2.3")
        previous = self.snapshot()
        # Both replacing the same version and advancing to a new one must
        # keep every previous package when work on the final package fails.
        for version in ("1.2.3", "1.2.4"):
            with self.subTest(version=version):
                ran = self.build_packages(version, fail_package="a-nas-assistant-trial")
                self.assertEqual(ran.returncode, 48, ran.stderr)
                self.assertIn("injected late dpkg-deb failure", ran.stderr)
                current = self.snapshot()
                self.assertEqual(set(current), set(previous))
                self.assertTrue(all(current[name] == data for name, data in previous.items()))

    def test_package_path_occupied_by_directory_does_not_change_existing_output(self):
        ran = self.build_packages("1.2.3")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        blocked = self.output / "a-nas_1.2.4_amd64.deb"
        blocked.mkdir()
        (blocked / "note").write_text("not a package", encoding="utf-8")
        previous = self.snapshot()

        ran = self.build_packages("1.2.4")
        self.assertNotEqual(ran.returncode, 0)
        current = self.snapshot()
        self.assertEqual(set(current), set(previous))
        self.assertTrue(all(current[name] == data for name, data in previous.items()))
        self.assertEqual(list(blocked.iterdir()), [blocked / "note"])
        self.assertEqual((blocked / "note").read_text(encoding="utf-8"), "not a package")

    def test_success_replaces_product_set_and_cleans_an_old_optional_package(self):
        ran = self.build_packages("1.2.3", optional=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_complete("1.2.3", optional=True)
        ran = self.build_packages("1.2.3")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_complete("1.2.3")
        ran = self.build_packages("1.2.4")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_complete("1.2.4")


if __name__ == "__main__":
    unittest.main()
