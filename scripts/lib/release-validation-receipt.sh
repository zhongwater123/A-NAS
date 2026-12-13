#!/usr/bin/env bash

# Compare the whole matching line, so a second, even empty version record
# cannot disappear when command substitution removes trailing newlines.
verify_release_product_version() {
  local receipt=$1 version=$2 recorded
  [[ -n "$version" ]] || return 1
  recorded=$(sed -n '/^product_version=/p' "$receipt") || return 1
  [[ "$recorded" == "product_version=$version" ]]
}
