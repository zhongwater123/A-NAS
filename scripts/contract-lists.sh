#!/usr/bin/env bash
# Fails when one of the contract's lists of known gaps
# (internal/httpapi/testdata) has a line that the base of the change lacks:
# the tests there hold each list to what a run finds, and cannot see a line
# added to make them pass (docs/development/api-contract.md, 服务端的契约测试).
#
# The base is the commit the change started from: for a pull request in CI the
# first parent of the merge commit that actions/checkout checks out, elsewhere
# the commit where the branch left origin/main. Where there is no Git history
# to compare with (a copy of the files, a clone without origin/main) it says
# so and passes; in CI for a pull request the parent has to be there
# (fetch-depth: 2), and it fails without.
#
# Usage: scripts/contract-lists.sh
set -euo pipefail

lists=(
  internal/httpapi/testdata/unchecked-operations.txt
  internal/httpapi/testdata/contract-findings.txt
)

if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
  if ! base=$(git rev-parse --verify --quiet 'HEAD^1'); then
    echo "contract lists: the parent of the merge commit is not here; check out with fetch-depth: 2" >&2
    exit 1
  fi
elif ! base=$(git merge-base HEAD origin/main 2>/dev/null); then
  echo "contract lists: not compared, no Git history with origin/main here"
  exit 0
fi

# The lines of a list that name something: no comments, no empty lines.
entries() { { grep -v -E '^(#|[[:space:]]*$)' || true; } | sort -u; }

status=0
for list in "${lists[@]}"; do
  # A list the base does not have is new as a whole; one that is gone has
  # nothing left to add.
  git cat-file -e "$base:$list" 2>/dev/null || continue
  [[ -f $list ]] || continue
  added=$(comm -13 <(git show "$base:$list" | entries) <(entries <"$list"))
  if [[ -n $added ]]; then
    {
      echo "$list has lines that its base ($(git rev-parse --short "$base")) does not have."
      echo "The list only gets shorter. Close the gap instead: a test with a checked success,"
      echo "the status in the contract, or the answer put right."
      while IFS= read -r line; do echo "  $line"; done <<<"$added"
    } >&2
    status=1
  fi
done
exit $status
