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

// A catalog keeps its rows on the way from any earlier version to this one,
// back and here again. Two early builds each had a step two of their own, so
// a catalog of the preview has the third step in the place of the second.
func TestEarlierCatalogsKeepTheirRowsUpAndDown(t *testing.T) {
	steps := databaseSchema.Steps
	for name, from := range map[string][]sqlitedb.Step{
		"the baseline": nil, "step one": steps[:1], "step two": steps[:2], "the preview": {steps[0], steps[2]},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "files.db"), sqlitedb.Options{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			earlier := databaseSchema
			earlier.Steps = from
			if err := sqlitedb.Migrate(ctx, db, earlier); err != nil {
				t.Fatal(err)
			}
			if _, err := db.ExecContext(ctx, `INSERT INTO snapshot_schedules
(space_id, enabled, frequency, minute_of_day, weekday, keep, updated_by, updated_at, last_status, last_snapshot_id)
VALUES('a', 1, 'daily', 180, 0, 9, 'user', '2026-10-10T00:00:00Z', 'succeeded', 'prior');
INSERT INTO snapshots(id, space_id, name, created_by, created_at) VALUES('s', 'a', 'first', 'owner', 'now');
INSERT INTO snapshot_entries(id, snapshot_id, name, kind, size_bytes, backend_key) VALUES('e', 's', 'photo', 'file', 12, 'key');`); err != nil {
				t.Fatal(err)
			}
			down := databaseSchema
			down.Steps = steps[:min(len(from), 2)]
			for _, schema := range []sqlitedb.Schema{databaseSchema, down, databaseSchema} {
				if schema.Steps == nil || len(schema.Steps) < len(steps) {
					err = sqlitedb.Migrate(ctx, db, schema)
				} else {
					err = (&Store{db: db}).migrate(ctx)
				}
				if err != nil {
					t.Fatal(err)
				}
				var row string
				if err := db.QueryRowContext(ctx, `SELECT p.enabled || p.frequency || p.minute_of_day || p.keep || p.last_status || p.last_snapshot_id
|| s.name || e.name || e.size_bytes || e.backend_key FROM snapshot_schedules p JOIN snapshots s JOIN snapshot_entries e`).Scan(&row); err != nil {
					t.Fatal(err)
				}
				if row != "1daily1809succeededpriorfirstphoto12key" {
					t.Errorf("after migrating to step %d the rows are %s", len(schema.Steps), row)
				}
			}
			var revision, indexes int
			if err := db.QueryRowContext(ctx, `SELECT cadence_revision, (SELECT count(*) FROM sqlite_schema
WHERE type = 'index' AND name IN ('entries_by_trash', 'snapshot_entries_by_parent')) FROM snapshot_schedules`).Scan(&revision, &indexes); err != nil {
				t.Fatal(err)
			}
			if revision != 0 || indexes != 2 {
				t.Errorf("revision = %d with %d indexes, want 0 with both", revision, indexes)
			}
		})
	}
}

// A snapshot holds a row for every file of its space, and restoring one asks
// for its folders one after another: each must read its own rows only.
func TestAFolderOfASnapshotIsReadWithoutTheWholeSnapshot(t *testing.T) {
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	var id, parent, unused int
	var plan string
	if err := store.db.QueryRowContext(t.Context(), "EXPLAIN QUERY PLAN SELECT * FROM snapshot_entries WHERE snapshot_id = ? AND parent_id = ? ORDER BY kind, name COLLATE NOCASE",
		"snapshot", "folder").Scan(&id, &parent, &unused, &plan); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan, "(snapshot_id=? AND parent_id=?)") {
		t.Errorf("plan = %q, want a search by folder", plan)
	}
}
