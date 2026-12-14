package files

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

type removedBoundPolicy struct{}

const removedBoundSpace = "removed-synthetic"

func (removedBoundPolicy) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return []accounts.Space{{ID: removedBoundSpace, Kind: accounts.SpaceKindShared}}, nil
}

func (removedBoundPolicy) CanAccessSpace(_ context.Context, _ accounts.User, spaceID string, write bool) (bool, error) {
	return spaceID == removedBoundSpace && !write, nil
}

func BenchmarkRemovedSnapshotResultsWithinBudget(b *testing.B) {
	for _, tc := range []struct {
		name          string
		paths, copies int
	}{
		{"small", 10, 1},
		{"many-removed", 5000, 1},
		{"mostly-duplicate", 150, 50},
	} {
		b.Run(tc.name, func(b *testing.B) {
			s := newRemovedBoundFixture(b, tc.paths, tc.copies)
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				got, truncated, err := s.RemovedEntries(b.Context(), accounts.User{}, removedBoundSpace)
				if err != nil || truncated != (tc.paths > removedEntriesLimit) || len(got) != min(tc.paths, removedEntriesLimit) {
					b.Fatalf("removed=%d truncated=%v error=%v", len(got), truncated, err)
				}
			}
		})
	}
}

// newRemovedBoundFixture uses only disposable local directories and SQLite.
func newRemovedBoundFixture(tb testing.TB, paths, copies int) *Service {
	tb.Helper()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "removed.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	tx, err := store.db.BeginTx(tb.Context(), nil)
	if err != nil {
		tb.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	exec := func(q string, a ...any) {
		if _, err := tx.ExecContext(tb.Context(), q, a...); err != nil {
			tb.Fatal(err)
		}
	}
	for c := range copies {
		id := fmt.Sprintf("copy-%03d", c)
		stamp := fmt.Sprintf("2026-01-02T00:%02d:00.000000000Z", c)
		exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at,file_count) VALUES (?,?,?,'member',?,?)", id, removedBoundSpace, id, stamp, paths)
		for p := range paths {
			name := fmt.Sprintf("removed-%05d.txt", p)
			exec("INSERT INTO snapshot_entries(id,snapshot_id,name,kind,size_bytes,backend_key,modified_at) VALUES (?,?,?,'file',8,?,?)", id+":"+name, id, name, name, stamp)
		}
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	return NewLocalService(store, tb.TempDir(), removedBoundPolicy{}, Options{AllowUnverifiedVolume: true})
}

func TestRemovedEntriesPreserveCapAndNewestCopy(t *testing.T) {
	for _, tc := range []struct {
		name                string
		paths, copies, want int
		truncated           bool
	}{
		{"exact-cap", 200, 1, 200, false},
		{"over-cap", 201, 1, 200, true},
		{"duplicate-snapshots", 150, 3, 150, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newRemovedBoundFixture(t, tc.paths, tc.copies)
			got, truncated, err := s.RemovedEntries(t.Context(), accounts.User{}, removedBoundSpace)
			if err != nil || truncated != tc.truncated || len(got) != tc.want {
				t.Fatalf("removed=%d truncated=%v error=%v", len(got), truncated, err)
			}
			for i, item := range got {
				if want := fmt.Sprintf("removed-%05d.txt", i); item.Path != want || item.SnapshotID != fmt.Sprintf("copy-%03d", tc.copies-1) || item.FileCount != 1 || item.SizeBytes != 8 || item.InTrash {
					t.Fatalf("entry %d = %+v, want %s from the newest snapshot", i, item, want)
				}
			}
		})
	}
}

func TestRemovedSnapshotCapsCandidatesBeforeAnnotation(t *testing.T) {
	s := newRemovedBoundFixture(t, 2*removedEntriesLimit, 1)
	got, err := s.removedIn(t.Context(), Snapshot{ID: "copy-000", SpaceID: removedBoundSpace})
	if err != nil || len(got) != removedEntriesLimit+1 {
		t.Fatalf("read %d candidates, want the budget plus one, err=%v", len(got), err)
	}
}
