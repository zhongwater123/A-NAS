#!/usr/bin/env bash
# Run from the checkout root after web-build. The PR checkout is the test
# merge, so build its base once and reuse the merge build as the other side.
set -euo pipefail
base=${1:?expected the base commit}
inputs=(web internal/media/sidecar-extensions.json internal/mediatype)
if git diff --quiet "$base" HEAD -- "${inputs[@]}"; then
    echo "首屏 JavaScript 构建输入未变，跳过基线构建。"
    exit 0
fi

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
git archive "$base" "${inputs[@]}" internal/webui/dist/.keep | tar -x -C "$dir"
if cmp -s web/package-lock.json "$dir/web/package-lock.json" && cmp -s web/package.json "$dir/web/package.json"; then
    ln -s "$PWD/web/node_modules" "$dir/web/node_modules"
else
    (cd "$dir/web" && npm ci --no-audit --no-fund) >&2
fi
# Use the same version string in both builds.
export VITE_ANAS_VERSION
VITE_ANAS_VERSION=$(scripts/release-version.sh)
(cd "$dir/web" && node node_modules/vite/bin/vite.js build --logLevel error) >&2
node web/first-load-report.js "$dir/internal/webui/dist" internal/webui/dist
