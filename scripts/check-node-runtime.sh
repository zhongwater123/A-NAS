#!/usr/bin/env bash
# Checks that node, and the Node that npm itself runs, are built for this
# system, before npm installs anything: WSL can put Windows' node or npm on
# PATH from /mnt/c, and an install under it lays native packages for Win32 in
# a Linux tree, which fails only later and stays broken behind npm's stamp.
# npm passes the path of its own Node to what it runs, and a Windows npm shim
# runs its sibling node.exe even with Linux node first on PATH, so that path
# is asked for and run. NPM names npm, as for make.
#
# Usage: scripts/check-node-runtime.sh   (prints a line a check; fails on a gap)
set -uo pipefail

npm=${NPM:-npm}
project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
case $(uname -s) in
  Linux) want=linux ;;
  Darwin) want=darwin ;;
  *) want= ;;
esac
failed=0

# platform LABEL NODE: NODE runs and, where this system names one, is built for it.
platform() {
  local found
  if ! found=$("$2" -p process.platform 2>/dev/null); then
    printf '  [missing] %s: %s does not run\n' "$1" "$2"
    failed=1
  elif [[ -n $want && $found != "$want" ]]; then
    printf '  [missing] %s: %s is built for %s, not %s (put a %s Node first on PATH)\n' "$1" "$2" "$found" "$want" "$want"
    failed=1
  else
    printf '  [ok]      %s: %s (%s)\n' "$1" "$2" "$found"
  fi
}

if command -v node >/dev/null 2>&1; then
  platform node "$(command -v node)"
else
  printf '  [missing] node\n'
  failed=1
fi
if ! command -v "$npm" >/dev/null 2>&1; then
  printf '  [missing] %s\n' "$npm"
  failed=1
elif ! runtime=$(cd "$project_root/web" && "$npm" exec --offline --call 'node -p process.env.npm_node_execpath' 2>/dev/null) || [[ -z $runtime ]]; then
  # A Windows npm under WSL fails here: it cannot run in a Linux folder.
  printf '  [missing] %s: %s cannot say which Node it runs (is it a Windows npm?)\n' "$npm" "$(command -v "$npm")"
  failed=1
else
  platform "$npm's Node" "$runtime"
fi
exit "$failed"
