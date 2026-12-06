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

merges=$(git rev-list --merges --first-parent "$deployed..$tip")
count=$(grep -c . <<<"$merges" || true)
echo "已部署 \`$recorded\` 之后合入 $ref（\`$(git rev-parse --short=12 "$tip")\`，$(git log -1 --format=%cs "$tip")）的 PR：$count 个"
echo
for merge in $merges; do
  subject=$(git log -1 --format=%s "$merge")
  # GitHub's merge commit: "Merge pull request #N from owner/branch", with
  # the pull request's title as the first line of the body.
  if [[ $subject =~ ^Merge\ pull\ request\ \#([0-9]+)\  ]]; then
    title=$(git log -1 --format=%b "$merge" | sed -n '/./{p;q;}')
    echo "- #${BASH_REMATCH[1]} ${title:-$subject}"
  else
    echo "- $(git rev-parse --short=12 "$merge") $subject"
  fi
done
