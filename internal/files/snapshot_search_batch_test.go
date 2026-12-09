package files

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

type snapshotSearchPolicy struct{}

const snapshotSearchSpace = "synthetic-space"

func (snapshotSearchPolicy) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return []accounts.Space{{ID: snapshotSearchSpace, Kind: accounts.SpaceKindShared}}, nil
}

func (snapshotSearchPolicy) CanAccessSpace(_ context.Context, _ accounts.User, spaceID string, write bool) (bool, error) {
	return spaceID == snapshotSearchSpace && !write, nil
}

type searchFixture struct {
	t  testing.TB
	tx *sql.Tx
}

func newSearchFixture(tb testing.TB, seed func(searchFixture)) *Service {
	tb.Helper()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "catalog.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	tx, err := store.db.BeginTx(tb.Context(), nil)
	if err != nil {
		tb.Fatal(err)
	}
	defer tx.Rollback()
	f := searchFixture{tb, tx}
	f.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES ('old',?,'old','member','2026-01-01T00:00:00.000000000Z'), ('new',?,'new','member','2026-01-02T00:00:00.000000000Z')", snapshotSearchSpace, snapshotSearchSpace)
	seed(f)
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	return NewLocalService(store, tb.TempDir(), snapshotSearchPolicy{}, Options{AllowUnverifiedVolume: true})
}

func (f searchFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.tx.ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f searchFixture) version(snapshot, path, kind, mtime string, size int) {
	f.t.Helper()
	f.exec(`INSERT INTO snapshot_entries (id,snapshot_id,name,kind,size_bytes,backend_key,modified_at) VALUES (?,?,?,?,?,?,?)`,
		snapshot+":"+path, snapshot, filepath.Base(path), kind, size, path, mtime)
}

func (f searchFixture) live(space, path, kind, mtime string, size, inode int, trashed bool) {
	f.t.Helper()
	f.exec(`INSERT INTO entries (id,space_id,name,kind,relative_path,inode,size_bytes,modified_at,trashed) VALUES (?,?,?,?,?,?,?,?,?)`,
		space+":"+path, space, filepath.Base(path), kind, path, inode, size, mtime, trashed)
}

func TestSnapshotSearchChecksLiveVersionsWithinTheRequestedSpace(t *testing.T) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	s := newSearchFixture(t, func(f searchFixture) {
		f.version("new", "Z/report", "file", stamp, 8)
		f.version("old", "Z/report", "file", stamp, 4)
		f.live(snapshotSearchSpace, "Z/report", "file", stamp, 8, 1, false)
		f.version("new", "A/report-old", "file", stamp, 8)
		f.live("different-space", "A/report-old", "file", stamp, 8, 1, false)
		f.version("new", "B/report-trash", "file", stamp, 8)
		f.live(snapshotSearchSpace, "B/report-trash", "file", stamp, 8, 2, true)
		f.version("new", "C/report-folder", "file", stamp, 8)
		f.live(snapshotSearchSpace, "C/report-folder", "directory", stamp, 8, 3, false)
		f.version("new", "D/report-modified", "file", "2026-01-01T00:00:00.000000000Z", 8)
		f.live(snapshotSearchSpace, "D/report-modified", "file", stamp, 8, 4, false)
	})
	matches, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "report")
	if err != nil || truncated || len(matches) != 5 {
		t.Fatalf("SearchSnapshots = %+v, %v, %v", matches, truncated, err)
	}
	for i, want := range []struct {
		path          string
		live, current bool
	}{
		{"Z/report", true, true}, {"A/report-old", false, false}, {"B/report-trash", false, false}, {"C/report-folder", true, false}, {"D/report-modified", true, false},
	} {
		got := matches[i]
		if got.Path != want.path || got.InSpace != want.live || len(got.Versions) == 0 || got.Versions[0].Current != want.current {
			t.Errorf("match %d = %+v, want %+v", i, got, want)
		}
	}
	if len(matches[0].Versions) != 2 || matches[0].Versions[1].Current {
		t.Fatalf("versions = %+v", matches[0].Versions)
	}
	if matches, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "never"); err != nil || truncated || len(matches) != 0 {
		t.Fatalf("unmatched search = %+v, %v, %v", matches, truncated, err)
	}
}

func BenchmarkSearchSnapshots(b *testing.B) {
	for _, paths := range []int{1, 100, 500} {
		b.Run(fmt.Sprint(paths), func(b *testing.B) {
			const stamp = "2026-01-02T00:00:00.000000000Z"
			s := newSearchFixture(b, func(f searchFixture) {
				for i := range paths {
					path := fmt.Sprintf("files/报告-%04d.txt", i)
					f.version("new", path, "file", stamp, 8)
					f.version("old", path, "file", stamp, 4)
					if i%5 != 0 {
						f.live(snapshotSearchSpace, path, "file", stamp, 8, i+1, false)
					}
				}
			})
			b.ReportAllocs()
			for b.Loop() {
				matches, truncated, err := s.SearchSnapshots(b.Context(), accounts.User{}, snapshotSearchSpace, "报告")
				if err != nil || len(matches) != min(paths, 100) || truncated != (paths > 100) {
					b.Fatalf("search returned %d, truncated=%v, err=%v", len(matches), truncated, err)
				}
			}
		})
	}
}

func (f searchFixture) below(snapshot, parent, name, kind, stamp string, size int) {
	f.t.Helper()
	p := parent + "/" + name
	f.version(snapshot, p, kind, stamp, size)
	f.exec("UPDATE snapshot_entries SET parent_id = ? WHERE id = ?", snapshot+":"+parent, snapshot+":"+p)
}

func TestSnapshotFolderChangesUseOnlyTheirOwnDescendants(t *testing.T) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	const other = "2026-01-03T00:00:00.000000000Z"
	s := newSearchFixture(t, func(f searchFixture) {
		for _, folder := range []string{"A", "B", "B-old", "C", "D"} {
			f.version("new", folder, "directory", stamp, 0)
		}
		f.live(snapshotSearchSpace, "A", "directory", stamp, 0, 1, false)
		f.below("new", "A", "sub", "directory", stamp, 0)
		f.live(snapshotSearchSpace, "A/sub", "directory", stamp, 0, 2, false)
		f.below("new", "A/sub", "deleted.txt", "file", stamp, 3)
		// Another space has the same path, but this folder still lost the file.
		f.live("different-space", "A/sub/deleted.txt", "file", stamp, 3, 1, false)
		f.live(snapshotSearchSpace, "B", "directory", other, 0, 3, false)
		f.below("new", "B", "unknown-mtime.txt", "file", "", 4)
		f.live(snapshotSearchSpace, "B/unknown-mtime.txt", "file", other, 4, 4, false)
		f.below("new", "B-old", "gone.txt", "file", stamp, 4)
		f.live(snapshotSearchSpace, "C", "file", stamp, 8, 5, false)
		f.live(snapshotSearchSpace, "D", "directory", stamp, 0, 6, false)
		f.below("new", "D", "type", "directory", stamp, 0)
		f.live(snapshotSearchSpace, "D/type", "file", stamp, 8, 7, false)
		f.version("new", "file.txt", "file", stamp, 3)
		f.live(snapshotSearchSpace, "file.txt", "file", other, 3, 8, false)
	})
	entries, err := s.annotateChanges(t.Context(), Snapshot{ID: "new", SpaceID: snapshotSearchSpace}, "")
	want := []SnapshotChange{ChangeInside, "", ChangeRemoved, ChangeRemoved, ChangeInside, ChangeModified}
	if err != nil || len(entries) != len(want) {
		t.Fatalf("entries = %+v, %v", entries, err)
	}
	for i, name := range []string{"A", "B", "B-old", "C", "D", "file.txt"} {
		if got := entries[i]; got.Name != name || got.Change != want[i] {
			t.Errorf("entry %d = %q (%q), want %q (%q)", i, got.Name, got.Change, name, want[i])
		}
	}
}

func BenchmarkAnnotateSnapshotFolders(b *testing.B) {
	for _, count := range []int{1, 100, 500} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			const stamp = "2026-01-02T00:00:00.000000000Z"
			s := newSearchFixture(b, func(f searchFixture) {
				for i := range count {
					parent := fmt.Sprintf("目录-%04d", i)
					f.version("new", parent, "directory", stamp, 0)
					f.live(snapshotSearchSpace, parent, "directory", stamp, 0, 4*i+1, false)
					for j := range 3 {
						name := fmt.Sprintf("%d.txt", j)
						f.below("new", parent, name, "file", stamp, 8)
						if i%4 != 0 || j > 0 {
							f.live(snapshotSearchSpace, parent+"/"+name, "file", stamp, 8, 4*i+j+2, false)
						}
					}
				}
			})
			snapshot := Snapshot{ID: "new", SpaceID: snapshotSearchSpace}
			b.ReportAllocs()
			for b.Loop() {
				entries, err := s.annotateChanges(b.Context(), snapshot, "")
				if err != nil || len(entries) != count || entries[0].Change != ChangeInside {
					b.Fatalf("listing returned %d, err=%v", len(entries), err)
				}
			}
		})
	}
}

func TestSnapshotSearchRetainsAllVersionsOfTheLastIncludedPath(t *testing.T) {
	const newest = "2026-01-02T00:00:00.000000000Z"
	const middle = "2026-01-01T12:00:00.000000000Z"
	for _, morePaths := range []bool{false, true} {
		t.Run(fmt.Sprintf("morePaths=%t", morePaths), func(t *testing.T) {
			s := newSearchFixture(t, func(f searchFixture) {
				f.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES ('mid',?,'mid','member',?)", snapshotSearchSpace, middle)
				for p := range snapshotSearchPaths {
					path := fmt.Sprintf("docs/budget-%03d.txt", p)
					f.version("new", path, "file", newest, 8)
					f.version("old", path, "file", newest, 8)
				}
				f.version("mid", "docs/budget-099.txt", "file", "", 8)
				if morePaths {
					f.version("new", "docs/budget-100.txt", "file", newest, 8)
					f.version("old", "docs/budget-100.txt", "file", newest, 4)
				}
				f.live(snapshotSearchSpace, "docs/budget-099.txt", "file", newest, 8, 1, false)
			})
			got, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "budget")
			if err != nil || truncated != morePaths || len(got) != snapshotSearchPaths {
				t.Fatalf("matches=%d, truncated=%v, err=%v", len(got), truncated, err)
			}
			last := got[len(got)-1]
			if last.Path != "docs/budget-099.txt" || !last.InSpace || len(last.Versions) != 2 {
				t.Fatalf("last match = %+v", last)
			}
			first, second := last.Versions[0], last.Versions[1]
			if first.SnapshotID != "new" || first.Snapshots != 2 || !first.Current ||
				first.OldestAt.Format("2006-01-02") != "2026-01-01" ||
				second.SnapshotID != "mid" || second.Snapshots != 1 || !second.ModifiedAt.IsZero() || second.Current {
				t.Fatalf("last versions = %+v and %+v", first, second)
			}
		})
	}
}
