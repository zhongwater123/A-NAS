"""Run the system test's recycle-bin workflow with only disposable files and shell fakes."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).with_name("lib") / "system-test-recycle-bin.sh"

# All I/O stays in the test directory; no real endpoints, sessions, or
# mounted shares. Normal jq, find and cmp check the simulated replies/bytes.
FIXTURE = r"""
set -euo pipefail
. "$1"
origin=$2
fault=$3
data=$PWD/data
api=http://fixture.invalid
alice_private=space:alice
alice_csrf=fixture
fixture_name=disposable.txt
entry=entry:alice
fixture_trash_id=trash:alice
home=$data/spaces/private/alice
trash=$home/.a-nas-trash/alice
mkdir -p "$trash"
printf '%s' 'correct bytes' >"$PWD/original"
cp "$PWD/original" "$home/$fixture_name"
in_trash() { find "$2/.a-nas-trash/$1" -type f -exec cmp -s "$3" {} \; -print | grep -q .; }

item() {
  jq -cn --arg id "$fixture_trash_id" --arg name "$fixture_name" --arg entry "$entry" --arg space "${1:-$alice_private}" \
    '{id:$id,entryId:$entry,name:$name,spaceId:$space,kind:"file",originalPath:"",originalGone:false}'
}
delete_file() {
  if [[ $fault == delete_noop ]]; then cp "$home/$fixture_name" "$trash/$fixture_name"
  else mv "$home/$fixture_name" "$trash/$fixture_name"; fi
}
smb() {
  [[ "$1/$2" == alice/alice ]] || return 99
  case "$3" in
    "del $fixture_name") [[ $origin == smb ]] && delete_file ;;
    "get $fixture_name "*)
      local dest=${3#"get $fixture_name "}
      if [[ $fault == smb_wrong_bytes ]]; then printf '%s' 'altered bytes' >"$dest"
      else cp "$home/$fixture_name" "$dest"; fi
      ;;
    *) return 99 ;;
  esac
}
curl() {
  local method=GET dest= body= token= jar= url= format=
  while (($#)); do
    case $1 in
      -fsS) shift ;;
      --max-time) shift 2 ;;
      -X) method=$2; shift 2 ;;
      -o) dest=$2; shift 2 ;;
      -w) format=$2; shift 2 ;;
      -b) jar=$2; shift 2 ;;
      -d) body=$2; method=POST; shift 2 ;;
      -H)
        if [[ $2 == 'X-CSRF-Token: '* ]]; then token=${2#'X-CSRF-Token: '}; fi
        shift 2
        ;;
      http://fixture.invalid/*) url=$1; shift ;;
      *) return 99 ;;
    esac
  done
  [[ $jar == /tmp/alice.jar ]] || return 99
  case "$method $url" in
    "DELETE $api/api/v1/files/$entry")
      [[ $origin == web && $token == "$alice_csrf" ]] || return 99
      delete_file || return
      if [[ $fault == wrong_delete_receipt ]]; then
        printf '{"id":"trash:another","entryId":"entry:alice"}\n'
      else item; fi
      ;;
    "GET $api/api/v1/trash")
      if [[ -f "$trash/$fixture_name" || $fault == stale_trash ]]; then
        case $fault in
          wrong_space) item space:shared | jq -c '{items:[.]}' ;;
          duplicate) item | jq -c '{items:[.,.]}' ;;
          *) item | jq -c '{items:[.]}' ;;
        esac
      elif [[ $fault == final_list_error ]]; then return 22
      elif [[ $fault == malformed_final_list ]]; then printf '{"items":[{}]}\n'
      elif [[ $fault == extra_final_list ]]; then
        printf '{"items":[{"id":"%s"}]}\n{"items":[]}\n' "$fixture_trash_id"
      # An unrelated item may remain after this restore.
      else printf '{"items":[{"id":"trash:unrelated"}]}\n'; fi
      ;;
    "POST $api/api/v1/trash/$fixture_trash_id/restore")
      [[ $token == "$alice_csrf" && $format == '%{http_code}' && -n $dest ]] &&
        jq -e --arg name "$fixture_name" '.name == $name and (has("parentId") | not)' <<<"$body" >/dev/null || return 99
      if [[ $fault != restore_noop ]]; then mv "$trash/$fixture_name" "$home/$fixture_name" || return; fi
      jq -cn --arg id "$entry" --arg name "$fixture_name" --arg space "$alice_private" \
        '{id:$id,name:$name,spaceId:$space,kind:"file"}' >"$dest" || return
      if [[ $fault == not_200 ]]; then printf 202; else printf 200; fi
      ;;
    "GET $api/api/v1/files/$entry/content")
      if [[ $fault == web_wrong_bytes ]]; then printf '%s' 'altered bytes' >"$dest"
      else cp "$home/$fixture_name" "$dest"; fi
      ;;
    *) return 99 ;;
  esac
}
restore_args=("$origin" "$fixture_name" "$PWD/original")
if [[ $origin == web ]]; then restore_args+=("$entry"); fi
if recycle_round_trip "$api" "$alice_private" "$alice_csrf" "$home" "${restore_args[@]}"; then
  exit 0
else
  exit "$?"
fi
"""


@unittest.skipUnless(shutil.which("jq"), "recycle-bin fixture needs jq")
class SystemTestRecycleBinTest(unittest.TestCase):
    def run_fixture(self, origin, fault="none"):
        with tempfile.TemporaryDirectory(prefix="anas-recycle-test-") as directory:
            return subprocess.run(
                ["bash", "-c", FIXTURE, "-", WORKFLOW, origin, fault],
                cwd=directory,
                env={"PATH": os.environ.get("PATH", os.defpath), "TMPDIR": directory},
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )

    def test_web_and_smb_deletes_restore_the_exact_bytes(self):
        for origin in ("web", "smb"):
            with self.subTest(origin=origin):
                result = self.run_fixture(origin)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_200_without_restoration_does_not_pass(self):
        for origin in ("web", "smb"):
            with self.subTest(origin=origin):
                result = self.run_fixture(origin, "restore_noop")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Web could not open the restored file", result.stderr)

    def test_each_observable_failure_stops_the_chain(self):
        for fault, diagnostic in (
            ("delete_noop", "at its original path"),
            ("wrong_space", "one restorable item"),
            ("duplicate", "one restorable item"),
            ("wrong_delete_receipt", "delete receipt differs"),
            ("not_200", "did not confirm"),
            ("web_wrong_bytes", "Web returned different"),
            ("smb_wrong_bytes", "SMB returned different"),
            ("stale_trash", "could not confirm"),
            ("malformed_final_list", "could not confirm"),
            ("extra_final_list", "could not confirm"),
            ("final_list_error", "final recycle-bin listing failed"),
        ):
            with self.subTest(fault=fault):
                result = self.run_fixture("web" if fault == "wrong_delete_receipt" else "smb", fault)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(diagnostic, result.stderr)


if __name__ == "__main__":
    unittest.main()
