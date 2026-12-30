package media

import (
	"database/sql"
	"path/filepath"
	"slices"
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

// Deleting a video looks up what points at it by an index, not by reading
// whole tables (databaseSchema's first step).
func TestWhatPointsAtAVideoIsFoundByIndex(t *testing.T) {
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "media.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	if missing := sqlitedbtest.UnindexedForeignKeys(t, store.db); len(missing) != 0 {
		t.Errorf("foreign keys without an index: %q", missing)
	}
	// videos_forget and shows_forget delete by target_id.
	for _, table := range []string{"favorites", "collection_members"} {
		plan := queryPlan(t, store.db, "DELETE FROM "+table+" WHERE target_id = ?", "video")
		if !slices.ContainsFunc(plan, func(step string) bool { return strings.Contains(step, "USING") && strings.Contains(step, "INDEX") }) {
			t.Errorf("forgetting a video's %s reads %q, want an index", table, plan)
		}
	}
}

// queryPlan returns the steps of SQLite's plan for a statement.
func queryPlan(t *testing.T, db *sql.DB, statement string, args ...any) []string {
	t.Helper()
	rows, err := db.Query("EXPLAIN QUERY PLAN "+statement, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return plan
}
