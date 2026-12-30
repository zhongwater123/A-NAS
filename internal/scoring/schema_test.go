package scoring

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

func TestDatabaseStepsHaveWorkingDowns(t *testing.T) {
	sqlitedbtest.CheckReversible(t, schema, func(path string) (*sql.DB, error) {
		return sqlitedb.Open(path, sqlitedb.Options{Durable: true})
	})
}

// Deleting a batch finds its photos' claims and checks its previews by an
// index (schemaV7). Ratings are never deleted, so what points at a rating
// needs none.
func TestDeletingABatchFindsWhatPointsAtItByIndex(t *testing.T) {
	db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "scoring.db"), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := sqlitedb.Migrate(context.Background(), db, schema); err != nil {
		t.Fatal(err)
	}
	got := sqlitedbtest.UnindexedForeignKeys(t, db)
	want := []string{"ratings(repeat_of) -> ratings", "ratings(replaces) -> ratings"}
	if !slices.Equal(got, want) {
		t.Fatalf("foreign keys without an index: %q, want only %q", got, want)
	}
}
