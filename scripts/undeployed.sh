#!/usr/bin/env bash
# Lists the pull requests merged into REF after the commit that the
# Experimental NAS runs, as Markdown. That commit is the one on the 已部署
# line of docs/status/CURRENT.md as origin/main has it: main is where the line
# is rewritten after each install, and a work tree, a tag or an older commit
# may still name an earlier deployment. The list itself is not kept in any
# document, because it changes with every merge (#191).
#
# Usage: scripts/undeployed.sh [REF]
# REF defaults to origin/main: run `git fetch` first. A REF that the
# deployment already contains lists none; a deployment that shares no history
# with REF is an error. Needs only Git, so it runs in Git Bash on Windows as
# well as in WSL and CI.
set -euo pipefail

# The commit NAME names, or an error that says so.
commit_of() {
  git rev-parse --quiet --verify "$1^{commit}" ||
    { echo "undeployed: $1 is not a commit in this clone; run git fetch" >&2; exit 1; }
}

ref=${1:-origin/main}
tip=$(commit_of "$ref")
main=$(commit_of origin/main)

# The line as deployedCommit in tools/doccheck/main.go matches it.
# shellcheck disable=SC2016 # the backticks are Markdown code, not a command
recorded=$(git cat-file blob "$main:docs/status/CURRENT.md" | sed -n 's/^- 已部署：`\([0-9a-f]\{7,40\}\)`.*/\1/p')
if [[ -z $recorded || $recorded == *$'\n'* ]]; then
  echo "undeployed: docs/status/CURRENT.md on origin/main needs exactly one line starting with - 已部署：\`<commit>\`" >&2
  exit 1
fi
deployed=$(commit_of "$recorded")

# A deployment of a branch that REF has not merged still shares history with
# it; one that shares none would count every merge of REF as undeployed.
git merge-base "$deployed" "$tip" >/dev/null || {
  status=$?
  if ((status == 1)); then echo "undeployed: the deployed commit $recorded shares no history with $ref" >&2; fi
  exit "$status"
}

# One history walk, not another Git process for every subject and body.
# Read NUL-separated fields to keep blank bodies and multiline titles apart.
# Drain every body, even after its first line: a reader quitting early can
# otherwise break Git's pipe and abort the entire report. With pipefail, a
# failed walk cannot publish a partial count or list.
listing=$(
  git log --merges --first-parent --no-show-signature --abbrev=12 -z --format='%h%x00%s%x00%b' "$deployed..$tip" -- |
    while IFS= read -r -d '' hash || [[ -n $hash ]]; do
      if ! IFS= read -r -d '' subject || ! IFS= read -r -d '' body; then
        echo 'undeployed: incomplete merge record' >&2
        exit 1
      fi
      # GitHub puts the PR title on the first nonempty line of the body.
      if [[ $subject =~ ^Merge\ pull\ request\ \#([0-9]+)\  ]]; then
        # Strip only empty lines, not whitespace, without a large here-string:
        # Bash can need a writable temporary directory to read one.
        body=${body#"${body%%[!$'\n']*}"}
        title=${body%%$'\n'*}
        printf '%s\n' "- #${BASH_REMATCH[1]} ${title:-$subject}"
      else
        printf '%s\n' "- $hash $subject"
      fi
    done
)
count=0
if [[ -n $listing ]]; then
  # Every row is nonempty. A genuine error must stop before the header, not
  # masquerade as an empty result.
  count=$(printf '%s\n' "$listing" | grep -c .)
fi
stamp=$(git log -1 --no-show-signature --abbrev=12 --format='%h %cs' "$tip")
tip_hash=${stamp%% *}
tip_date=${stamp#* }
echo "已部署 \`$recorded\` 之后合入 $ref（\`$tip_hash\`，$tip_date）的 PR：$count 个"
echo
if [[ -n $listing ]]; then printf '%s\n' "$listing"; fi
