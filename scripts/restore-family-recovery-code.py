"""Import a guardian-issued code digest from an isolated, verified family backup."""
import argparse
import secrets
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


def transfer(source: Path, target: Path) -> None:
    if source.samefile(target):
        raise ValueError("choose separate backup and live databases")
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as backup:
        row = backup.execute("""
            SELECT created_at, created_by, recovery_hash FROM family WHERE id = 1
            AND EXISTS (SELECT 1 FROM members WHERE guardian = 1)
        """).fetchone()
    if row is None or not isinstance(row[2], bytes) or len(row[2]) != 32:
        raise ValueError("backup needs a code issued by its guardian")
    created, founder, digest = row
    with closing(sqlite3.connect(target.resolve().as_uri() + "?mode=rw", uri=True)) as live, live:
        live.execute("BEGIN IMMEDIATE")
        result = live.execute("""
            UPDATE family SET recovery_hash = ? WHERE id = 1 AND created_at = ?
            AND created_by = ? AND recovery_hash IS NULL AND NOT EXISTS (SELECT 1 FROM members)
        """, (digest, created, founder))
        if result.rowcount != 1:
            raise ValueError("target must be the same empty family that has never issued a code")
        live.execute("""
            INSERT INTO audit_events(id, actor_user_id, action, resource_type, resource_id, occurred_at, detail)
            VALUES (?, 'system', 'family.recovery_code_imported', 'family', '', ?, '')
        """, ("audit_" + secrets.token_hex(16), datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f000Z")))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verified_backup", type=Path)
    parser.add_argument("empty_family", type=Path)
    args = parser.parse_args()
    transfer(args.verified_backup, args.empty_family)
