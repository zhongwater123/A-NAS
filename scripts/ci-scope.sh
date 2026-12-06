#!/usr/bin/env bash
# Prints docs-only=true for GITHUB_OUTPUT when a pull request changes only
# documentation, so CI checks the documents and skips the builds and tests;
# prints docs-only=false otherwise, and always for a push to main.
#
# Documentation is Markdown and pictures under docs/, a Markdown file at the
# root, and the project skills' Markdown under .agents/skills/ and its copy in
# .claude/skills/ (AGENTS.md). Markdown elsewhere ships with the product (the
# assistant's skills, the app catalog's notices) and counts as code. So does
# any other file under docs/: the checks that take every tracked file of a
# kind, such as ShellCheck for *.sh and gofmt for *.go, would read it there
# too. A failure prints nothing, and CI then runs every check.
#
# This answer switches three required checks off, so every rule here has a
# case in scripts/test_ci_scope.py (make ops-check): add one with a rule.
#
# Usage: scripts/ci-scope.sh EVENT
# EVENT is GITHUB_EVENT_NAME. For a pull request, run it on the merge commit
# that actions/checkout checks out: its first parent is the base branch, so the
# difference to it is the pull request's change.
set -euo pipefail

event=${1:?usage: scripts/ci-scope.sh EVENT}
if [[ $event != pull_request ]]; then
  echo docs-only=false
  exit 0
fi

# --no-renames lists both ends of a move, so a file moved into docs/ still
# counts where it came from. Unusual names stay quoted and count as code.
changed=$(git -c core.quotePath=false diff --name-only --no-renames HEAD^1 HEAD)
if [[ -z $changed ]]; then
  echo docs-only=false
  exit 0
fi

docs_only=true
while IFS= read -r path; do
  case $path in
    docs/*.md | docs/*.png | docs/*.jpg | docs/*.jpeg | docs/*.webp | docs/*.gif | docs/*.svg) ;;
    .agents/skills/*.md | .claude/skills/*.md) ;;
    */*) docs_only=false ;;
    *.md) ;;
    *) docs_only=false ;;
  esac
done <<<"$changed"
echo "docs-only=$docs_only"
