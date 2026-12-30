"""Check package unit inventory outcomes without reading an installed system."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parent.parent / "deploy/site/a-nas-check.sh"
API_UNIT = "/usr/lib/systemd/system/anas-api.service"
SOCKET_UNIT = "/usr/lib/systemd/system/anas-ai.socket"
TIMER_UNIT = "/usr/lib/systemd/system/anas-update.timer"
CLEAN = "PASS no unit in /etc/systemd/system overrides the package's"

COMMANDS = r'''
set -uo pipefail
failed_file=$FIXTURE_FAILED
dpkg-query() {
  if [[ -n "$FIXTURE_DPKG_DB" ]]; then
    command dpkg-query --admindir="$FIXTURE_DPKG_DB" "$@"
    return
  fi
  case "$1 $2" in
    "--listfiles a-nas")
      printf '%s\n' "$UNIT_FILES"
      return "$LIST_STATUS"
      ;;
    "--show "*)
      case "$3" in
        a-nas) printf '%s 1.2.3' "$PRODUCT_STATUS" ;;
        a-nas-host) printf '%s' "$HOST_RECORD" ;;
        a-nas-console) return 1 ;;
        *) return 2 ;;
      esac
      ;;
    *) return 2 ;;
  esac
}
'''


def inventory_check(
    listing=API_UNIT, status=0, *, image=False, override="", half_configured=False, host="installed 1.2.3", real_db=False
):
    source = SCRIPT.read_text(encoding="utf-8")
    start = source.index("failed=()\n")
    version_end = source.index("# Accounts that own data", start)
    inventory_start = source.index("# A unit of the same name", version_end)
    inventory_end = source.index("\nif grep -Eq '^ANAS_SMB_INTERFACE=", inventory_start)
    end = source.index('\nif [[ -n "$failed_file" ]]; then', inventory_end)
    body = source[start:version_end] + source[inventory_start:inventory_end] + source[end:]
    # Run the exact version/override decisions and the real --failed result
    # writer, with only the device paths and package query replaced.
    body = body.replace("/usr/lib/os-release", '"$FIXTURE_OS_RELEASE"')
    body = body.replace("/usr/lib/extension-release.d/extension-release.a-nas-product", '"$FIXTURE_RELEASE"')
    body = body.replace('"/etc/systemd/system/', '"$FIXTURE_UNITS/')
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "system").mkdir()
        (root / "os-release").write_text(
            "IMAGE_ID=a-nas\nIMAGE_VERSION=42\nA_NAS_HOST_ID=current\n" if image else "ID=debian\n",
            encoding="utf-8",
        )
        (root / "extension").write_text("A_NAS_VERSION=1.2.3\nA_NAS_HOST_ID=current\n", encoding="utf-8")
        if override:
            (root / "system" / override).touch()
        db = root / "dpkg"
        if real_db:
            (db / "info").mkdir(parents=True)
            (db / "status").write_text(
                "".join(
                    f"Package: {name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1.2.3\n"
                    "Maintainer: Fixture <fixture@example.invalid>\nDescription: Disposable fixture\n\n"
                    for name in ("a-nas", "a-nas-host")
                ),
                encoding="utf-8",
            )
            if listing:
                (db / "info/a-nas.list").write_text(listing + "\n", encoding="utf-8")
        failed_file = root / "failures"
        result = subprocess.run(
            ["bash", "-s"],
            input=COMMANDS + body,
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "LC_ALL": "C",
                "FIXTURE_FAILED": str(failed_file),
                "FIXTURE_OS_RELEASE": str(root / "os-release"),
                "FIXTURE_RELEASE": str(root / "extension"),
                "FIXTURE_UNITS": str(root / "system"),
                "FIXTURE_DPKG_DB": str(db) if real_db else "",
                "UNIT_FILES": listing,
                "LIST_STATUS": str(status),
                "PRODUCT_STATUS": "half-configured" if half_configured else "installed",
                "HOST_RECORD": host,
                "DPKG_MAINTSCRIPT_PACKAGE": "a-nas" if half_configured else "",
            },
            text=True,
            capture_output=True,
            check=False,
            timeout=5,
        )
        return result, failed_file.read_text(encoding="utf-8").splitlines()


class UnitInventoryTest(unittest.TestCase):
    def test_package_with_inventory_and_no_override_passes(self):
        result, failures = inventory_check(f"unrelated\n{API_UNIT}\n{SOCKET_UNIT}")
        self.assertEqual((result.returncode, failures), (0, []))
        self.assertIn(CLEAN, result.stdout)

    def test_real_override_keeps_failure_key(self):
        result, failures = inventory_check(override="anas-api.service")
        self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
        self.assertIn("the package's: anas-api.service", result.stdout)

    def test_a_timer_of_the_package_is_checked_too(self):
        result, failures = inventory_check(f"{API_UNIT}\n{TIMER_UNIT}", override="anas-update.timer")
        self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
        self.assertIn("the package's: anas-update.timer", result.stdout)

    def test_failed_list_does_not_pass_even_with_plausible_partial_output(self):
        for files in ("", API_UNIT):
            with self.subTest(files=files):
                result, failures = inventory_check(files, 2)
                self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
                self.assertIn("cannot read the a-nas package's unit list", result.stdout)
                self.assertNotIn(CLEAN, result.stdout)

    def test_no_expected_unit_rows_is_not_a_verified_empty_override_list(self):
        for files in ("", "/usr/share/doc/a-nas/copyright", "/usr/lib/systemd/system/anas-api.service.d/drop.conf"):
            with self.subTest(files=files):
                result, failures = inventory_check(files)
                self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
                self.assertIn("contains no systemd units", result.stdout)

    def test_failure_order_and_postinst_package_status_are_preserved(self):
        result, failures = inventory_check("", 2, host="installed 1.2.2")
        self.assertEqual((result.returncode, failures), (1, ["versions", "unit-overrides"]))
        result, failures = inventory_check(half_configured=True)
        self.assertEqual((result.returncode, failures), (0, []))
        self.assertIn("PASS a-nas and a-nas-host 1.2.3", result.stdout)

    def test_image_without_authoritative_dpkg_list_stays_nonblocking(self):
        for files, status in (("", 1), ("", 0), (API_UNIT, 0), (API_UNIT, 2)):
            with self.subTest(files=files, status=status):
                result, failures = inventory_check(files, status, image=True)
                self.assertEqual((result.returncode, failures), (0, []))
                self.assertIn("INFO image unit overrides:", result.stdout)
                self.assertNotIn(CLEAN, result.stdout)

    def test_image_preserves_legacy_observed_overrides_without_new_failure_keys(self):
        for status in (0, 2):
            with self.subTest(status=status):
                result, failures = inventory_check(API_UNIT, status, image=True, override="anas-api.service")
                self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
                self.assertIn("anas-api.service", result.stdout)

    @unittest.skipUnless(shutil.which("dpkg-query"), "requires dpkg-query")
    def test_dpkg_with_installed_status_but_missing_file_list(self):
        result, failures = inventory_check("", real_db=True)
        self.assertEqual((result.returncode, failures), (1, ["unit-overrides"]))
        self.assertIn("PASS a-nas and a-nas-host 1.2.3", result.stdout)
        self.assertIn("contains no systemd units", result.stdout)
        result, failures = inventory_check(API_UNIT, real_db=True)
        self.assertEqual((result.returncode, failures), (0, []))
        self.assertIn(CLEAN, result.stdout)


if __name__ == "__main__":
    unittest.main()
