// Package sqlitedb opens the services' SQLite databases one way (#222):
// WAL, foreign keys, a 5 s busy timeout and one connection, so that writers
// queue in database/sql instead of failing with SQLITE_BUSY.
package sqlitedb

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// Options are a store's own choices.
type Options struct {
	// Driver is the database/sql driver, "sqlite3" when empty; tests name
	// one that fails reads part way.
	Driver string
	// Durable makes a commit wait until it is on disk (synchronous=FULL).
	// Otherwise WAL's NORMAL may lose the last commits on a power cut, but
	// never consistency.
	Durable bool
	// AutoVacuum returns the space of deleted rows to the file system. It
	// applies to databases created with it.
	AutoVacuum bool
}

// Open opens, and creates when missing, the database at path.
func Open(path string, options Options) (*sql.DB, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("SQLite path is empty")
	}
	query := "?_foreign_keys=on&_busy_timeout=5000&_journal_mode=WAL"
	if options.Durable {
		query += "&_synchronous=FULL"
	}
	if options.AutoVacuum {
		query += "&_auto_vacuum=full"
	}
	driver := options.Driver
	if driver == "" {
		driver = "sqlite3"
	}
	db, err := sql.Open(driver, path+query)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// OpenReadOnly opens another process's database without writing it or
// creating SQLite side files next to it.
func OpenReadOnly(path string) (*sql.DB, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("SQLite path is empty")
	}
	db, err := sql.Open("sqlite3", "file:"+path+"?mode=ro&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// TimeLayout is how stores keep times as text: UTC at a fixed width, so that
// they sort and compare as text. time.RFC3339Nano trims trailing zeros and
// would not: 10:00:00Z sorts after 10:00:00.5Z. time.Parse with
// time.RFC3339Nano reads both forms.
const TimeLayout = "2006-01-02T15:04:05.000000000Z"

// Placeholders is "?,?,…", count bind parameters for an IN list.
func Placeholders(count int) string {
	return strings.TrimSuffix(strings.Repeat("?,", count), ",")
}

// FormatTime formats value for a store.
func FormatTime(value time.Time) string { return value.UTC().Format(TimeLayout) }

// ExecDurable runs one statement and returns once it is on disk, also in a
// database that is not Durable. It is for a note of what the caller is about
// to change outside the database: were the change to survive a power cut and
// the note not, nobody would know of it. The commits before it reach the disk
// with it.
func ExecDurable(ctx context.Context, db *sql.DB, query string, args ...any) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	var synchronous int
	if err := conn.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&synchronous); err != nil {
		return err
	}
	// The connection is the database's only one: a canceled caller must not
	// leave it waiting for the disk from then on, not even when the setting
	// itself is what it canceled.
	defer func() {
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), "PRAGMA synchronous="+strconv.Itoa(synchronous))
	}()
	if _, err := conn.ExecContext(ctx, "PRAGMA synchronous=FULL"); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, query, args...)
	return err
}

// WithTx runs apply in a transaction on db: committed when apply succeeds,
// rolled back when it fails.
func WithTx(ctx context.Context, db *sql.DB, apply func(*sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := apply(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}
