package files

import (
	"fmt"
	"path/filepath"
	"testing"
)

func BenchmarkDropMissingWholeSpace(b *testing.B) {
	for _, count := range []int{1, 5000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			ctx := b.Context()
			store, err := OpenSQLite(filepath.Join(b.TempDir(), "files.db"))
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = store.Close() })
			if _, err := store.db.ExecContext(ctx, `
WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ?)
INSERT INTO entries(id, space_id, name, kind, relative_path, inode, size_bytes, modified_at)
SELECT printf('entry-%d', n), 'test-space', printf('%d.txt', n), 'file',
       printf('folder/%d.txt', n), n, 312, '2026-01-01T00:00:00Z'
FROM ids`, count); err != nil {
				b.Fatal(err)
			}
			known, err := scopeRows(ctx, store.db, "test-space", scope{})
			if err != nil || len(known) != count {
				b.Fatalf("load catalog = %d rows, %v; want %d", len(known), err, count)
			}
			b.ReportAllocs()
			for b.Loop() {
				b.StopTimer()
				tx, err := store.db.BeginTx(ctx, nil)
				if err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
				wrote, err := dropMissing(ctx, tx, "test-space", scope{}, known, nil)
				b.StopTimer()
				rollback := tx.Rollback()
				if err != nil || rollback != nil || !wrote {
					b.Fatalf("drop = %t, %v; rollback = %v", wrote, err, rollback)
				}
				b.StartTimer()
			}
		})
	}
}
