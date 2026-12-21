#!/usr/bin/env bash
# Trial text search for the compute Worker. Use Linux x86_64, Python 3.13 and uv.
# bash scripts/venus-trial/content/prepare-jd.sh /path/to/content-trial
# Fetches ~320 MB. Keep weights and dependencies on the trial host.
# The compute image already supplies NumPy and Pillow. Mount jd and jd-deps
# read-only, set ANAS_JD_MODEL=/jd and append /jd:/jd-deps to PYTHONPATH.
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/../../.." && pwd)
out=${1:?supply the trial content directory}
mkdir -p "$out"
if [[ -e "$out/jd" || -e "$out/jd-deps" ]]; then
  echo "Use a fresh directory for the search model and dependencies" >&2
  exit 1
fi
tmp=$(mktemp -d "$out/.jd-XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT

# The repository builder checks all three inputs and the finished archive
# against fixed digests. It only reads the dictionary and Jieba source files.
fetch() {
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 900 "$1" -o "$tmp/$2"
}
hub=https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/7999e1d3359715c523056ef9478215996d62a620
fetch "$hub/model.safetensors" complete.safetensors
fetch "$hub/tokenizer.json" tokenizer.json
fetch https://pypi.org/pypi/jieba/0.42.1/json jieba.json
jieba=$(jq -er '.urls[] | select(.filename == "jieba-0.42.1.tar.gz") | .url' "$tmp/jieba.json")
[[ "$jieba" == https://files.pythonhosted.org/* ]]
fetch "$jieba" jieba-0.42.1.tar.gz
python3 "$repo/ai/eval/videocut_prepare_jd.py" "$tmp" "$tmp/jieba-0.42.1.tar.gz" "$tmp/videocut-jd.tar"
tar -xf "$tmp/videocut-jd.tar" -C "$tmp"

# Extract only the CPU inference dependencies from the project's hash lock.
awk '/^[[:alnum:]]/ {
  keep = ($0 ~ /^(torch @ |(tokenizers|safetensors|typing-extensions|filelock|setuptools|sympy|mpmath|networkx|jinja2|markupsafe|fsspec)==)/)
} keep {print}' "$repo/ai/requirements.txt" >"$tmp/requirements.txt"
UV_HTTP_TIMEOUT=180 uv pip install --no-cache --no-deps --require-hashes --only-binary=:all: \
  --python 3.13 --target "$tmp/deps" -r "$tmp/requirements.txt"
mv -T "$tmp/videocut-jd" "$out/jd"
mv -T "$tmp/deps" "$out/jd-deps"
