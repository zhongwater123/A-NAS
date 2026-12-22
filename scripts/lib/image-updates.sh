# shellcheck shell=bash
# What scripts/build-image.sh keeps in UPDATES from release to release: the
# last sequence it published, the files that its release files still name, and
# what may go. Both halves of that script source this file. It defines
# functions only; the caller supplies the private scratch directory inputs.
# They count on the script's errexit and inherit_errexit.

# above A B: sequence A is above B. Compared as text: the name of a leftover
# need not fit in Bash arithmetic.
above() {
  ((${#1} > ${#2})) || { ((${#1} == ${#2})) && [[ "$1" > "$2" ]]; }
}

# published_sequence UPDATES: prints the last sequence that UPDATES published,
# or 0 when it published none. Output without a record of its sequence is an
# error: nothing says which of it was published.
published_sequence() {
  local updates=$1 receipt=$1/index/sequence last dir file
  for dir in "$updates/index" "$updates/product" "$updates/install"; do
    if [[ -e "$dir" || -L "$dir" ]]; then
      [[ -d "$dir" && -r "$dir" && -x "$dir" ]] || { echo "cannot inspect $dir" >&2; return 2; }
    fi
  done
  if [[ -e "$receipt" || -L "$receipt" ]]; then
    [[ -f "$receipt" ]] || { echo "invalid sequence file $receipt" >&2; return 2; }
    last=$(cat "$receipt")
    [[ "$last" =~ ^[1-9][0-9]*$ ]] || { echo "invalid sequence in $receipt" >&2; return 2; }
    echo "$last"
    return
  fi
  for file in "$updates/product/SHA256SUMS" "$updates/product/SHA256SUMS.gpg" "$updates"/install/a-nas_*.raw.zst; do
    [[ -e "$file" || -L "$file" ]] || continue
    if [[ $file == "$updates/install/"* && ! ${file##*/} =~ ^a-nas_[1-9][0-9]*[.]raw[.]zst$ ]]; then
      continue
    fi
    echo "missing $receipt for existing image output; restore it from a verified backup or use a new UPDATES directory" >&2
    return 2
  done
  echo 0
}

# reusable PUBLISHED GENERATION FILE...: generation GENERATION, which the
# index names, was published and its files are there. The builder writes
# index/base and index/content before the host publishes index/sequence. After
# a failure they can name an unpublished generation, even one a retry has
# since overwritten with a partial file. Rebuild those entries, including when
# skipping the failed sequence altogether.
reusable() {
  local published=$1 generation=$2 file
  shift 2
  [[ $generation =~ ^[1-9][0-9]*$ ]] || return 1
  if above "$generation" "$published"; then return 1; fi
  for file in "$@"; do
    [[ -f "$file" && -s "$file" ]] || return 1
  done
}

# discard_unpublished_products UPDATES LAST: removes the products above LAST.
# Failed attempts can leave product files that a later signing run would
# advertise as updates.
discard_unpublished_products() {
  local updates=$1 last=$2 file
  for file in "$updates"/product/a-nas-product_*.raw "$updates"/product/a-nas-release_*.json; do
    [[ ${file##*/} =~ ^a-nas-(product|release)_([1-9][0-9]*)[.](raw|json)$ ]] || continue
    if above "${BASH_REMATCH[2]}" "$last"; then rm -f -- "$file"; fi
  done
}

# retain_images UPDATES: adds every file that a release file in UPDATES names
# to the caller's associative array retained. A retained release can reuse a
# much older base or content image, which its number alone would let go. Fails
# when a release file cannot be read.
retain_images() {
  local updates=$1 manifest names name
  for manifest in "$updates"/product/a-nas-release_*.json; do
    [[ ${manifest##*/} =~ ^a-nas-release_[1-9][0-9]*[.]json$ ]] || continue
    names=$(jq -er '.files | if type == "object" and length > 0 then keys[] else error("invalid release file inventory") end' "$manifest") || return 1
    while IFS= read -r name; do
      [[ -n "$name" ]] && retained["$name"]=1
    done <<<"$names"
  done
}

# prune_images UPDATES LAST PHASE ROLE...: removes the base images beyond the
# three newest and each content ROLE's beyond the two newest, but none in
# retained. PHASE early, before the build, takes only those above LAST, which
# failed attempts left; signed, after it, takes any.
prune_images() {
  local updates=$1 last=$2 phase=$3 kind role
  shift 3
  for kind in usr.raw.xz efi; do
    prune_unreferenced_images "$updates" "$last" "$phase" os "a-nas_*.$kind" 3
  done
  for role; do
    prune_unreferenced_images "$updates" "$last" "$phase" "content-$role" "a-nas-content-${role}_*.raw" 2
  done
}

# prune_unreferenced_images UPDATES LAST PHASE DIR PATTERN KEEP: one kind of
# prune_images: what matches PATTERN in UPDATES/DIR, but the KEEP newest.
prune_unreferenced_images() {
  local updates=$1 last=$2 phase=$3 dir=$1/$4 pattern=$5 keep=$6 file generation
  [[ -d "$dir" ]] || return 0
  find "$dir" -maxdepth 1 -name "$pattern" -print0 | sort -zV | head -z -n "-$keep" >"${inputs:?}/prune" || return
  while IFS= read -r -d '' file; do
    [[ ! ${retained["${file#"$updates/"}"]+yes} ]] || continue
    generation=${file##*_}
    generation=${generation%%.*}
    [[ $generation =~ ^[1-9][0-9]*$ ]] || continue
    if [[ $phase == early ]] && ! above "$generation" "$last"; then continue; fi
    rm -f -- "$file"
  done <"$inputs/prune"
}

# retire_products UPDATES LAST SEQUENCE: keeps the five newest products in the
# directory that is signed next. The older ones and their release files move to
# a directory there, which it names in product_stage, until SEQUENCE is
# published (settle_products). The checksum writer reads top-level files only,
# not that directory.
retire_products() {
  local updates=$1 last=$2 sequence=$3 file generation manifest has_manifest
  find "$updates/product" -regextype posix-extended -maxdepth 1 -type f \
    -regex '.*/a-nas-product_[1-9][0-9]*[.]raw' -print0 | sort -zV | head -z -n -5 >"${inputs:?}/retire" || return
  while IFS= read -r -d '' file; do
    generation=${file##*/a-nas-product_}
    manifest=$updates/product/a-nas-release_${generation%.raw}.json
    has_manifest=false
    if [[ -e "$manifest" || -L "$manifest" ]]; then
      [[ -f "$manifest" && ! -L "$manifest" ]] || { echo "cannot retire non-regular manifest $manifest" >&2; return 2; }
      has_manifest=true
    fi
    [[ -n "$product_stage" ]] || product_stage=$(mktemp -d "$updates/product/.retire.$last.$sequence.XXXXXX")
    mv -T -- "$file" "$product_stage/${file##*/}"
    if "$has_manifest"; then mv -T -- "$manifest" "$product_stage/${manifest##*/}"; fi
  done <"$inputs/retire"
}

# settle_products UPDATES LAST SEQUENCE: at the end of the attempt at
# SEQUENCE, what retire_products moved goes for good if it was published, and
# returns if LAST still is the last one. When neither can be told, it stays
# for the operator (docs/runbooks/build-device-image.md).
settle_products() {
  local updates=$1 last=$2 sequence=$3 receipt=$1/index/sequence file observed=''
  [[ -n "$product_stage" ]] || return 0
  if [[ -f "$receipt" ]]; then
    observed=$(cat "$receipt" 2>/dev/null) || observed=''
  elif [[ "$last" == 0 && ! -e "$receipt" && ! -L "$receipt" ]]; then
    observed=0
  fi
  if [[ "$observed" == "$sequence" ]]; then
    rm -rf -- "$product_stage" || echo "could not remove $product_stage" >&2
  elif [[ "$observed" == "$last" ]]; then
    for file in "$product_stage"/*; do
      [[ -e "$file" || -L "$file" ]] || continue
      mv -nT -- "$file" "$updates/product/${file##*/}" || true
    done
    rmdir -- "$product_stage" || echo "could not restore every product file; preserve $product_stage" >&2
  else
    echo "publication receipt unknown; preserve $product_stage until the sequence is verified" >&2
  fi
}
