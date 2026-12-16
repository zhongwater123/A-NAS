package files

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

func TestDatabaseStepsHaveWorkingDowns(t *testing.T) {
	sqlitedbtest.CheckReversible(t, databaseSchema, func(path string) (*sql.DB, error) {
		return sqlitedb.Open(path, sqlitedb.Options{})
	})
}

func TestScheduleRevisionMigrationKeepsScheduleAndReceipt(t *testing.T) {
	ctx := t.Context()
	db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "files.db"), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error(err)
		}
	})
	old := databaseSchema
	old.Steps = nil
	if err := sqlitedb.Migrate(ctx, db, old); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO snapshot_schedules
        (space_id, enabled, frequency, minute_of_day, weekday, keep, updated_by, updated_at, last_status, last_snapshot_id)
        VALUES ('a', 1, 'daily', 180, 0, 9, 'user', '2026-10-10T00:00:00Z', 'succeeded', 'prior')`); err != nil {
		t.Fatal(err)
	}
	for _, schema := range []sqlitedb.Schema{databaseSchema, old, databaseSchema} {
		if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
			t.Fatal(err)
		}
		var count int
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM snapshot_schedules WHERE space_id='a'
            AND enabled=1 AND minute_of_day=180 AND keep=9 AND last_status='succeeded' AND last_snapshot_id='prior'`).Scan(&count); err != nil || count != 1 {
			t.Fatalf("after migration to %d: matching schedules = %d, err = %v", len(schema.Steps), count, err)
		}
		if len(schema.Steps) != 0 {
			if err := db.QueryRowContext(ctx, "SELECT cadence_revision FROM snapshot_schedules WHERE space_id='a'").Scan(&count); err != nil || count != 0 {
				t.Fatalf("revision = %d, err = %v", count, err)
			}
		}
	}
}

// A snapshot holds a row for every file of its space, and restoring one asks
// for its folders one after another: each must read its own rows only.
func TestAFolderOfASnapshotIsReadWithoutTheWholeSnapshot(t *testing.T) {
	ctx := t.Context()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	var id, parent, unused int
	var plan string
	if err := store.db.QueryRowContext(ctx, "EXPLAIN QUERY PLAN SELECT * FROM snapshot_entries WHERE snapshot_id = ? AND parent_id = ? ORDER BY kind, name COLLATE NOCASE",
		"snapshot", "folder").Scan(&id, &parent, &unused, &plan); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan, "(snapshot_id=? AND parent_id=?)") {
		t.Fatalf("plan = %q, want a search by folder", plan)
	}
}

// Both early builds used step two. The same database must survive a
// downgrade to the shipped step two and another upgrade, with its rows.
func TestSnapshotPreviewIndexFollowsTrashIndex(t *testing.T) {
	for _, preview := range []bool{false, true} {
		ctx := t.Context()
		db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "files.db"), sqlitedb.Options{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.Close() })
		previous := databaseSchema
		previous.Steps = previous.Steps[:2]
		initial := previous
		if preview {
			initial.Steps = []sqlitedb.Step{previous.Steps[0], databaseSchema.Steps[2]}
		}
		if err := sqlitedb.Migrate(ctx, db, initial); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, `INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES('s','space','first','owner','now');
        INSERT INTO snapshot_entries(id,snapshot_id,name,kind,size_bytes,backend_key) VALUES('e','s','photo','file',12,'key')`); err != nil {
			t.Fatal(err)
		}
		store := &Store{db: db}
		for _, indexes := range []int{2, 1, 2} {
			if indexes == 1 {
				err = sqlitedb.Migrate(ctx, db, previous)
			} else {
				err = store.migrate(ctx)
			}
			if err != nil {
				t.Fatal(err)
			}
			var count, size int
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN ('entries_by_trash','snapshot_entries_by_parent')").Scan(&count); err != nil || count != indexes {
				t.Fatalf("preview %v: indexes=%d want %d, err=%v", preview, count, indexes, err)
			}
			if err := db.QueryRowContext(ctx, "SELECT size_bytes FROM snapshot_entries WHERE id='e'").Scan(&size); err != nil || size != 12 {
				t.Fatalf("size=%d err=%v", size, err)
			}
		}
	}
}
