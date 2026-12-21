#!/usr/bin/env bash
# Restores the shared workspace's database from one of its daily backups
# (docs/runbooks/restore-workspace-database.md). It runs as the service's
# account, a-nas-workspace, which owns every file it touches, so root only
# stops and starts the service. Root feeds it on stdin, because the account
# cannot read /root:
#
#   runuser -u a-nas-workspace -- bash -s -- prepare DAY < restore-workspace.sh
#   runuser -u a-nas-workspace -- bash -s -- switch STAGE < restore-workspace.sh
#   runuser -u a-nas-workspace -- bash -s -- rollback STAGE < restore-workspace.sh
#
# prepare DAY, while the service runs, decompresses backups/workspace-DAY.db.gz
# into a new private folder STAGE beside the database, checks the copy as a
# workspace database and prints STAGE; when anything fails it leaves nothing.
# The copy keeps the reserve every writer leaves on the data volume
# (internal/capacity), and yields the CPU and the disks to the services.
#
# switch STAGE, with the service stopped, moves workspace.db and its -wal and
# -shm into STAGE/original and the checked copy into their place. rollback
# STAGE, with the service stopped again, moves the files in place into
# STAGE/restored and STAGE/original's back. Only one of them runs at a time in
# a workspace, whichever STAGE it names: a second one fails at once and moves
# nothing. On a failed move, try to put the earlier ones back without replacing
# any file. An incomplete undo requires keeping the service stopped and
# preserving both sets of files.
#
# ANAS_WORKSPACE_ROOT names the folder, as it does for the service.
set -euo pipefail

root=${ANAS_WORKSPACE_ROOT:-/srv/a-nas/data/workspace}
files=(workspace.db workspace.db-wal workspace.db-shm)
# The steps of workspace.db's schema this build has (databaseSchema in
# internal/workspace/store.go, whose tests hold this number to it).
schema_steps=2

die() {
  echo "restore-workspace: $*" >&2
  exit 1
}

# prepare DAY: see above. stage is global: the EXIT trap that removes a
# failed copy runs after the function's locals are gone.
prepare() {
  local day=$1 archive archive_fd opened size total available reserve
  [[ $day =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "DAY is YYYY-MM-DD, not $day"
  archive=backups/workspace-$day.db.gz
  [[ -f $archive ]] || die "there is no $archive; the backups are: $(cd backups && echo workspace-*.db.gz)"
  renice -n 19 -p $$ >/dev/null
  # The lowest best-effort level, not idle, which BFQ starves while the disks
  # stay busy.
  ionice -c 2 -n 7 -p $$ || true
  # Reading the archive through checks it before anything is written. Keep
  # the opened file for both passes, even if its pathname is replaced.
  exec {archive_fd}<"$archive"
  opened=/proc/self/fd/$archive_fd
  size=$(gzip -dc <"$opened" | wc -c)
  read -r total available < <(df -B1 --output=size,avail -- . | tail -n 1)
  reserve=$((total / 20 > 10 << 30 ? total / 20 : 10 << 30))
  ((size < available && available - size >= reserve)) ||
    die "the copy takes $size bytes; $available are free, and $reserve of them stay free"
  umask 077
  stage=$(mktemp -d "$root/restore-XXXXXXXX")
  trap 'rm -f -- "$stage/workspace.db"; rmdir -- "$stage"' EXIT
  trap 'exit 1' HUP INT TERM
  # Open the pinned file again at offset zero without resolving its old name.
  gzip -dc <"$opened" >"$stage/workspace.db"
  exec {archive_fd}<&-
  # The service opens the copy as sqlitedb.Migrate does: version 0 never
  # comes from it, a version up to schema_steps goes forward, and a newer one
  # goes back only with the reverse steps the newer build stored. The tables
  # are looked at only in a version this build knows: a newer one has its
  # own until those steps run.
  python3 - "$stage/workspace.db" "$schema_steps" <<'PY'
import sqlite3
import sys
from pathlib import Path

steps = int(sys.argv[2])
db = sqlite3.connect(Path(sys.argv[1]).as_uri() + "?immutable=1&mode=ro", uri=True)
if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
    sys.exit("workspace backup failed SQLite integrity_check")
version = db.execute("PRAGMA user_version").fetchone()[0]
if version < 1:
    sys.exit(f"workspace backup is at schema version {version}, which the workspace never writes")
if version > steps:
    reverse = db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_downgrades'").fetchone()
    stored = reverse and db.execute(
        "SELECT count(*) FROM schema_downgrades WHERE version > ? AND version <= ?", (steps, version)
    ).fetchone()[0]
    if stored != version - steps:
        sys.exit(f"workspace backup is at schema version {version} without the steps back to {steps}, this build's")
else:
    db.execute("SELECT id, latest_version FROM pages LIMIT 0")
    db.execute("SELECT page_id, version FROM versions LIMIT 0")
db.close()
PY
  trap - EXIT
  echo "$stage"
}

# staged STAGE: STAGE is a folder prepare made, which stage then names, and
# the service is stopped, since it holds the database open while it runs.
staged() {
  local state
  # Lock the workspace directory inode, not a particular prepared stage.
  # The open descriptor stays in the shell through the swap and any undo.
  exec {restore_lock_fd}<. || die "could not open $root for restore locking"
  flock -n -E 75 "$restore_lock_fd" || {
    if [[ $? == 75 ]]; then
      die "another workspace restore is already switching or rolling back"
    fi
    die "could not lock $root for a switch or rollback"
  }
  stage=$(cd -P -- "$1" 2>/dev/null && pwd) && [[ ! -L ${1%/} && ${stage%/*} == "$(pwd -P)" && ${stage##*/} == restore-* ]] ||
    die "$1 is not a folder prepare made in $root"
  state=$(systemctl is-active anas-workspace.service) || true
  [[ $state == inactive || $state == failed ]] || die "anas-workspace.service is ${state:-unknown}: stop it first"
}

# swap ASIDE FROM: moves the database's files into the new folder ASIDE, then
# FROM's into their place. A hangup, an interrupt or a closed log pipe does not
# stop it halfway: the renames take a moment, and half of them would leave the
# database split between two folders.
swap() {
  local aside=$1 from=$2 file moved=() placed=()
  trap '' HUP INT TERM PIPE
  mkdir -m 0700 -- "$aside" || die "$aside exists: this was done already"
  for file in "${files[@]}"; do
    [[ -e $file ]] || continue
    mv -T -- "$file" "$aside/$file" || undo "could not move $file aside"
    moved+=("$file")
  done
  for file in "${files[@]}"; do
    [[ -e $from/$file ]] || continue
    mv -T -- "$from/$file" "$file" || undo "could not move $from/$file into place"
    placed+=("$file")
  done
}

# GNU mv may return success for a skipped no-clobber move. Check that the
# source is gone and the destination exists, including dangling symlinks.
undo_move() {
  mv -nT -- "$1" "$2" && [[ ! -e "$1" && ! -L "$1" && ( -e "$2" || -L "$2" ) ]]
}

unfinished_swap() {
  die "$1; keep the service stopped and preserve $root and $stage; do not retry"
}

# undo REASON: first return all placed files, and only then restore the files
# moved aside. If a reverse move fails, stop rather than mixing the two sets.
# Remove the aside directory only after both phases can be confirmed.
undo() {
  local file
  for file in "${placed[@]}"; do
    undo_move "$file" "$from/$file" || unfinished_swap "$1, and could not put back $file"
  done
  for file in "${moved[@]}"; do
    undo_move "$aside/$file" "$file" || unfinished_swap "$1, and could not put back $aside/$file"
  done
  rmdir -- "$aside" || unfinished_swap "$1; the moves were undone but could not remove $aside"
  die "$1; the files are back where they were"
}

cd -- "$root"
case "${1:-} $#" in
  "prepare 2") prepare "$2" ;;
  "switch 2")
    staged "$2"
    [[ -f $stage/workspace.db ]] || die "$stage holds no prepared copy"
    swap "$stage/original" "$stage"
    echo "switched; the replaced files are in $stage/original"
    ;;
  "rollback 2")
    staged "$2"
    [[ -d $stage/original ]] || die "$stage was never switched"
    # Until switch moves the prepared primary, the live WAL or SHM may
    # still belong to the original, not the restored database.
    [[ ! -e $stage/workspace.db && ! -L $stage/workspace.db ]] ||
      die "switch did not finish; keep the service stopped and preserve $root and $stage"
    # The first rollback took original's files away, so say what happened
    # rather than that there never were any.
    [[ ! -e $stage/restored ]] ||
      die "$stage/restored exists: a rollback already ran here; nothing was moved now"
    [[ -f $stage/original/workspace.db ]] ||
      die "$stage/original holds no original workspace.db to roll back to; the database in place was not changed"
    swap "$stage/restored" "$stage/original"
    echo "rolled back; the restored files are in $stage/restored"
    ;;
  *) die "usage: restore-workspace.sh prepare DAY | switch STAGE | rollback STAGE" ;;
esac
