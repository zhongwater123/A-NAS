package files

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// Open the real catalog schema and seed a mixture of present, missing,
// unplaced and trashed entries. An identical inode/path under a different
// entry ID in another space remains outside the selected scan.
func missingFixture(tb testing.TB, count int) (*Store, map[uint64]struct{}) {
	tb.Helper()
	ctx := context.Background()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "files.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	err = sqlitedb.WithTx(ctx, store.db, func(tx *sql.Tx) error {
		insert, err := tx.PrepareContext(ctx, `INSERT INTO entries(id, space_id, name, kind, relative_path, inode,
size_bytes, modified_at, trashed) VALUES(?,?,?, 'file', ?, ?, 1, ?, ?)`)
		if err != nil {
			return err
		}
		defer func() { _ = insert.Close() }()
		put := func(id, space, name, relative string, inode uint64, trashed bool) error {
			_, err := insert.ExecContext(ctx, id, space, name, relative, inode, "2026-12-01T00:00:00.000000000Z", trashed)
			return err
		}
		for i := range count {
			id := fmt.Sprintf("file:%05d", i)
			relative := fmt.Sprintf("folder/%05d.txt", i)
			if i%3 == 0 {
				relative = unplacedPath(id)
			}
			if err := put(id, "this", id, relative, uint64(i+1), false); err != nil {
				return err
			}
		}
		if err := put("present", "this", "present", "present", uint64(count+1), false); err != nil {
			return err
		}
		if err := put("recycled", "this", "recycled", ".a-nas-trash/recycled", uint64(count+2), true); err != nil {
			return err
		}
		return put("elsewhere", "other", "elsewhere", "folder/00001.txt", 2, false)
	})
	if err != nil {
		tb.Fatal(err)
	}
	return store, map[uint64]struct{}{uint64(count + 1): {}}
}

type countedDelete struct {
	*sql.Tx
	calls int
}

func (c *countedDelete) ExecContext(ctx context.Context, statement string, args ...any) (sql.Result, error) {
	c.calls++
	return c.Tx.ExecContext(ctx, statement, args...)
}

func TestWholeReconcileBatchesOnlyMissingRows(t *testing.T) {
	ctx := t.Context()
	store, seen := missingFixture(t, 1203)
	var writes int
	err := sqlitedb.WithTx(ctx, store.db, func(tx *sql.Tx) error {
		known, err := scopeRows(ctx, tx, "this", scope{})
		if err != nil {
			return err
		}
		counted := &countedDelete{Tx: tx}
		wrote, err := dropMissing(ctx, counted, "this", scope{}, known, seen)
		if err != nil || !wrote {
			return fmt.Errorf("first pass wrote=%t: %v", wrote, err)
		}
		writes = counted.calls
		known, err = scopeRows(ctx, tx, "this", scope{})
		if err != nil {
			return err
		}
		wrote, err = dropMissing(ctx, counted, "this", scope{}, known, seen)
		if err != nil || wrote || counted.calls != writes {
			return fmt.Errorf("unchanged pass wrote=%t, statements=%d: %v", wrote, counted.calls-writes, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var ids string
	if err := store.db.QueryRowContext(ctx, `SELECT group_concat(id, ',') FROM (SELECT id FROM entries ORDER BY id)`).Scan(&ids); err != nil {
		t.Fatal(err)
	}
	if ids != "elsewhere,present,recycled" {
		t.Fatalf("entries after whole pass: %s", ids)
	}
	if writes != 3 {
		t.Fatalf("delete statements: got %d, want 3 for 1,203 missing entries", writes)
	}
}

func BenchmarkWholeReconcileDropMissing(b *testing.B) {
	ctx := b.Context()
	for _, count := range []int{8, 50000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			store, seen := missingFixture(b, count)
			known, err := scopeRows(ctx, store.db, "this", scope{})
			if err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				b.StopTimer()
				tx, err := store.db.BeginTx(ctx, nil)
				if err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
				wrote, err := dropMissing(ctx, tx, "this", scope{}, known, seen)
				b.StopTimer()
				rollbackErr := tx.Rollback()
				if err != nil || !wrote || rollbackErr != nil {
					b.Fatalf("wrote=%t, error=%v, rollback=%v", wrote, err, rollbackErr)
				}
			}
		})
	}
}
