package files_test

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// planDriver records, while it is on, how SQLite carries out every statement
// the catalog runs.
type planDriver struct {
	mu    sync.Mutex
	on    bool
	steps []string
}

func (d *planDriver) Open(dsn string) (driver.Conn, error) {
	conn, err := (&sqlite3.SQLiteDriver{}).Open(dsn)
	if err != nil {
		return nil, err
	}
	return &planConn{SQLiteConn: conn.(*sqlite3.SQLiteConn), driver: d}, nil
}

type planConn struct {
	*sqlite3.SQLiteConn
	driver *planDriver
}

func (c *planConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if err := c.explain(ctx, query, args); err != nil {
		return nil, err
	}
	return c.SQLiteConn.ExecContext(ctx, query, args)
}

func (c *planConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if err := c.explain(ctx, query, args); err != nil {
		return nil, err
	}
	return c.SQLiteConn.QueryContext(ctx, query, args)
}

func (c *planConn) explain(ctx context.Context, query string, args []driver.NamedValue) error {
	c.driver.mu.Lock()
	defer c.driver.mu.Unlock()
	if !c.driver.on {
		return nil
	}
	rows, err := c.SQLiteConn.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	// id, parent, unused, detail
	step := make([]driver.Value, len(rows.Columns()))
	for {
		if err := rows.Next(step); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			return err
		}
		c.driver.steps = append(c.driver.steps, step[3].(string)+" in "+query)
	}
}

func (d *planDriver) record(t *testing.T, change func() error) []string {
	t.Helper()
	d.mu.Lock()
	d.on, d.steps = true, nil
	d.mu.Unlock()
	err := change()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.on = false
	if err != nil {
		t.Fatal(err)
	}
	return d.steps
}

// entriesScan is a step that walks every file of every space: entries under
// its own name or one of the aliases the catalog's statements give it.
var entriesScan = regexp.MustCompile(`^SCAN (entries|[efp])\b`)

// The catalog has one connection, and the page deletes one item per request:
// reading every file's row for each made deleting hundreds of files take
// longer the more files the device held.
func TestChangingOneItemDoesNotReadTheWholeCatalog(t *testing.T) {
	ctx := t.Context()
	f := newSnapshotFixture(t)
	plans := &planDriver{}
	f.driver = t.Name()
	sql.Register(f.driver, plans)
	f.open()
	folder, err := f.files.CreateDirectory(ctx, f.admin, f.private.ID, "", "旅行")
	if err != nil {
		t.Fatal(err)
	}
	inside := f.upload(f.admin, f.private, folder.ID, "海边.jpg", "sea")

	var item files.TrashItem
	remove := func() (err error) {
		item, err = f.files.Delete(ctx, f.admin, f.private.ID, folder.ID)
		return err
	}
	for _, change := range []struct {
		name string
		run  func() error
	}{
		{"move", func() error {
			_, err := f.files.Move(ctx, f.admin, folder.ID, f.private.ID, "", "旅行照片")
			return err
		}},
		{"delete", remove},
		{"restore", func() error {
			_, err := f.files.Restore(ctx, f.admin, item.ID, "", "", files.ConflictAsk)
			return err
		}},
		{"delete again", remove},
		{"purge", func() error { return f.files.Purge(ctx, f.admin, item.ID) }},
	} {
		steps := plans.record(t, change.run)
		if len(steps) == 0 {
			t.Fatalf("%s: recorded no statement", change.name)
		}
		for _, step := range steps {
			if entriesScan.MatchString(step) {
				t.Errorf("%s reads every file's row: %s", change.name, step)
			}
		}
	}
	if _, err := f.files.Restore(ctx, f.admin, item.ID, "", "", files.ConflictAsk); !errors.Is(err, files.ErrNotFound) {
		t.Fatalf("Restore() after the purge = %v, want ErrNotFound", err)
	}
	if _, err := f.files.OpenContent(ctx, f.admin, inside.ID); !errors.Is(err, files.ErrNotFound) {
		t.Fatalf("OpenContent() of a purged file = %v, want ErrNotFound", err)
	}
}

// A folder's rows are the range of paths below it. The names around it in
// that order, and the characters LIKE gives a meaning, are other items.
func TestMovingAFolderLeavesItsNeighboursWhereTheyAre(t *testing.T) {
	ctx := t.Context()
	f := newSnapshotFixture(t)
	f.open()
	create := func(parentID, name string) files.Entry {
		t.Helper()
		entry, err := f.files.CreateDirectory(ctx, f.admin, f.private.ID, parentID, name)
		if err != nil {
			t.Fatal(err)
		}
		return entry
	}
	folder := create("", "a_%")
	inside := f.upload(f.admin, f.private, create(folder.ID, "里").ID, "深.txt", "inside")
	var neighbours []files.Entry
	for _, name := range []string{"a_%.旧", "a_%0", "a_% 2026", "ab%", "A_"} {
		neighbours = append(neighbours, f.upload(f.admin, f.private, create("", name).ID, "旁.txt", name))
	}

	catalog := catalogDB(t, f.catalogPath)
	paths := func(entries ...files.Entry) []string {
		t.Helper()
		var found []string
		for _, entry := range entries {
			var relative string
			if err := catalog.QueryRowContext(ctx, "SELECT relative_path FROM entries WHERE id = ?", entry.ID).Scan(&relative); err != nil {
				t.Fatal(err)
			}
			found = append(found, relative)
		}
		return found
	}
	before := paths(neighbours...)

	if _, err := f.files.Move(ctx, f.admin, folder.ID, f.private.ID, "", "新"); err != nil {
		t.Fatal(err)
	}
	if got := paths(inside)[0]; got != "新/里/深.txt" {
		t.Fatalf("path inside the moved folder = %q", got)
	}
	if got := paths(neighbours...); !slices.Equal(got, before) {
		t.Fatalf("neighbours moved along: %q, want %q", got, before)
	}

	if _, err := f.files.Delete(ctx, f.admin, f.private.ID, folder.ID); err != nil {
		t.Fatal(err)
	}
	if got := paths(inside)[0]; !strings.HasPrefix(got, ".a-nas-trash/owner/") || !strings.HasSuffix(got, "/content/里/深.txt") {
		t.Fatalf("path inside the deleted folder = %q", got)
	}
	if got := paths(neighbours...); !slices.Equal(got, before) {
		t.Fatalf("neighbours went to the recycle bin: %q, want %q", got, before)
	}
}
