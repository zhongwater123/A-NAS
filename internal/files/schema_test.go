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

// Venus v2 builds made the table of selected NAS videos as step one, before
// it followed the released steps. Their database gets every step and keeps
// the members' selections, which its projects read their videos by, also
// when a released build, which took step one as its own, opened it between.
func TestNASSelectionsMadeAsStepOneAreKept(t *testing.T) {
	venus := databaseSchema
	venus.Steps = databaseSchema.Steps[3:]
	released := databaseSchema
	released.Steps = databaseSchema.Steps[:3]
	for name, between := range map[string][]sqlitedb.Schema{"directly": nil, "after a released build": {released}} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "files.db"), sqlitedb.Options{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			for _, schema := range append([]sqlitedb.Schema{venus}, between...) {
				if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := db.ExecContext(ctx, `INSERT INTO entries(id,space_id,name,kind,relative_path,inode,size_bytes,modified_at)
					VALUES('entry','space','a.mp4','file','a.mp4',7,12,'now');
				INSERT INTO nas_video_selections VALUES('entry','owner',7,9)`); err != nil {
				t.Fatal(err)
			}
			store := &Store{db: db}
			// Opening it again changes nothing.
			for range 2 {
				if err := store.migrate(ctx); err != nil {
					t.Fatal(err)
				}
				var version, downs, selections int
				if err := db.QueryRowContext(ctx, `SELECT (SELECT user_version FROM pragma_user_version), (SELECT count(*) FROM schema_downgrades),
					(SELECT count(*) FROM nas_video_selections WHERE entry_id='entry' AND owner_id='owner' AND inode=7 AND changed_ns=9)`).Scan(&version, &downs, &selections); err != nil {
					t.Fatal(err)
				}
				if version != len(databaseSchema.Steps) || downs != version || selections != 1 {
					t.Fatalf("version = %d with %d downs, %d selections", version, downs, selections)
				}
				if _, err := db.ExecContext(ctx, "SELECT cadence_revision FROM snapshot_schedules"); err != nil {
					t.Fatal(err)
				}
			}
			// The released build before step four takes the table away, and
			// one before the steps takes back the rest.
			before := databaseSchema
			before.Steps = nil
			for _, older := range []sqlitedb.Schema{released, before} {
				if err := sqlitedb.Migrate(ctx, db, older); err != nil {
					t.Fatal(err)
				}
				var left int
				if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema WHERE name = 'nas_video_selections'").Scan(&left); err != nil || left != 0 {
					t.Fatalf("tables left = %d, %v", left, err)
				}
			}
		})
	}
}
