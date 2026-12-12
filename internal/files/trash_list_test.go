package files

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

type trashScalePolicy struct{}

func (trashScalePolicy) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return []accounts.Space{{ID: "shared", Kind: accounts.SpaceKindShared}}, nil
}

func (trashScalePolicy) CanAccessSpace(_ context.Context, _ accounts.User, id string, write bool) (bool, error) {
	return id == "shared" && !write, nil
}

func trashScaleService(tb testing.TB, live, own, other int) *Service {
	tb.Helper()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "files.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	ctx := context.Background()
	const seed = `
WITH RECURSIVE i(x) AS (SELECT 1 WHERE ?1+?2+?3 > 0 UNION ALL SELECT x+1 FROM i WHERE x < ?1+?2+?3)
INSERT INTO entries(id,space_id,parent_id,name,kind,relative_path,inode,size_bytes,modified_at,trashed,trash_id)
SELECT 'entry:' || x, 'shared', '', 'file-' || x, 'file', 'file-' || x, x, 100+x,
       '2026-11-29T12:00:00Z', x>?1, CASE WHEN x>?1 THEN 'trash:'||x ELSE NULL END
FROM i;`
	if _, err := store.db.ExecContext(ctx, seed, live, own, other); err != nil {
		tb.Fatal(err)
	}
	const addTrash = `
WITH RECURSIVE i(x) AS (SELECT ?1+1 WHERE ?2+?3 > 0 UNION ALL SELECT x+1 FROM i WHERE x < ?1+?2+?3)
INSERT INTO trash(id,entry_id,space_id,original_parent_id,original_name,trash_relative_path,deleted_by,deleted_at,original_path)
SELECT 'trash:'||x, 'entry:'||x, 'shared', '', 'file-'||x, '.a-nas-trash/retained/'||x,
       CASE WHEN x<=?1+?2 THEN 'alice' ELSE 'bob' END,
       '2026-11-29T12:00:00Z', ''
FROM i;`
	if _, err := store.db.ExecContext(ctx, addTrash, live, own, other); err != nil {
		tb.Fatal(err)
	}
	return NewLocalService(store, tb.TempDir(), trashScalePolicy{}, Options{
		AllowUnverifiedVolume: true,
		Now:                   func() time.Time { return time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC) },
	})
}

func BenchmarkListTrash(b *testing.B) {
	actor := accounts.User{ID: "alice", Username: "alice"}
	for _, tc := range []struct{ live, own, other int }{
		{200, 1, 0}, {50000, 1, 0}, {50000, 50, 0}, {50000, 10, 200},
	} {
		b.Run(fmt.Sprintf("live-%d-own-%d-other-%d", tc.live, tc.own, tc.other), func(b *testing.B) {
			service := trashScaleService(b, tc.live, tc.own, tc.other)
			ctx := context.Background()
			if results, err := service.ListTrash(ctx, actor); err != nil || len(results) != tc.own {
				b.Fatalf("expected %d results, got %d (%v)", tc.own, len(results), err)
			}
			b.ReportAllocs()
			for b.Loop() {
				if results, err := service.ListTrash(ctx, actor); err != nil || len(results) != tc.own {
					b.Fatalf("expected %d results, got %d (%v)", tc.own, len(results), err)
				}
			}
		})
	}
}

func TestTrashListingSizesOwnedItemsInVisibleSpaces(t *testing.T) {
	s := trashScaleService(t, 10, 4, 3)
	ctx := t.Context()
	_, err := s.store.db.ExecContext(ctx, `
UPDATE trash SET space_id='inaccessible' WHERE id='trash:12';
UPDATE trash SET deleted_at='2026-11-30T12:00:00Z' WHERE id='trash:13';
UPDATE trash SET deleted_at='2026-11-28T12:00:00Z' WHERE id='trash:14';
UPDATE trash SET original_parent_id='entry:1', original_path='old'
WHERE id IN ('trash:11', 'trash:14');
UPDATE entries SET kind='directory', name='moved', relative_path='moved' WHERE id='entry:1';
UPDATE entries SET kind='directory', size_bytes=500 WHERE id IN ('entry:11','entry:14');
INSERT INTO entries(id,space_id,parent_id,name,kind,relative_path,inode,size_bytes,modified_at,trashed,trash_id)
VALUES ('kid1','shared','entry:11','d','directory','trash-tree/d',101,1000,'2026-11-29T12:00:00Z',1,'trash:11'),
       ('kid2','shared','kid1','a','file','trash-tree/d/a',102,8,'2026-11-29T12:00:00Z',1,'trash:11'),
       ('kid3','shared','entry:11','b','file','trash-tree/b',103,12,'2026-11-29T12:00:00Z',1,'trash:11');
`)
	if err != nil {
		t.Fatal(err)
	}
	actor := accounts.User{ID: "alice", Username: "alice"}
	items, err := s.ListTrash(ctx, actor)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		id, kind, parent string
		size             int64
	}{
		{"trash:13", "file", "", 113},
		{"trash:11", "directory", "moved", 20},
		{"trash:14", "directory", "moved", 0},
	}
	if len(items) != len(want) {
		t.Fatalf("got %+v, want only three owned items in shared space", items)
	}
	for i, expected := range want {
		got := items[i]
		if got.ID != expected.id || string(got.Kind) != expected.kind || got.SizeBytes != expected.size ||
			got.OriginalPath != expected.parent || got.DeletedBy != actor.ID || got.OriginalGone {
			t.Errorf("item %d = %+v, want %+v", i, got, expected)
		}
	}
}
