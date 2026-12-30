package files_test

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"regexp"
	"strings"
	"sync"
	"testing"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// planDriver notes the statements a catalog opened through it runs.
type planDriver struct {
	mu         sync.Mutex
	statements []statement
}

type statement struct {
	query string
	args  []any
}

var plans = &planDriver{}

func init() { sql.Register("sqlite3-plans", plans) }

func (d *planDriver) Open(dsn string) (driver.Conn, error) {
	conn, err := (&sqlite3.SQLiteDriver{}).Open(dsn)
	if err != nil {
		return nil, err
	}
	return planConn{conn.(*sqlite3.SQLiteConn)}, nil
}

func (d *planDriver) note(query string, args []driver.NamedValue) {
	noted := statement{query: query}
	for _, arg := range args {
		noted.args = append(noted.args, arg.Value)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.statements = append(d.statements, noted)
}

// take returns the statements run since the last call.
func (d *planDriver) take() []statement {
	d.mu.Lock()
	defer d.mu.Unlock()
	statements := d.statements
	d.statements = nil
	return statements
}

type planConn struct{ *sqlite3.SQLiteConn }

func (c planConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	plans.note(query, args)
	return c.SQLiteConn.ExecContext(ctx, query, args)
}

func (c planConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	plans.note(query, args)
	return c.SQLiteConn.QueryContext(ctx, query, args)
}

// entriesScan is a step that walks every file of every space: entries under
// its own name or one of the aliases the catalog's statements give it.
var entriesScan = regexp.MustCompile(`\|SCAN (entries|[efp])\b`)

// The catalog has one connection, and the page deletes one item per request:
// reading every file's row for each made deleting hundreds of files take
// longer the more files the device held.
func TestChangingOneItemDoesNotReadTheWholeCatalog(t *testing.T) {
	f := newFilesFixtureOn(t, "sqlite3-plans")
	folder := f.project()["项目"]
	var item files.TrashItem
	remove := func() { item = f.remove(folder) }
	for _, change := range []struct {
		name string
		run  func()
	}{
		{"move", func() {
			f.must(f.tryMove(folder, "", "", "工程"))
		}},
		{"delete", remove},
		{"restore", func() { f.restore(item, files.ConflictAsk) }},
		{"delete again", remove},
		{"purge", func() { f.must(f.service.Purge(f.ctx, f.alice, item.ID)) }},
	} {
		plans.take()
		change.run()
		statements := plans.take()
		if len(statements) == 0 {
			t.Fatalf("%s: noted no statement", change.name)
		}
		for _, statement := range statements {
			for _, step := range f.rows("EXPLAIN QUERY PLAN "+statement.query, statement.args...) {
				if entriesScan.MatchString(step) {
					t.Errorf("%s reads every file's row: %s in %s", change.name, step, statement.query)
				}
			}
		}
	}
}

// A folder's rows are the range of paths below it. The names around it in
// that order, and the characters LIKE gives a meaning, are other items.
func TestMovingAFolderLeavesItsNeighboursWhereTheyAre(t *testing.T) {
	f := newFilesFixture(t)
	for _, path := range []string{"a_%/里/深.txt", "a_%.旧/旁.txt", "a_%0/旁.txt", "a_% 2026/旁.txt", "ab%/旁.txt", "A_/旁.txt"} {
		f.smb(path, path)
	}
	before := f.tree("")
	folder := before["a_%"]
	// expect checks the rows when the folder's are below another path.
	expect := func(what, to string) {
		t.Helper()
		want := map[string]string{}
		for path, id := range before {
			if rest, inside := strings.CutPrefix(path, "a_%"); inside && (rest == "" || rest[0] == '/') {
				path = to + rest
			}
			want[path] = id
		}
		got := map[string]string{}
		for _, row := range f.rows("SELECT relative_path, id FROM entries") {
			path, id, _ := strings.Cut(row, "|")
			got[path] = id
		}
		f.equal(what, got, want)
	}
	f.must(f.tryMove(folder, "", "", "新"))
	expect("the catalog after the move", "新")
	item := f.remove(folder)
	container := strings.ToLower(strings.ReplaceAll(item.ID, ":", ""))
	expect("the catalog after the deletion", ".a-nas-trash/alice/"+container+"/content")
}
