# shellcheck shell=bash
# The two file origins exercise the same per-user recycle bin. The fixture
# lives in Alice's private share, and all requests are as Alice.
# shellcheck disable=SC2317,SC2329 # invoked by the system-test wrapper (SC2317 in older ShellCheck)
recycle_round_trip() ( # API SPACE CSRF HOME ORIGIN NAME FIXTURE [WEB_ENTRY_ID]
  local recycle_api_origin=$1 space=$2 csrf=$3 home=$4
  shift 4
  local origin=$1 name=$2 fixture=$3 web_entry_id=${4:-}
  local reply listing item trash_id entry_id body work status
  local trash_url=$recycle_api_origin/api/v1/trash

  case $origin in
    web)
      reply=$(curl -fsS --max-time 15 -X DELETE -b /tmp/alice.jar -H "X-CSRF-Token: $csrf" \
        "$recycle_api_origin/api/v1/files/$web_entry_id") || return 1
      ;;
    smb)
      smb alice alice "del $name" || return 1
      ;;
    *) return 1 ;;
  esac
  [[ ! -e "$home/$name" ]] || { echo "delete left $name at its original path" >&2; return 1; }
  in_trash alice "$home" "$fixture" || { echo "the deleted bytes are not in Alice's recycle bin" >&2; return 1; }

  listing=$(curl -fsS --max-time 15 -b /tmp/alice.jar "$trash_url") || return 1
  item=$(jq -ces --arg name "$name" --arg space "$space" '
    select(length == 1) | .[0].items | arrays | map(select(.name == $name and .spaceId == $space))
    | select(length == 1) | .[0]
    | select(.kind == "file" and .originalPath == "" and .originalGone == false)
  ' <<<"$listing") || { echo "Web did not list one restorable item from Alice's share" >&2; return 1; }
  trash_id=$(jq -er '.id | strings | select(length > 0)' <<<"$item") || return 1
  entry_id=$(jq -er '.entryId | strings | select(length > 0)' <<<"$item") || return 1
  if [[ $origin == web ]]; then
    jq -es --arg trash "$trash_id" --arg entry "$web_entry_id" 'length == 1 and (.[0] | .id == $trash and .entryId == $entry)' \
      <<<"$reply" >/dev/null && [[ $entry_id == "$web_entry_id" ]] || {
        echo "the Web delete receipt differs from the item in the recycle bin" >&2
        return 1
      }
  fi

  work=$(mktemp -d) || return 1
  trap 'rm -rf -- "$work"' EXIT
  body=$(jq -cn --arg name "$name" '{name:$name}') || return 1
  status=$(curl -fsS --max-time 15 -b /tmp/alice.jar -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    -d "$body" -o "$work/restore.json" -w '%{http_code}' "$trash_url/$trash_id/restore") || return 1
  if [[ $status != 200 ]] || ! jq -es --arg id "$entry_id" --arg name "$name" --arg space "$space" '
    length == 1 and (.[0] | .id == $id and .name == $name and .spaceId == $space
      and .kind == "file" and (.parentId // "") == "")
  ' "$work/restore.json" >/dev/null; then
    echo "the Web restore did not confirm the original file and location" >&2
    return 1
  fi

  curl -fsS --max-time 15 -b /tmp/alice.jar -o "$work/web" "$recycle_api_origin/api/v1/files/$entry_id/content" || {
    echo "Web could not open the restored file" >&2
    return 1
  }
  cmp -s -- "$fixture" "$work/web" || { echo "Web returned different restored bytes" >&2; return 1; }
  smb alice alice "get $name $work/smb" || return 1
  cmp -s -- "$fixture" "$work/smb" || { echo "SMB returned different restored bytes" >&2; return 1; }
  listing=$(curl -fsS --max-time 15 -b /tmp/alice.jar "$trash_url") || {
    echo "the final recycle-bin listing failed" >&2
    return 1
  }
  jq -es --arg id "$trash_id" '
    length == 1 and (.[0].items | type == "array"
      and all(.[]; (.id | type == "string" and length > 0) and .id != $id))
  ' <<<"$listing" >/dev/null || { echo "could not confirm the restored item left the recycle bin" >&2; return 1; }
)
