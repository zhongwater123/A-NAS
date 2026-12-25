package transfers

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

var receiptDriverNumber atomic.Int64

type receiptTestDriver struct {
	reads  atomic.Int64
	failAt atomic.Int64
}

func (d *receiptTestDriver) Open(name string) (driver.Conn, error) {
	conn, err := (&sqlite3.SQLiteDriver{}).Open(name)
	if err != nil {
		return nil, err
	}
	return &receiptTestConn{SQLiteConn: conn.(*sqlite3.SQLiteConn), test: d}, nil
}

type receiptTestConn struct {
	*sqlite3.SQLiteConn
	test *receiptTestDriver
}

func (c *receiptTestConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if strings.Contains(query, "FROM transfers WHERE id = ? AND owner_id = ?") &&
		c.test.reads.Add(1) == c.test.failAt.Load() {
		return nil, io.ErrUnexpectedEOF
	}
	return c.SQLiteConn.QueryContext(ctx, query, args)
}

// UploadReceiptFixture builds a disposable catalog with one completed upload.
// Its test-only driver fails a chosen read without changing the catalog.
func UploadReceiptFixture(t *testing.T, ownerID, receiptID string) (service *Service, failRead func(int64)) {
	t.Helper()
	driver := &receiptTestDriver{}
	name := fmt.Sprintf("transfer-receipt-test-%d", receiptDriverNumber.Add(1))
	sql.Register(name, driver)
	db, err := sqlitedb.Open(filepath.Join(t.TempDir(), "transfers.db"), sqlitedb.Options{Driver: name})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := t.Context()
	if err := sqlitedb.Migrate(ctx, db, databaseSchema); err != nil {
		t.Fatal(err)
	}
	receipts := &store{db: db}
	now := time.Now()
	if err := receipts.save(ctx, ownerID, Transfer{
		ID: receiptID, Direction: Upload, Kind: KindFile, Name: "fixture.txt", TotalBytes: 6, TransferredBytes: 6,
		State: StateCompleted, CreatedAt: now, UpdatedAt: now, FinishedAt: &now,
	}); err != nil {
		t.Fatal(err)
	}
	return &Service{store: receipts}, func(at int64) {
		driver.reads.Store(0)
		driver.failAt.Store(at)
	}
}

// LostAnswerFixture is a service whose File Broker gives finished uploads
// their names and goes away before it answers. names lists what the shared
// space holds then.
func LostAnswerFixture(t *testing.T) (service *Service, owner accounts.User, spaceID string, names func() []string) {
	t.Helper()
	f, fsys := newSavingFixture(t)
	fsys.rename = func(_ context.Context, _, _ string, rename func() error) error {
		return errors.Join(rename(), errors.New("the file broker went away"))
	}
	return f.service, f.alice, f.shared.ID, func() []string {
		entries, err := f.files.List(f.ctx, f.alice, f.shared.ID, "")
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, entry := range entries {
			names = append(names, entry.Name)
		}
		return names
	}
}
