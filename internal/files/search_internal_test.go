package files

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// visibleSpaces is a Policy that shows one member the spaces it lists.
type visibleSpaces []accounts.Space

func (v visibleSpaces) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return v, nil
}

func (v visibleSpaces) CanAccessSpace(_ context.Context, _ accounts.User, spaceID string, _ bool) (bool, error) {
	for _, space := range v {
		if space.ID == spaceID {
			return true, nil
		}
	}
	return false, nil
}

// TestNameIndexCoversEntriesFromBeforeTheStep opens a catalog that a build
// without File Search filled: the step queues every entry, and the first
// search finds them.
func TestNameIndexCoversEntriesFromBeforeTheStep(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "files.db")
	db, err := sqlitedb.Open(path, sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	older := databaseSchema
	older.Steps = nil
	if err := sqlitedb.Migrate(ctx, db, older); err != nil {
		t.Fatal(err)
	}
	for i := range 1200 {
		if _, err := db.Exec(`INSERT INTO entries(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES (?, 'space:shared', '', ?, 'file', ?, ?, 1, '2026-12-01T00:00:00.000000000Z')`,
			fmt.Sprintf("e%d", i), fmt.Sprintf("旧照片%04d.jpg", i), fmt.Sprintf("旧照片%04d.jpg", i), i+1); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	var pending int
	if err := store.db.QueryRow("SELECT COUNT(*) FROM entry_names_pending").Scan(&pending); err != nil || pending != 1200 {
		t.Fatalf("pending = %d, %v; want every entry", pending, err)
	}
	service := NewLocalService(store, t.TempDir(), visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}},
		Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	result, err := service.SearchNames(ctx, accounts.User{ID: "u"}, "旧照片0007")
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || result.Items[0].Name != "旧照片0007.jpg" || result.Items[0].ModifiedAt.IsZero() {
		t.Fatalf("result = %+v", result)
	}
	if result.Indexing {
		t.Fatal("a search that indexed everything still reports indexing")
	}
}

// TestNameIndexTriggersCatchEveryWriteToEntries writes entries the way the
// service's paths do, as single rows and in bulk, and checks what waits.
func TestNameIndexTriggersCatchEveryWriteToEntries(t *testing.T) {
	ctx := context.Background()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := NewLocalService(store, t.TempDir(), visibleSpaces{{ID: "s", Kind: accounts.SpaceKindShared}},
		Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	exec := func(statement string, args ...any) {
		t.Helper()
		if _, err := store.db.Exec(statement, args...); err != nil {
			t.Fatal(err)
		}
	}
	pending := func() []string {
		t.Helper()
		ids, err := queryStrings(store.db, "SELECT entry_id FROM entry_names_pending ORDER BY entry_id")
		if err != nil {
			t.Fatal(err)
		}
		return ids
	}
	indexAll := func() {
		t.Helper()
		if _, err := service.indexNames(ctx, 1000); err != nil {
			t.Fatal(err)
		}
	}
	const insert = `INSERT INTO entries(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES (?, 's', '', ?, 'file', ?, ?, 1, '2026-12-01T00:00:00.000000000Z')
ON CONFLICT(space_id, inode) DO UPDATE SET name = excluded.name, relative_path = excluded.relative_path`
	exec(insert, "a", "甲.txt", "甲.txt", 1)
	exec(insert, "b", "乙.txt", "乙.txt", 2)
	if got := pending(); fmt.Sprint(got) != "[a b]" {
		t.Fatalf("after inserts pending = %v", got)
	}
	indexAll()
	// The reconcile pass writes every row it sees; an unchanged name, a
	// path change and the recycle bin do not touch the index.
	exec(insert, "a", "甲.txt", "dir/甲.txt", 1)
	exec("UPDATE entries SET relative_path = '.a-nas-trash/x/乙.txt', trashed = 1 WHERE id = 'b'")
	if got := pending(); len(got) != 0 {
		t.Fatalf("path-only writes queued %v", got)
	}
	exec(insert, "a", "丙.txt", "dir/丙.txt", 1)
	exec("DELETE FROM entries WHERE space_id = 's' AND id = 'b'")
	if got := pending(); fmt.Sprint(got) != "[a b]" {
		t.Fatalf("after a rename and a delete pending = %v", got)
	}
	indexAll()
	names, err := queryStrings(store.db, "SELECT folded FROM entry_names ORDER BY folded")
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(names) != "[丙.txt]" {
		t.Fatalf("index holds %v", names)
	}
	var documents int
	if err := store.db.QueryRow("SELECT COUNT(*) FROM entry_name_terms").Scan(&documents); err != nil || documents != 1 {
		t.Fatalf("FTS documents = %d, %v", documents, err)
	}
}

// TestRunNameIndexIndexesUntilStopped runs the background indexer: it
// empties what waits, in batches, and returns once its context ends.
func TestRunNameIndexIndexesUntilStopped(t *testing.T) {
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	for i := range nameIndexBatch + 10 {
		if _, err := store.db.Exec(`INSERT INTO entries(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES (?, 's', '', ?, 'file', ?, ?, 1, '2026-12-01T00:00:00.000000000Z')`, fmt.Sprintf("e%d", i), fmt.Sprintf("n%d", i), fmt.Sprintf("n%d", i), i+1); err != nil {
			t.Fatal(err)
		}
	}
	service := NewLocalService(store, t.TempDir(), visibleSpaces{}, Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		service.RunNameIndex(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)))
		close(stopped)
	}()
	deadline := time.Now().Add(10 * time.Second)
	for {
		var pending, indexed int
		if err := store.db.QueryRow("SELECT (SELECT COUNT(*) FROM entry_names_pending), (SELECT COUNT(*) FROM entry_names)").Scan(&pending, &indexed); err != nil {
			t.Fatal(err)
		}
		if pending == 0 && indexed == nameIndexBatch+10 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("after 10 s %d names wait and %d are indexed", pending, indexed)
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("RunNameIndex did not return after its context ended")
	}
}

func queryStrings(db *sql.DB, statement string) ([]string, error) {
	rows, err := db.Query(statement)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var value string
		if err := rows.Scan(&value); err != nil {
			return nil, err
		}
		out = append(out, value)
	}
	return out, rows.Err()
}
