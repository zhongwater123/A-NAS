"""What scripts/lib/deb-metadata.sh writes as a package's Installed-Size.

The updater refuses a download or an install the disk has no room for by this number, so it counts what a package
unpacks, as dpkg-gencontrol does, not the blocks the build machine's file system happened to allocate.
"""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

LIBRARY = Path(__file__).parent.joinpath("lib", "deb-metadata.sh").resolve()


class InstalledSizeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name, "a-nas-fixture")
        self.control = self.root / "DEBIAN" / "control"
        self.control.parent.mkdir(parents=True)
        self.control.write_text("Package: a-nas-fixture\nVersion: 1\nDescription: a fixture\n of two lines\n")

    def add_installed_size(self):
        subprocess.run(
            ["bash", "-c", 'set -euo pipefail; . "$1"; deb_add_installed_size "$2"', "test", LIBRARY, self.root],
            check=True,
        )
        return self.control.read_text()

    def test_it_counts_what_the_package_unpacks(self):
        files = self.root / "opt"  # 1 KiB, and 1 KiB for the root
        files.mkdir()
        with open(files / "sparse", "wb") as sparse:
            sparse.truncate(3 * 1024 + 1)  # 4 KiB, though no block is allocated
        os.link(files / "sparse", files / "hard-link")  # the same file
        os.symlink("sparse", files / "symlink")  # 1 KiB
        (files / "empty").touch()  # nothing
        (self.root / "DEBIAN" / "postinst").write_bytes(b"#" * 100_000)  # not unpacked
        self.assertEqual(
            self.add_installed_size(),
            "Package: a-nas-fixture\nVersion: 1\nDescription: a fixture\n of two lines\nInstalled-Size: 7\n",
        )

    def test_building_again_replaces_the_number(self):
        self.add_installed_size()
        (self.root / "file").write_bytes(b"x")
        control = self.add_installed_size()
        self.assertEqual(control.count("Installed-Size:"), 1)
        self.assertIn("\nInstalled-Size: 2\n", control)


if __name__ == "__main__":
    unittest.main()
