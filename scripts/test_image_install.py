"""Exercise the install disk handoff without containers, keys or devices."""

import hashlib
import json
import lzma
import fcntl
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("build-image.sh")


class ImageInstallTest(unittest.TestCase):
    def setUp(self):
        self.fixture("update files")

    def fixture(self, update_dir):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.updates = self.root / update_dir / "x86-64"
        self.install = self.updates / "install"
        self.old = self.install / "a-nas_1.raw.zst"
        self.new = self.install / "a-nas_2.raw.zst"
        self.marker = self.updates / "index" / "sequence"
        self.install.mkdir(parents=True)
        self.old.write_bytes(b"previous")
        self.marker.parent.mkdir()
        self.marker.write_text("1\n")

        # Run both halves of the script as it is. The container's directories
        # are links under container/, which the second half reads instead of /.
        scripts = self.root / "scripts"
        (scripts / "lib").mkdir(parents=True)
        self.script = scripts / SCRIPT.name
        for name in (SCRIPT.name, "lib/image-updates.sh", "lib/stage.sh"):
            shutil.copyfile(SCRIPT.parent / name, scripts / name)
        (scripts / "image-builder.sh").write_text(r'''
image_builder_start() { image_builder_work=$1; mkdir -p "$1"; }
image_builder_run() {
  local container=$FIXTURE/container
  rm -rf -- "$container"
  mkdir -p "$container"
  ln -s -- "$image_builder_work" "$container/work"
  while [[ "$1" != -- ]]; do
    [[ "$1" == -v && "$2" =~ ^(/.*):/([a-z]+)(:ro)?$ ]] || return 92
    ln -s -- "${BASH_REMATCH[1]}" "$container/${BASH_REMATCH[2]}"
    shift 2
  done
  [[ "$2" == bash && "$3" == /src/scripts/build-image.sh ]] || return 93
  shift 3
  ANAS_IMAGE_BUILDER_ROOT=$container bash "$container/src/scripts/build-image.sh" "$@"
}
''')
        (scripts / "lib/content.sh").write_text('content_roles() { echo "model example"; }\n')
        (scripts / "lib/signing.sh").write_text("signs_without_passphrase() { return 0; }\n")
        (scripts / "apt-repository.sh").write_text(r'''
case "$1" in
  signing-key) echo fixture ;;
  sums)
    echo sums >>"$FIXTURE/calls"
    [[ "$FAIL" != sums ]] || exit 43
    shift 2
    for dir in "$@"; do
      (
        cd "$dir"
        find . -maxdepth 1 -type f ! -name "SHA256SUMS*" -printf "%P\n" |
          LC_ALL=C sort | xargs -r sha256sum >SHA256SUMS
      )
    done
    ;;
  *) exit 90 ;;
esac
''')
        config = self.root / "deploy/image"
        helper = config / "mkosi.extra/usr/lib/a-nas-image/example"
        helper.parent.mkdir(parents=True)
        for path in [helper, config / "mkosi.postinst", config / "mkosi.finalize"]:
            path.touch()
        (self.root / "deploy/upstream").mkdir()
        (self.root / "deploy/upstream/packages.json").write_text('{"packages":[]}')
        (self.root / "pool").mkdir()
        for name in ("a-nas-host", "a-nas-console", "a-nas-archive-keyring", "a-nas-docker-policy", "a-nas", "example"):
            (self.root / "pool" / f"{name}_1_all.deb").touch()

        (self.root / "bin").mkdir()
        self.stub("chown", ":")
        self.stub("dpkg-deb", r'''
case "$1" in
  --field) file=${2##*/}; echo "Package: ${file%%_*} Version: 1" ;;
  -f) echo fixture ;;
  -x|--raw-extract) mkdir -p "$3/usr" ;;
  *) exit 91 ;;
esac
''')
        self.stub("mkfs.erofs", r'echo extension >"${@: -2:1}"')
        self.stub("mkosi", r'''
for arg in "$@"; do
  case $arg in --image-version=*) number=${arg#*=} ;; esac
done
disk=$WORK/out/a-nas_$number
if [[ $FAIL == changed-base || -f $FIXTURE/changed-base ]]; then
  echo '{"packages":[{"name":"example","version":"2"}]}' >"$disk.manifest"
else
  echo '{"packages":[]}' >"$disk.manifest"
fi
echo base >"$disk.usr.raw"
echo efi >"$disk.efi"
echo installer >"$disk.raw"
''')
        self.stub("zstd", r'''
echo compress >>"$FIXTURE/calls"
[[ $5 == -o && -f $4 && ! -e $6 ]]
case "$FAIL" in
  compress) echo partial >"$6"; exit 42 ;;
  empty) : >"$6" ;;
  *) cp "$4" "$6" ;;
esac
''')
        self.stub("sha256sum", r'''
if [[ $FAIL == digest && ${1:-} == */a-nas-product_2.raw ]]; then exit 41; fi
command -p sha256sum "$@"
''')
        self.stub("stat", r'''
command -p stat "$@"
if [[ $FAIL == size && ${!#} == */a-nas-product_2.raw ]]; then exit 44; fi
''')

    def stub(self, name, body):
        target = self.root / "bin" / name
        target.write_text("#!/usr/bin/env bash\nset -eu\n" + body + "\n")
        target.chmod(0o755)

    def build(self, fail="", sequence="2"):
        env = {
            "WORK": str(self.root / "work"), "UPDATES": str(self.updates), "FIXTURE": str(self.root),
            "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "FAIL": fail,
        }
        return subprocess.run(["bash", self.script, self.root, "1", sequence, self.updates.parent, self.root],
                              env=env, capture_output=True, text=True, timeout=20)

    def assert_retained(self, failure):
        result = self.build(failure)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        calls = (self.root / "calls").read_text().splitlines()
        self.assertEqual(calls, ["compress", "sums"] if failure == "sums" else ["compress"], result.stderr)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(list(self.install.iterdir()), [self.old])
        self.assertEqual(self.old.read_bytes(), b"previous")

    def test_another_builder_cannot_prune_a_generation_in_progress(self):
        product = self.updates / "product"
        product.mkdir()
        pending = product / "a-nas-product_2.raw"
        pending.write_bytes(b"other build")
        fd = os.open(self.updates, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            result = self.build(sequence="3")
        finally:
            os.close(fd)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already in use", result.stderr)
        self.assertEqual(pending.read_bytes(), b"other build")
        self.assertEqual(self.marker.read_text(), "1\n")

    def test_sequence_comparison_does_not_wrap_on_long_decimals(self):
        self.marker.write_text("18446744073709551617\n")
        result = self.build(sequence="2")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must be above", result.stderr)
        self.assertEqual(self.old.read_bytes(), b"previous")

    def test_partial_product_inventory_cannot_reach_signing(self):
        self.stub("find", r"""
command -p find "$@"
if [[ "$*" == *"-regextype posix-extended"* ]]; then exit 47; fi
""")
        result = self.build()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assertEqual((self.root / "calls").read_text().splitlines(), ["compress"])

    def test_partial_compression(self):
        self.assert_retained("compress")

    def test_empty_output(self):
        self.assert_retained("empty")

    def test_digest_read_error(self):
        self.assert_retained("digest")

    def test_size_read_error_after_output(self):
        self.assert_retained("size")

    def test_retry_after_failed_update_sums(self):
        self.assert_retained("sums")
        note = self.install / "a-nas_notes.raw.zst"
        note.write_text("keep")
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.marker.read_text(), "2\n")
        self.assertEqual(set(self.install.iterdir()), {self.new, note})
        self.assertEqual(self.new.read_bytes(), b"installer\n")
        self.assertEqual(note.read_text(), "keep")
        self.assertEqual(self.build().returncode, 2)

    def assert_indexed_releases(self, *expected):
        product = self.updates / "product"
        rows = (line.split("  ", 1) for line in (product / "SHA256SUMS").read_text().splitlines())
        sums = {name: digest for digest, name in rows}
        prefix, suffix = "a-nas-release_", ".json"
        releases = sorted(int(name[len(prefix):-len(suffix)]) for name in sums
                          if name.startswith(prefix) and name.endswith(suffix))
        self.assertEqual(releases, list(expected))
        self.assertEqual(max(releases), int(self.marker.read_text()))
        for sequence in expected:
            for name in (f"a-nas-release_{sequence}.json", f"a-nas-product_{sequence}.raw"):
                self.assertEqual(sums[name], hashlib.sha256((product / name).read_bytes()).hexdigest())
        return sums

    def test_success_does_not_advertise_failed_higher_or_intermediate_release(self):
        self.marker.unlink()
        self.old.unlink()
        for sequence in ("1", "2"):
            result = self.build(sequence=sequence)
            self.assertEqual(result.returncode, 0, result.stderr)
        product = self.updates / "product"
        original = {name: (product / name).read_bytes() for name in (
            "a-nas-release_1.json", "a-nas-product_1.raw", "a-nas-release_2.json", "a-nas-product_2.raw"
        )}
        for sequence in ("4", "7"):
            result = self.build("sums", sequence)
            self.assertEqual(result.returncode, 43, result.stderr)
            self.assertEqual(self.marker.read_text(), "2\n")
        (product / "a-nas-release_notes.txt").write_text("not a release")
        result = self.build(sequence="5")
        self.assertEqual(result.returncode, 0, result.stderr)
        sums = self.assert_indexed_releases(1, 2, 5)
        for sequence in ("4", "7"):
            for name in (f"a-nas-release_{sequence}.json", f"a-nas-product_{sequence}.raw"):
                self.assertNotIn(name, sums)
                self.assertFalse((product / name).exists())
        for name, data in original.items():
            self.assertEqual((product / name).read_bytes(), data)
        self.assertEqual((product / "a-nas-release_notes.txt").read_text(), "not a release")

    def test_failed_rebuilds_keep_files_referenced_by_published_releases(self):
        for update_dir in ("update-files", "update files"):
            with self.subTest(update_dir=update_dir):
                self.fixture(update_dir)
                self.assert_repeated_failures_preserve_published_images()

    def assert_repeated_failures_preserve_published_images(self):
        self.marker.unlink()
        self.old.unlink()
        for sequence in ("1", "2"):
            result = self.build(sequence=sequence)
            self.assertEqual(result.returncode, 0, result.stderr)

        retained = {}
        for sequence in (1, 2):
            name = f"product/a-nas-release_{sequence}.json"
            data = (self.updates / name).read_bytes()
            retained[name] = data
            for path, metadata in json.loads(data)["files"].items():
                payload = (self.updates / path).read_bytes()
                self.assertEqual(len(payload), metadata["size"])
                self.assertEqual(hashlib.sha256(payload).hexdigest(), metadata["sha256"])
                retained[path] = payload
        installer = (self.install / "a-nas_2.raw.zst").read_bytes()

        def assert_retained_bytes():
            for path, data in retained.items():
                self.assertEqual((self.updates / path).read_bytes(), data, path)

        # Both failed attempts and the successful retry use the same new inputs.
        # A failed generation must still not serve as a reusable cache.
        (self.root / "changed-base").touch()
        (self.root / "scripts/lib/content.sh").write_text('content_roles() { echo "model other"; }\n')
        (self.root / "pool/other_1_all.deb").touch()
        for sequence, failure, status in (("4", "compress", 42), ("7", "sums", 43)):
            result = self.build(failure, sequence)
            self.assertEqual(result.returncode, status, result.stderr)
            self.assertEqual(self.marker.read_text(), "2\n")
            self.assertEqual((self.install / "a-nas_2.raw.zst").read_bytes(), installer)
            assert_retained_bytes()
        result = self.build(sequence="5")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_indexed_releases(1, 2, 5)
        assert_retained_bytes()
        latest = json.loads((self.updates / "product/a-nas-release_5.json").read_bytes())
        self.assertEqual((latest["base"], latest["content"]["model"]), ("5", "5"))
        self.assertFalse((self.updates / "content-model/a-nas-content-model_4.raw").exists())

    def test_repeated_failures_at_capacity_restore_product_and_keep_referenced_bytes(self):
        self.fixture("update-files")
        self.marker.unlink()
        self.old.unlink()

        def next_input(sequence, failure=""):
            name = f"model-{sequence}"
            (self.root / "scripts/lib/content.sh").write_text(
                f'content_roles() {{ echo "model {name}"; }}\n'
            )
            (self.root / f"pool/{name}_1_all.deb").touch()
            return self.build(failure, sequence)

        for sequence in ("1", "2", "3", "4", "5"):
            result = next_input(sequence)
            self.assertEqual(result.returncode, 0, result.stderr)
        retained = {}
        for sequence in (1, 2, 3, 4, 5):
            name = f"product/a-nas-release_{sequence}.json"
            data = (self.updates / name).read_bytes()
            retained[name] = data
            for path, metadata in json.loads(data)["files"].items():
                payload = (self.updates / path).read_bytes()
                self.assertEqual(hashlib.sha256(payload).hexdigest(), metadata["sha256"])
                retained[path] = payload
        manifest = self.updates / "product/a-nas-release_1.json"
        manifest.unlink()
        manifest.mkdir()
        sentinel = manifest / "note"
        sentinel.write_bytes(b"leave manifest directory untouched")
        calls = self.root / "calls"
        sign_count = calls.read_text().splitlines().count("sums")
        result = next_input("6")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("cannot retire non-regular manifest", result.stderr)
        self.assertEqual(calls.read_text().splitlines().count("sums"), sign_count)
        self.assertEqual(self.marker.read_text(), "5\n")
        self.assertEqual(sentinel.read_bytes(), b"leave manifest directory untouched")
        self.assertEqual((manifest.parent / "a-nas-product_1.raw").read_bytes(),
                         retained["product/a-nas-product_1.raw"])
        sentinel.unlink()
        manifest.rmdir()
        manifest.write_bytes(retained["product/a-nas-release_1.json"])

        for failure, status in (("stage-manifest", 49), ("sums", 43), ("sums", 43), ("marker", 46)):
            self.stub("mv", '''
if [[ $FAIL == stage-manifest && ${!#} == */.retire.*/a-nas-release_1.json ]]; then exit 49; fi
if [[ $FAIL == marker && ${!#} == "$UPDATES/index/sequence" ]]; then exit 46; fi
command -p mv "$@"
''')
            result = next_input("6", failure)
            self.assertEqual(result.returncode, status, result.stderr)
            self.assertEqual(self.marker.read_text(), "5\n")
            self.assertFalse(any((self.updates / "product").glob(".retire.*")))
            for path, data in retained.items():
                self.assertEqual((self.updates / path).read_bytes(), data, path)
            self.assertEqual((self.install / "a-nas_5.raw.zst").read_bytes(), b"installer\n")

        result = next_input("6")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_indexed_releases(2, 3, 4, 5, 6)
        self.assertFalse((self.updates / "product/a-nas-release_1.json").exists())
        first_content = self.updates / "content-model/a-nas-content-model_1.raw"
        self.assertTrue(first_content.exists())  # still spared during the successful attempt
        result = next_input("7")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_indexed_releases(3, 4, 5, 6, 7)
        self.assertFalse(first_content.exists())

        # The marker move succeeded, but a later read cannot confirm that.
        # Do not reintroduce an expired product into the newly signed index.
        self.stub("mv", '''
command -p mv "$@"
if [[ $FAIL == unreadable && ${!#} == "$UPDATES/index/sequence" ]]; then
  touch "$FIXTURE/receipt-unreadable"
fi
''')
        self.stub("cat", '''
if [[ ${1:-} == "$UPDATES/index/sequence" && -e "$FIXTURE/receipt-unreadable" ]]; then exit 47; fi
command -p cat "$@"
''')
        product = self.updates / "product"
        non_file = product / "a-nas-product_1.raw"
        non_file.mkdir()
        (non_file / "note").write_bytes(b"leave directory untouched")
        aged = (product / "a-nas-product_3.raw").read_bytes()
        result = next_input("8", "unreadable")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("publication receipt unknown", result.stderr)
        self.assert_indexed_releases(4, 5, 6, 7, 8)
        stages = list(product.glob(".retire.7.8.*"))
        self.assertEqual(len(stages), 1)
        self.assertEqual((stages[0] / "a-nas-product_3.raw").read_bytes(), aged)
        self.assertTrue((stages[0] / "a-nas-release_3.json").is_file())
        self.assertFalse((product / "a-nas-product_3.raw").exists())
        self.assertEqual((non_file / "note").read_bytes(), b"leave directory untouched")
        (self.root / "receipt-unreadable").unlink()
        response = next_input("9")
        self.assertEqual(response.returncode, 2)
        self.assertIn("unfinished product retention stage", response.stderr)
        self.assertTrue(stages[0].is_dir())

    def test_early_pruning_frees_excess_failed_assets_before_mkosi(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        for generation in (8, 9, 10, 11):
            for name in (f"os/a-nas_{generation}.efi", f"os/a-nas_{generation}.usr.raw.xz",
                         f"content-model/a-nas-content-model_{generation}.raw"):
                (self.updates / name).write_bytes(b"failed old attempt")
        mkosi = self.root / "bin/mkosi"
        script = mkosi.read_text().replace("set -eu\n", '''set -eu
[[ ! -e "$UPDATES/os/a-nas_8.efi" && ! -e "$UPDATES/os/a-nas_8.usr.raw.xz" ]]
[[ ! -e "$UPDATES/content-model/a-nas-content-model_8.raw" ]]
[[ -f "$UPDATES/os/a-nas_2.efi" && -f "$UPDATES/content-model/a-nas-content-model_2.raw" ]]
''', 1)
        mkosi.write_text(script)
        result = self.build(sequence="3")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_interrupted_product_stage_is_not_overwritten(self):
        stage = self.updates / "product/.retire.leftover"
        stage.mkdir(parents=True)
        item = stage / "a-nas-product_1.raw"
        item.write_bytes(b"old product")
        result = self.build()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("unfinished product retention stage", result.stderr)
        self.assertEqual(item.read_bytes(), b"old product")
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assertFalse((self.root / "calls").exists())

    def test_unreadable_retained_inventory_skips_optional_pruning(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.updates / "product/a-nas-release_2.json").write_text('{"files":[]}')
        role = self.updates / "content-model"
        older = role / "a-nas-content-model_1.raw"
        older.write_bytes(b"could be referenced")
        (self.root / "scripts/lib/content.sh").write_text('content_roles() { echo "model other"; }\n')
        (self.root / "pool/other_1_all.deb").touch()
        result = self.build(sequence="3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("retained release inventory unreadable", result.stderr)
        self.assertEqual(older.read_bytes(), b"could be referenced")


    def test_large_unconfirmed_filenames_are_not_compared_with_shell_integers(self):
        last = 9223372036854775806
        next_sequence = last + 1
        self.marker.write_text(f"{last}\n")
        product = self.updates / "product"
        product.mkdir()
        stale = (9223372036854775808, 18446744073709551616)
        for sequence in (last, *stale):
            (product / f"a-nas-release_{sequence}.json").write_text(f"release {sequence}\n")
            (product / f"a-nas-product_{sequence}.raw").write_text(f"product {sequence}\n")
        result = self.build(sequence=str(next_sequence))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_indexed_releases(last, next_sequence)
        for sequence in stale:
            self.assertFalse((product / f"a-nas-release_{sequence}.json").exists())
            self.assertFalse((product / f"a-nas-product_{sequence}.raw").exists())

    def test_first_unsigned_retry_does_not_advertise_the_failed_release(self):
        self.marker.unlink()
        self.old.unlink()
        failed = self.build("sums", "3")
        self.assertEqual(failed.returncode, 43, failed.stderr)
        self.assertFalse(self.marker.exists())
        note = self.install / "a-nas_notes.raw.zst"
        note.write_text("not an installer")
        result = self.build(sequence="2")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_indexed_releases(2)
        self.assertEqual(note.read_text(), "not an installer")

    def test_stages_of_killed_builds_are_removed(self):
        ended = subprocess.Popen(["true"])
        ended.wait()
        running = self.install / f".disk.{os.getpid()}.abcdef"
        stages = [running, self.install / f".disk.{ended.pid}.abcdef", self.marker.parent / f".publish.{ended.pid}.abcdef"]
        for stage in stages:
            stage.mkdir()
            (stage / ".a-nas-stage").touch()
            (stage / "a-nas_2.raw.zst").write_text("interrupted build")
        unrelated = self.install / f".disk.{ended.pid}.backup"
        unrelated.mkdir()
        (unrelated / "keep").write_text("admin")
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([stage for stage in stages if stage.exists()], [running])
        self.assertEqual((unrelated / "keep").read_text(), "admin")
        self.assertEqual(self.new.read_bytes(), b"installer\n")

    def test_incomplete_inputs_stop_before_any_cleanup(self):
        result = self.build("sums", "3")
        self.assertEqual(result.returncode, 43, result.stderr)
        ended = subprocess.Popen(["true"])
        ended.wait()
        (self.install / f".disk.{ended.pid}.abcdef").mkdir()
        before = sorted(self.updates.rglob("*"))
        self.assertIn(self.updates / "product/a-nas-product_3.raw", before)
        manifest = self.root / "deploy/upstream/packages.json"
        manifest.write_text('{"packages":[{"name":"example"}]}')
        result = self.build()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expected a package name and version", result.stderr)
        self.assertEqual(sorted(self.updates.rglob("*")), before)
        manifest.write_text('{"packages":[]}')
        (self.root / "scripts/lib/content.sh").write_text('content_roles() { echo "model example"; return 1; }\n')
        self.assertNotEqual(self.build().returncode, 0)
        self.assertEqual(sorted(self.updates.rglob("*")), before)

    def test_product_checksums_without_a_receipt_leave_history_untouched(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.marker.unlink()
        product = self.updates / "product"
        original = {file.name: file.read_bytes() for file in product.iterdir()}
        result = self.build(sequence="3")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("restore it from a verified backup or use a new UPDATES", result.stderr)
        self.assertEqual({file.name: file.read_bytes() for file in product.iterdir()}, original)
        self.assertFalse(self.marker.exists())

    def test_installer_without_receipt_or_checksums_leaves_history_untouched(self):
        self.marker.unlink()
        result = self.build("sums", "3")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("existing image output", result.stderr)
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assertFalse((self.updates / "product").exists())
        self.assertFalse(self.marker.exists())

    def test_invalid_or_dangling_receipt_stops_before_cleaning_attempts(self):
        result = self.build("sums", "3")
        self.assertEqual(result.returncode, 43, result.stderr)
        product = self.updates / "product"
        original = {file.name: file.read_bytes() for file in product.iterdir()}
        self.marker.write_text("unreadable number\n")
        self.assertNotEqual(self.build().returncode, 0)
        self.marker.unlink()
        self.marker.symlink_to(self.root / "absent")
        self.assertNotEqual(self.build().returncode, 0)
        self.assertEqual({file.name: file.read_bytes() for file in product.iterdir()}, original)
        self.assertTrue(self.marker.is_symlink())

    def assert_assets(self, sequence, base, content):
        result = self.build(sequence=sequence)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.marker.read_text(), sequence + "\n")
        release = json.loads((self.updates / f"product/a-nas-release_{sequence}.json").read_bytes())
        self.assertEqual((release["base"], release["content"]["model"]), (base, content))
        self.assertEqual(lzma.decompress((self.updates / f"os/a-nas_{base}.usr.raw.xz").read_bytes()), b"base\n")
        self.assertEqual((self.updates / f"os/a-nas_{base}.efi").read_bytes(), b"efi\n")
        self.assertEqual((self.updates / f"content-model/a-nas-content-model_{content}.raw").read_bytes(),
                         b"extension\n")

    def test_failed_base_rebuild_does_not_poison_a_retry(self):
        self.assert_retained("sums")  # index/base names 2, but only 1 has been published.
        self.stub("xz", r'''
if [[ $FAIL == changed-base ]]; then echo partial; exit 47; fi
command -p xz "$@"
''')
        # A changed upstream version makes this attempt recompress the base.
        # The next build has the earlier fingerprint again, not the earlier bytes.
        result = self.build("changed-base")
        self.assertEqual(result.returncode, 47, result.stderr)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assert_assets("2", "2", "2")

    def test_failed_content_rebuild_does_not_poison_a_later_sequence(self):
        self.assert_retained("sums")
        (self.updates / "content-model/a-nas-content-model_2.raw").unlink()
        self.stub("mkfs.erofs", r'''
out=${@: -2:1}
if [[ $FAIL == content && $out == */a-nas-content-model_*.raw ]]; then
  echo partial >"$out"
  echo "interrupted extension" >&2
  exit 48
fi
echo extension >"$out"
''')
        result = self.build("content")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("interrupted extension", result.stdout)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assert_assets("3", "3", "3")

    def test_published_cache_requires_both_base_files_and_nonempty_content(self):
        self.assert_assets("2", "2", "2")
        self.assert_assets("3", "2", "2")  # unchanged, complete cache
        (self.updates / "os/a-nas_2.usr.raw.xz").unlink()
        self.assert_assets("4", "4", "2")
        (self.updates / "os/a-nas_4.efi").write_bytes(b"")
        (self.updates / "content-model/a-nas-content-model_2.raw").write_bytes(b"")
        self.assert_assets("5", "5", "5")

    def test_cannot_publish_into_a_directory(self):
        self.new.mkdir()
        result = self.build()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list(self.new.iterdir()), [])
        self.assertEqual(set(self.install.iterdir()), {self.new, self.old})
        self.assertEqual(self.marker.read_text(), "1\n")

    def test_unreadable_sequence_is_not_a_first_build(self):
        self.stub("cat", '''if [[ ${1:-} == "$UPDATES/index/sequence" ]]; then exit 45; fi
command -p cat "$@"''')
        self.assertNotEqual(self.build().returncode, 0)
        self.assertFalse((self.root / "calls").exists())
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assertEqual(self.marker.read_text(), "1\n")

    def test_marker_failure_leaves_old_disk_and_allows_retry(self):
        self.stub("mv", '''if [[ $FAIL == marker && ${!#} == "$UPDATES/index/sequence" ]]; then exit 46; fi
command -p mv "$@"''')
        result = self.build("marker")
        self.assertEqual(result.returncode, 46, result.stderr)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(self.old.read_bytes(), b"previous")
        self.assertEqual(self.new.read_bytes(), b"installer\n")
        self.assertEqual(list(self.marker.parent.glob(".*")), [])
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(self.install.iterdir()), [self.new])

    def test_pruning_failure_does_not_report_an_unpublished_image(self):
        self.old.unlink()
        self.old.mkdir()
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("could not remove old installer", result.stderr)
        self.assertEqual(self.marker.read_text(), "2\n")
        self.assertEqual(self.new.read_bytes(), b"installer\n")
