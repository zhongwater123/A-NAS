package files

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files/nameindex"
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

// failingSpaces is a Policy whose account database cannot answer.
type failingSpaces struct{ visibleSpaces }

func (failingSpaces) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return nil, errors.New("accounts.db is busy")
}

// searchCatalog opens an empty catalog for a service that shows spaces.
func searchCatalog(t *testing.T, spaces visibleSpaces) (*Store, *Service) {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, NewLocalService(store, t.TempDir(), spaces, Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
}

// addEntries writes files straight into the catalog, as a reconcile pass
// would, by their paths in the space; inodes go on from the entries already
// there.
func addEntries(t *testing.T, store *Store, spaceID string, paths ...string) {
	t.Helper()
	tx, err := store.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var next int
	if err := tx.QueryRow("SELECT IFNULL(MAX(inode), 0) + 1 FROM entries").Scan(&next); err != nil {
		t.Fatal(err)
	}
	for i, relative := range paths {
		if _, err := tx.Exec(`INSERT INTO entries(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES (?, ?, '', ?, 'file', ?, ?, 1, '2026-12-01T00:00:00.000000000Z')`,
			fmt.Sprintf("e%d", next+i), spaceID, path.Base(relative), relative, next+i); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func searchNames(t *testing.T, service *Service, query string) SearchResult {
	t.Helper()
	result, err := service.SearchNames(context.Background(), accounts.User{ID: "u"}, query)
	if err != nil {
		t.Fatalf("search %q: %v", query, err)
	}
	return result
}

func names(result SearchResult) []string {
	out := make([]string, len(result.Items))
	for i, item := range result.Items {
		out[i] = item.Name
	}
	return out
}

// TestFileSearchLeavesOutSpacesSeenThroughViewingMode: an administrator who
// reads a member's space through Administrative Viewing Mode does not find
// its names, though the space is listed.
func TestFileSearchLeavesOutSpacesSeenThroughViewingMode(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{
		{ID: "space:shared", Kind: accounts.SpaceKindShared},
		{ID: "space:alice", Kind: accounts.SpaceKindPrivate, Viewing: &accounts.ViewingAccess{}},
	})
	addEntries(t, store, "space:shared", "体检报告-共享.pdf")
	addEntries(t, store, "space:alice", "体检报告-私人.pdf")
	if got := names(searchNames(t, service, "体检报告")); len(got) != 1 || got[0] != "体检报告-共享.pdf" {
		t.Fatalf("found %q; want only the Shared space's name", got)
	}
}

// TestFileSearchSkipsEntriesNoPassHasPlaced: a row whose file reconciliation
// has not found again is not offered.
func TestFileSearchSkipsEntriesNoPassHasPlaced(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "合同-在位.pdf", "合同-失位.pdf")
	if _, err := store.db.Exec("UPDATE entries SET relative_path = ? WHERE name = ?", unplacedPrefix+"x/合同-失位.pdf", "合同-失位.pdf"); err != nil {
		t.Fatal(err)
	}
	if got := names(searchNames(t, service, "合同")); len(got) != 1 || got[0] != "合同-在位.pdf" {
		t.Fatalf("found %q; want only the placed entry", got)
	}
}

// TestFileSearchTakesTheNewestCandidatesAndEveryExactName: past the
// candidate limit the names indexed last are kept, the result says it was
// cut, and an exact name indexed first still comes first.
func TestFileSearchTakesTheNewestCandidatesAndEveryExactName(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "img.jpg")
	many := make([]string, searchCandidates+500)
	for i := range many {
		many[i] = fmt.Sprintf("IMG_%05d.jpg", i)
	}
	addEntries(t, store, "space:shared", many...)

	first := searchNames(t, service, "img")
	if !first.Indexing {
		t.Fatal("a search that left names waiting does not report indexing")
	}
	result := searchNames(t, service, "img")
	if result.Indexing {
		t.Fatal("a search that indexed everything still reports indexing")
	}
	if !result.Truncated || len(result.Items) != searchResults {
		t.Fatalf("truncated = %v with %d items", result.Truncated, len(result.Items))
	}
	if result.Items[0].Name != "img.jpg" {
		t.Fatalf("first = %q; want the exact name", result.Items[0].Name)
	}
	// The candidates are the names indexed last.
	docids, capped, err := service.searchCandidates(context.Background(), "img_0", []string{"space:shared"})
	if err != nil || !capped {
		t.Fatalf("capped = %v, %v", capped, err)
	}
	last, err := service.docids(context.Background(), `SELECT docid FROM entry_names WHERE folded LIKE 'img\_0%' ESCAPE '\' ORDER BY docid DESC LIMIT ?`, searchCandidates)
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(docids)
	slices.Sort(last)
	if !slices.Equal(docids, last) {
		t.Fatalf("%d candidates from %d to %d; want the %d indexed last, from %d", len(docids), docids[0], docids[len(docids)-1], len(last), last[0])
	}
}

// TestFileSearchExactNamesStayInTheVisibleSpaces: the exact-name lookup
// that tops up the candidates reads only the spaces the member sees, and
// stops at the candidate limit.
func TestFileSearchExactNamesStayInTheVisibleSpaces(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	hidden := make([]string, 3000)
	for i := range hidden {
		hidden[i] = fmt.Sprintf("备份%d/desktop.ini", i)
	}
	addEntries(t, store, "space:bob", hidden...)
	addEntries(t, store, "space:shared", "desktop.ini")
	searchNames(t, service, "x")
	searchNames(t, service, "x")
	folded := nameindex.Fold("desktop.ini")
	docids, _, err := service.searchCandidates(context.Background(), folded, []string{"space:shared"})
	if err != nil {
		t.Fatal(err)
	}
	if len(docids) != 1 {
		t.Fatalf("%d candidates; want the one in the Shared space", len(docids))
	}
	if got := names(searchNames(t, service, "desktop.ini")); len(got) != 1 {
		t.Fatalf("found %q", got)
	}
}

// TestFileSearchParsesEveryQuery: punctuation, FTS operators and the few
// letters the tokenizer does not know never fail a search.
func TestFileSearchParsesEveryQuery(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "a (1).txt", "NEAR.md", "x\u19b0y.txt", "c:d.txt")
	for _, query := range []string{`"a" OR *`, "NEAR(", "^x", "bigrams:a", "(", ")", "-", "*", `"`, "a:b", "AND", "NOT a",
		"\u19b0", "\u1cf2", "x\u19b0", "c:d"} {
		if _, err := service.SearchNames(context.Background(), accounts.User{ID: "u"}, query); err != nil {
			t.Errorf("search %q: %v", query, err)
		}
	}
	if got := names(searchNames(t, service, "\u19b0")); len(got) != 1 || got[0] != "x\u19b0y.txt" {
		t.Fatalf("a letter the tokenizer splits on found %q", got)
	}
}

// TestFileSearchAnswersWhenCatchingUpFails: a search whose catching up
// cannot write still answers from the index, says it is behind, and checks
// the names as they are now.
func TestFileSearchAnswersWhenCatchingUpFails(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "旧名字.txt")
	if got := names(searchNames(t, service, "旧名字")); len(got) != 1 {
		t.Fatalf("found %q", got)
	}
	// The store has one connection, so this trigger sees every write.
	if _, err := store.db.Exec(`CREATE TEMP TRIGGER full_disk BEFORE UPDATE ON entry_names
BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec("UPDATE entries SET name = '新名字.txt' WHERE name = '旧名字.txt'"); err != nil {
		t.Fatal(err)
	}
	result := searchNames(t, service, "旧名字")
	if !result.Indexing || len(result.Items) != 0 {
		t.Fatalf("result = %+v; want no match and indexing", result)
	}
}

// TestFileSearchReportsAnAccountFailureAsSuch: when the spaces cannot be
// listed the search fails with that error, not as forbidden.
func TestFileSearchReportsAnAccountFailureAsSuch(t *testing.T) {
	_, service := searchCatalog(t, nil)
	service.policy = failingSpaces{}
	_, err := service.SearchNames(context.Background(), accounts.User{ID: "u"}, "x")
	if err == nil || errors.Is(err, ErrForbidden) {
		t.Fatalf("err = %v; want the account failure", err)
	}
}
