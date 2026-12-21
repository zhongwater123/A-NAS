#!/usr/bin/env bash

# verify_system_test_receipt PACKAGE_DIR ABSOLUTE_RECEIPT SELECTED_DEB...
# Check all recorded digests once, including optional records, and require one
# verified entry for each of the selected products. The producer (system-test.sh)
# records bare package basenames with sha256sum -- *.deb.
verify_system_test_receipt() (
  (($# >= 3)) || return 1
  local directory=$1 receipt=$2 checked package name count
  shift 2
  cd -- "$directory" || return 1
  # Let GNU sha256sum parse the receipt and check the bytes. In C locale it
  # prints one "<filename>: OK" line for each successfully verified record.
  checked=$(LC_ALL=C sha256sum --check --strict -- "$receipt" 2>/dev/null) || return 1
  for package in "$@"; do
    name=${package##*/}
    if ! count=$(grep -Fxc -- "$name: OK" <<<"$checked") || [[ "$count" != 1 ]]; then
      printf 'system test receipt needs exactly one verified entry for %s\n' "$name" >&2
      return 1
    fi
  done
)
