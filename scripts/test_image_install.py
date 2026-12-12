"""Exercise the install disk handoff without containers, keys or devices."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("build-image.sh")


class ImageInstallTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.updates = self.root / "update files" / "x86-64"
        self.install = self.updates / "install"
        self.old = self.install / "a-nas_1.raw.zst"
        self.new = self.install / "a-nas_2.raw.zst"
        self.marker = self.updates / "index" / "sequence"
        self.install.mkdir(parents=True)
        self.old.write_bytes(b"previous")
        self.marker.parent.mkdir()
        self.marker.write_text("1\n")

        # Run both halves, rebasing only the builder's container paths.
        scripts = self.root / "scripts"
        (scripts / "lib").mkdir(parents=True)
        outer, inner = SCRIPT.read_text().split("# ---- inside the builder")
        inner = (inner.replace("W=/work", "W=$WORK").replace("U=/updates", "U=$UPDATES")
                 .replace("/inputs/", '"$INPUTS"/').replace("/src/", '"$FIXTURE"/'))
        self.assertIn("W=$WORK", inner)
        self.assertIn("U=$UPDATES", inner)
        self.script = scripts / SCRIPT.name
        self.script.write_text(outer + "# ---- inside the builder" + inner)
        (scripts / "image-builder.sh").write_text(r'''
image_builder_start() { mkdir -p "$1"; }
image_builder_run() {
  while [[ "$1" != -- ]]; do shift; done
  [[ "$2" == bash && "$3" == /src/scripts/build-image.sh ]]
  shift 3
  INPUTS=$inputs bash "$repo_root/scripts/build-image.sh" "$@"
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
disk=$WORK/out/a-nas_2
echo '{"packages":[]}' >"$disk.manifest"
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

    def build(self, fail=""):
        env = {
            "WORK": str(self.root / "work"), "UPDATES": str(self.updates), "FIXTURE": str(self.root),
            "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "FAIL": fail,
        }
        return subprocess.run(["bash", self.script, self.root, "1", "2", self.updates.parent, self.root],
                              env=env, capture_output=True, text=True, timeout=20)

    def assert_retained(self, failure):
        result = self.build(failure)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        calls = (self.root / "calls").read_text().splitlines()
        self.assertEqual(calls, ["compress", "sums"] if failure == "sums" else ["compress"], result.stderr)
        self.assertEqual(self.marker.read_text(), "1\n")
        self.assertEqual(list(self.install.iterdir()), [self.old])
        self.assertEqual(self.old.read_bytes(), b"previous")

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
