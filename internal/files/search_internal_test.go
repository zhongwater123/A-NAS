package files

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unicode"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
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

// catalogFiles is the file system of a catalog the tests fill through SQL:
// every entry is there, except what keptOut says the session cannot reach.
// It counts the entries searches look up.
type catalogFiles struct {
	FileSystem
	keptOut func(ctx context.Context, path string) bool
	lstats  atomic.Int64
}

func (c *catalogFiles) LstatListed(ctx context.Context, _, path string) (FileInfo, error) {
	c.lstats.Add(1)
	if c.keptOut != nil && c.keptOut(ctx, path) {
		return FileInfo{}, &fs.PathError{Op: "lstat", Path: path, Err: fs.ErrPermission}
	}
	return FileInfo{Name: filepath.Base(path), Kind: KindFile}, nil
}

// catalogService serves a catalog filled through SQL.
func catalogService(t *testing.T, store *Store, policy Policy) (*Service, *catalogFiles) {
	t.Helper()
	root := t.TempDir()
	files := &catalogFiles{FileSystem: NewRootFileSystem(root, true)}
	return NewService(store, root, policy, files, Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true}), files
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
	older.Steps = older.Steps[:len(older.Steps)-1]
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
	service, _ := catalogService(t, store, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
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
	// The reconcile pass writes every row it sees; an unchanged name and a
	// path change do not touch the index.
	exec(insert, "a", "甲.txt", "dir/甲.txt", 1)
	exec("UPDATE entries SET relative_path = 'moved/乙.txt' WHERE id = 'b'")
	if got := pending(); len(got) != 0 {
		t.Fatalf("path-only writes queued %v", got)
	}
	// The recycle bin takes an entry out of the index and gives it back.
	exec("UPDATE entries SET relative_path = '.a-nas-trash/x/乙.txt', trashed = 1 WHERE id = 'b'")
	if got := pending(); fmt.Sprint(got) != "[b]" {
		t.Fatalf("after trashing pending = %v", got)
	}
	indexAll()
	if names, err := queryStrings(store.db, "SELECT folded FROM entry_names ORDER BY folded"); err != nil || fmt.Sprint(names) != "[甲.txt]" {
		t.Fatalf("with 乙 in the recycle bin the index holds %v, %v", names, err)
	}
	exec("UPDATE entries SET relative_path = 'moved/乙.txt', trashed = 0 WHERE id = 'b'")
	indexAll()
	if names, err := queryStrings(store.db, "SELECT folded FROM entry_names ORDER BY folded"); err != nil || fmt.Sprint(names) != "[乙.txt 甲.txt]" {
		t.Fatalf("after restoring 乙 the index holds %v, %v", names, err)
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
	service, _ := catalogService(t, store, spaces)
	return store, service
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
	if _, err := store.db.Exec(`CREATE TEMP TRIGGER full_disk BEFORE INSERT ON entry_names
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

// TestNameIndexTermsAreSingleTokens checks every letter and digit Go knows
// against the unicode61 tokenizer: each term the index or a query gets must
// stay one token, or the FTS expression gains empty or stray terms.
func TestNameIndexTermsAreSingleTokens(t *testing.T) {
	store, _ := searchCatalog(t, nil)
	if _, err := store.db.Exec("CREATE VIRTUAL TABLE temp.tokens USING fts3tokenize('unicode61')"); err != nil {
		t.Fatal(err)
	}
	count, err := store.db.Prepare("SELECT COUNT(*) FROM temp.tokens WHERE input = ?")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = count.Close() })
	var split []string
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			continue
		}
		terms := nameindex.IndexTerms(nameindex.Fold("a" + string(r) + "b")).Bigrams
		var tokens int
		if err := count.QueryRow(terms).Scan(&tokens); err != nil {
			t.Fatal(err)
		}
		if tokens != len(strings.Fields(terms)) {
			split = append(split, fmt.Sprintf("U+%04X", r))
		}
	}
	if len(split) > 0 {
		t.Fatalf("unicode61 splits the terms of %d characters: %v", len(split), split)
	}
}

// TestFileSearchFindsWordsEndingInLettersNewerThanTheTokenizer: a word
// ending in a New Tai Lue vowel sign, which unicode61 does not know, does
// not empty a query of several words.
func TestFileSearchFindsWordsEndingInLettersNewerThanTheTokenizer(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "ᦓᦱ ᦑᦲᦗ notes.txt", "xᦰ 2024 report.txt")
	for query, want := range map[string]string{"ᦓᦱ notes": "ᦓᦱ ᦑᦲᦗ notes.txt", "xᦰ report": "xᦰ 2024 report.txt", "xᦰ 2024": "xᦰ 2024 report.txt"} {
		if got := names(searchNames(t, service, query)); len(got) != 1 || got[0] != want {
			t.Errorf("search %q found %q", query, got)
		}
	}
}

// TestFileSearchLeavesTheRecycleBinOutOfItsLimits: entries in the recycle
// bin leave the index, so they take none of the candidate slots.
func TestFileSearchLeavesTheRecycleBinOutOfItsLimits(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "desktop.ini")
	old := make([]string, searchCandidates+100)
	for i := range old {
		old[i] = fmt.Sprintf("旧备份%d/desktop.ini", i)
	}
	addEntries(t, store, "space:shared", old...)
	if _, err := store.db.Exec("UPDATE entries SET trashed = 1, trash_id = 't' WHERE relative_path LIKE '旧备份%'"); err != nil {
		t.Fatal(err)
	}
	for searchNames(t, service, "x").Indexing {
	}
	result := searchNames(t, service, "desktop")
	if len(result.Items) != 1 || result.Truncated {
		t.Fatalf("found %d items, truncated %v; want the one outside the recycle bin", len(result.Items), result.Truncated)
	}
	var indexed int
	if err := store.db.QueryRow("SELECT COUNT(*) FROM entry_names").Scan(&indexed); err != nil || indexed != 1 {
		t.Fatalf("index holds %d names, %v", indexed, err)
	}
}

// TestFileSearchExactNamesAreNotCrowdedOutBySameStems: report.docx and its
// like share report.pdf's stem but take none of its exact-name slots.
func TestFileSearchExactNamesAreNotCrowdedOutBySameStems(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "report.pdf")
	siblings := make([]string, searchCandidates+100)
	for i := range siblings {
		siblings[i] = fmt.Sprintf("d%d/report.docx", i)
	}
	addEntries(t, store, "space:shared", siblings...)
	for searchNames(t, service, "x").Indexing {
	}
	docids, _, err := service.searchCandidates(context.Background(), "report.pdf", []string{"space:shared"})
	if err != nil {
		t.Fatal(err)
	}
	result := searchNames(t, service, "report.pdf")
	if len(result.Items) != 1 || result.Items[0].Name != "report.pdf" || len(docids) != 1 {
		t.Fatalf("found %q from %d candidates; want report.pdf alone", names(result), len(docids))
	}
}

// TestNameIndexGivesARenamedNameANewDocument: a renamed entry counts as
// indexed last, so the candidate limit keeps it.
func TestNameIndexGivesARenamedNameANewDocument(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "a.txt", "b.txt")
	searchNames(t, service, "x")
	var before, after int64
	if err := store.db.QueryRow("SELECT docid FROM entry_names WHERE folded = 'a.txt'").Scan(&before); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec("UPDATE entries SET name = 'c.txt' WHERE name = 'a.txt'"); err != nil {
		t.Fatal(err)
	}
	searchNames(t, service, "x")
	if err := store.db.QueryRow("SELECT docid FROM entry_names WHERE folded = 'c.txt'").Scan(&after); err != nil {
		t.Fatal(err)
	}
	var newest int64
	if err := store.db.QueryRow("SELECT MAX(docid) FROM entry_names").Scan(&newest); err != nil || after != newest || after == before {
		t.Fatalf("renamed docid %d (was %d, newest %d), %v", after, before, newest, err)
	}
}

// TestFileSearchChecksSoManyMatchesAsTheMember: matches the member cannot
// reach are left out without taking result slots, and a search stops after
// searchChecks lookups, saying it was cut, however many such matches rank
// first.
func TestFileSearchChecksSoManyMatchesAsTheMember(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	files := service.fs.(*catalogFiles)
	files.keptOut = func(_ context.Context, path string) bool { return strings.Contains(path, "私密") }
	hidden := make([]string, searchChecks+50)
	for i := range hidden {
		hidden[i] = fmt.Sprintf("私密%03d/报告%03d.txt", i, i)
	}
	// Names sort after the hidden ones within their tier.
	addEntries(t, store, "space:shared", "公开/报告甲.txt", "公开/报告乙.txt")
	addEntries(t, store, "space:shared", hidden[:10]...)
	result := searchNames(t, service, "报告")
	if got := names(result); !sameStrings(got, []string{"报告甲.txt", "报告乙.txt"}) || result.Truncated {
		t.Fatalf("found %q, truncated %v; want the two reachable names", got, result.Truncated)
	}

	addEntries(t, store, "space:shared", hidden[10:]...)
	for searchNames(t, service, "x").Indexing {
	}
	files.lstats.Store(0)
	result = searchNames(t, service, "报告")
	if len(result.Items) != 0 || !result.Truncated {
		t.Fatalf("found %q, truncated %v; want none and the search cut", names(result), result.Truncated)
	}
	if n := files.lstats.Load(); n != searchChecks {
		t.Fatalf("%d lookups; want %d", n, searchChecks)
	}
}

// TestFileSearchAsksOnceForAFolderThatIsClosed: a folder that refuses one
// match refuses every other in it and below it, so they are left out
// unasked, and the matches ranked after them are still found.
func TestFileSearchAsksOnceForAFolderThatIsClosed(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	files := service.fs.(*catalogFiles)
	files.keptOut = func(_ context.Context, path string) bool { return strings.Contains(path, "私密") }
	hidden := make([]string, 2*searchChecks)
	for i := range hidden {
		hidden[i] = fmt.Sprintf("私密/报告%03d.txt", i)
	}
	addEntries(t, store, "space:shared", "报告/我的报告.txt", "私密/内层/报告内.txt")
	addEntries(t, store, "space:shared", hidden...)
	for searchNames(t, service, "x").Indexing {
	}
	files.lstats.Store(0)
	result := searchNames(t, service, "报告")
	if got := names(result); !sameStrings(got, []string{"我的报告.txt"}) || result.Truncated {
		t.Fatalf("found %q, truncated %v; want the one reachable name", got, result.Truncated)
	}
	// The closed folder, the reachable match and, when it was asked about
	// together with the closed folder, the one below it.
	if n := files.lstats.Load(); n > 3 {
		t.Fatalf("%d lookups; want one for each folder", n)
	}
}

// TestFileSearchLeavesOutWhatLiesUnderAReplacedFolder: a folder replaced
// outside A-NAS by a file or a symbolic link of its name, before a pass sees
// it, hides what the catalog still keeps under it, not every match, and is
// asked about once. The File Broker answers "unsupported" for both, the
// local file system the errno.
func TestFileSearchLeavesOutWhatLiesUnderAReplacedFolder(t *testing.T) {
	for name, refusal := range map[string]error{
		"through the broker": &wire.Error{Code: wire.CodeUnsupported, Message: "not a directory"},
		"a file":             &fs.PathError{Op: "lstat", Path: "旧夹", Err: syscall.ENOTDIR},
		"a symbolic link":    &fs.PathError{Op: "lstat", Path: "旧夹", Err: syscall.ELOOP},
	} {
		t.Run(name, func(t *testing.T) {
			store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
			stale := make([]string, 2*searchChecks)
			for i := range stale {
				stale[i] = fmt.Sprintf("旧夹/报告%03d.txt", i)
			}
			addEntries(t, store, "space:shared", "新夹/报告.txt")
			addEntries(t, store, "space:shared", stale...)
			for searchNames(t, service, "x").Indexing {
			}
			var asked atomic.Int64
			service.fs = replacedFolder{service.fs, refusal, &asked}
			result := searchNames(t, service, "报告")
			if got := names(result); !sameStrings(got, []string{"报告.txt"}) || result.Truncated {
				t.Fatalf("found %q, truncated %v; want the match that is still there", got, result.Truncated)
			}
			if n := asked.Load(); n != 1 {
				t.Fatalf("%d lookups under the replaced folder, want one", n)
			}
		})
	}
}

// replacedFolder answers err for what the catalog keeps under 旧夹 and counts
// how often it is asked.
type replacedFolder struct {
	FileSystem
	err   error
	asked *atomic.Int64
}

func (r replacedFolder) LstatListed(ctx context.Context, root, path string) (FileInfo, error) {
	if strings.Contains(path, "旧夹") {
		r.asked.Add(1)
		return FileInfo{}, r.err
	}
	return r.FileSystem.LstatListed(ctx, root, path)
}

// TestFileSearchFailsWhenTheFileSystemCannotAnswer: a lookup that fails for
// another reason than a refusal or a missing file fails the search rather
// than hiding every match.
func TestFileSearchFailsWhenTheFileSystemCannotAnswer(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	addEntries(t, store, "space:shared", "报告.txt")
	service.fs = brokenLstat{service.fs}
	if _, err := service.SearchNames(context.Background(), accounts.User{ID: "u"}, "报告"); !errors.Is(err, errBrokerDown) {
		t.Fatalf("err = %v; want the file system's", err)
	}
}

var errBrokerDown = errors.New("file broker unavailable")

type brokenLstat struct{ FileSystem }

func (brokenLstat) LstatListed(context.Context, string, string) (FileInfo, error) {
	return FileInfo{}, errBrokerDown
}

// TestFileSearchScansOnlyTheNamesIndexedLast: a query without an index
// term reads the searchScanWindow names indexed last, whatever space they
// are in, so its cost does not grow with the catalog, and says when older
// names were left unread.
func TestFileSearchScansOnlyTheNamesIndexedLast(t *testing.T) {
	store, service := searchCatalog(t, visibleSpaces{{ID: "space:shared", Kind: accounts.SpaceKindShared}})
	filler := make([]string, searchScanWindow)
	for i := range filler {
		filler[i] = fmt.Sprintf("f%05d.txt", i)
	}
	// Indexed in this order, as the names are written.
	for _, batch := range []struct {
		space string
		paths []string
	}{{"space:shared", []string{"#旧.txt"}}, {"space:bob", filler}, {"space:shared", []string{"#新.txt"}}} {
		addEntries(t, store, batch.space, batch.paths...)
		if _, err := service.indexNames(context.Background(), 2*searchScanWindow); err != nil {
			t.Fatal(err)
		}
	}
	result := searchNames(t, service, "#")
	if got := names(result); !slices.Equal(got, []string{"#新.txt"}) || !result.Truncated {
		t.Fatalf("found %q, truncated %v; want the newest name and the search cut", got, result.Truncated)
	}
	// Within the window nothing is cut.
	if _, err := store.db.Exec("DELETE FROM entries WHERE space_id = 'space:bob'"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.indexNames(context.Background(), 2*searchScanWindow); err != nil {
		t.Fatal(err)
	}
	result = searchNames(t, service, "#")
	if got := names(result); !sameStrings(got, []string{"#旧.txt", "#新.txt"}) || result.Truncated {
		t.Fatalf("found %q, truncated %v; want both names", got, result.Truncated)
	}
}

// TestFileSearchLetsAMemberRunOneAtATime: a member's searches take turns,
// a few wait, and the next is refused, while another member's runs at once.
func TestFileSearchLetsAMemberRunOneAtATime(t *testing.T) {
	_, service := searchCatalog(t, nil)
	ctx := context.Background()
	finish, err := service.startSearch(ctx, "u")
	if err != nil {
		t.Fatal(err)
	}
	waiting, stopWaiting := context.WithCancel(ctx)
	var wg sync.WaitGroup
	refused := make(chan error, searchesPerMember)
	for range searchesPerMember - 1 {
		wg.Go(func() {
			_, err := service.startSearch(waiting, "u")
			refused <- err
		})
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		service.searchesMu.Lock()
		count := service.searches["u"].count
		service.searchesMu.Unlock()
		if count == searchesPerMember {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d searches run or wait", count)
		}
	}
	if _, err := service.startSearch(ctx, "u"); !errors.Is(err, ErrSearchBusy) {
		t.Fatalf("err = %v; want ErrSearchBusy", err)
	}
	other, err := service.startSearch(ctx, "v")
	if err != nil {
		t.Fatal(err)
	}
	other()
	stopWaiting()
	wg.Wait()
	close(refused)
	for err := range refused {
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("a waiting search ended with %v", err)
		}
	}
	finish()
	service.searchesMu.Lock()
	defer service.searchesMu.Unlock()
	if len(service.searches) != 0 {
		t.Fatalf("searches left: %v", service.searches)
	}
}

func sameStrings(a, b []string) bool {
	a, b = slices.Clone(a), slices.Clone(b)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(a, b)
}
