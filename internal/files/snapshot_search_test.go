package files

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// Reading the catalog's rows of many snapshots at once: search, changes and
// what is gone, with rows put there directly.

const (
	snapshotRowsSpace = "synthetic-space"
	oldSnapshotAt     = "2026-01-01T00:00:00.000000000Z"
	newSnapshotAt     = "2026-01-02T00:00:00.000000000Z"
)

// snapshotRowsPolicy lets everyone read one space.
type snapshotRowsPolicy struct{}

func (snapshotRowsPolicy) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return []accounts.Space{{ID: snapshotRowsSpace, Kind: accounts.SpaceKindShared}}, nil
}

func (snapshotRowsPolicy) CanAccessSpace(_ context.Context, _ accounts.User, spaceID string, write bool) (bool, error) {
	return spaceID == snapshotRowsSpace && !write, nil
}

type snapshotRows struct {
	t  *testing.T
	tx *sql.Tx
}

func newSnapshotRows(t *testing.T, seed func(snapshotRows)) *Service {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	tx, err := store.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	seed(snapshotRows{t, tx})
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return NewLocalService(store, t.TempDir(), snapshotRowsPolicy{}, Options{AllowUnverifiedVolume: true})
}

func (r snapshotRows) exec(query string, args ...any) {
	r.t.Helper()
	if _, err := r.tx.ExecContext(r.t.Context(), query, args...); err != nil {
		r.t.Fatal(err)
	}
}

func (r snapshotRows) snapshot(id, spaceID, createdAt string, fileCount int) {
	r.t.Helper()
	r.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at,file_count) VALUES (?,?,?,'member',?,?)",
		id, spaceID, id, createdAt, fileCount)
}

func (r snapshotRows) holds(snapshot, key string, kind EntryKind, modifiedAt string, size int) {
	r.t.Helper()
	parentID := ""
	if folder := path.Dir(key); folder != "." {
		parentID = snapshot + ":" + folder
	}
	r.exec("INSERT INTO snapshot_entries(id,snapshot_id,parent_id,name,kind,size_bytes,backend_key,modified_at) VALUES (?,?,?,?,?,?,?,?)",
		snapshot+":"+key, snapshot, parentID, path.Base(key), kind, size, key, modifiedAt)
}

func (r snapshotRows) live(spaceID, key string, kind EntryKind, modifiedAt string, size int, trashed bool) {
	r.t.Helper()
	r.exec(`INSERT INTO entries(id,space_id,name,kind,relative_path,inode,size_bytes,modified_at,trashed)
SELECT ?,?,?,?,?,COUNT(*)+1,?,?,? FROM entries`, spaceID+":"+key, spaceID, path.Base(key), kind, key, size, modifiedAt, trashed)
}

func TestSnapshotSearchRanksExactNamesFirstAndStopsAtItsLimits(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		partial, copies, exact int
		want                   int
		last                   int // the snapshots counted for the last path
		truncated              bool
	}{
		{"100 paths", 100, 2, 0, 100, 2, false},
		{"101 paths", 100, 2, 1, 100, 2, true},
		{"101 paths of that name", 1, 1, 101, 100, 1, true},
		{"5000 rows", 50, 100, 0, 50, 100, false},
		{"5001 rows", 50, 100, 1, 51, 99, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var order []string
			newest := fmt.Sprintf("copy-%03d", tc.copies-1)
			s := newSnapshotRows(t, func(rows snapshotRows) {
				for index := range tc.copies {
					id := fmt.Sprintf("copy-%03d", index)
					rows.snapshot(id, snapshotRowsSpace, fmt.Sprintf("2026-01-02T00:00:00.%09dZ", index), 0)
					for number := range tc.partial {
						rows.holds(id, fmt.Sprintf("A-%03d/plan-old.txt", number), EntryKindFile, oldSnapshotAt, 8)
					}
				}
				for number := range tc.exact {
					order = append(order, fmt.Sprintf("Z-%03d/PLaN", number))
					rows.holds(newest, order[number], EntryKindFile, oldSnapshotAt, 8)
				}
				rows.snapshot("other", "different-space", newSnapshotAt, 0)
				rows.holds("other", "0/plan", EntryKindFile, oldSnapshotAt, 8)
			})
			for number := range tc.partial {
				order = append(order, fmt.Sprintf("A-%03d/plan-old.txt", number))
			}
			matches, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotRowsSpace, "plan")
			if err != nil || truncated != tc.truncated || len(matches) != tc.want {
				t.Fatalf("%d matches, truncated = %v, %v; want %d, %v", len(matches), truncated, err, tc.want, tc.truncated)
			}
			for index, match := range matches {
				copies := tc.copies
				switch {
				case index < tc.exact:
					copies = 1
				case index == tc.want-1:
					copies = tc.last
				}
				if match.Path != order[index] || len(match.Versions) != 1 ||
					match.Versions[0].SnapshotID != newest || match.Versions[0].Snapshots != copies {
					t.Fatalf("match %d = %+v, want %s in %d snapshots, newest %s", index, match, order[index], copies, newest)
				}
			}
		})
	}
}

func TestSnapshotSearchTakesItsQueryLiterally(t *testing.T) {
	s := newSnapshotRows(t, func(rows snapshotRows) {
		rows.snapshot("new", snapshotRowsSpace, newSnapshotAt, 0)
		for _, key := range []string{"A/x%_.txt", "B/unrelated.txt", `C/a\b`, "Z/%_.TXT"} {
			rows.holds("new", key, EntryKindFile, newSnapshotAt, 8)
		}
	})
	for _, tc := range []struct {
		query string
		want  []string
		err   error
	}{
		{"%_.txt", []string{"Z/%_.TXT", "A/x%_.txt"}, nil},
		{`\`, []string{`C/a\b`}, nil},
		{"never", nil, nil},
		{strings.Repeat("长", 100), nil, nil},
		{strings.Repeat("长", 101), nil, ErrInvalidQuery},
		{" \t", nil, ErrInvalidQuery},
	} {
		matches, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotRowsSpace, tc.query)
		var paths []string
		for _, match := range matches {
			paths = append(paths, match.Path)
		}
		if !errors.Is(err, tc.err) || truncated || !slices.Equal(paths, tc.want) {
			t.Errorf("search for %q = %q, %v, %v; want %q, %v", tc.query, paths, truncated, err, tc.want, tc.err)
		}
	}
}

// A path is in the space when the catalog lists it there, whatever it is; a
// version of a file is current when size and modification time are the same.
// A folder is one version, whenever something was put into it.
// Snapshots from before those times were recorded keep versions apart.
func TestSnapshotSearchTellsWhichVersionTheSpaceHolds(t *testing.T) {
	type found struct {
		inSpace bool
		current []bool // by version, newest first
	}
	want := map[string]found{}
	s := newSnapshotRows(t, func(rows snapshotRows) {
		rows.snapshot("old", snapshotRowsSpace, oldSnapshotAt, 0)
		rows.snapshot("new", snapshotRowsSpace, newSnapshotAt, 0)
		add := func(key, modifiedAt string, oldSize, newSize int, result found) {
			want[key] = result
			rows.holds("old", key, EntryKindFile, modifiedAt, oldSize)
			rows.holds("new", key, EntryKindFile, modifiedAt, newSize)
		}
		add("report/edited", newSnapshotAt, 4, 8, found{true, []bool{true, false}})
		rows.live(snapshotRowsSpace, "report/edited", EntryKindFile, newSnapshotAt, 8, false)
		add("report/touched", oldSnapshotAt, 8, 8, found{true, []bool{false}})
		rows.live(snapshotRowsSpace, "report/touched", EntryKindFile, newSnapshotAt, 8, false)
		add("report/untimed", "", 8, 8, found{true, []bool{false, false}})
		rows.live(snapshotRowsSpace, "report/untimed", EntryKindFile, newSnapshotAt, 8, false)
		add("report/now a folder", newSnapshotAt, 8, 8, found{true, []bool{false}})
		rows.live(snapshotRowsSpace, "report/now a folder", EntryKindDirectory, newSnapshotAt, 8, false)
		add("report/elsewhere", newSnapshotAt, 8, 8, found{false, []bool{false}})
		rows.live("different-space", "report/elsewhere", EntryKindFile, newSnapshotAt, 8, false)
		add("report/trashed", newSnapshotAt, 8, 8, found{false, []bool{false}})
		rows.live(snapshotRowsSpace, "report/trashed", EntryKindFile, newSnapshotAt, 8, true)
		want["report"] = found{true, []bool{false}}
		rows.holds("old", "report", EntryKindDirectory, oldSnapshotAt, 4096)
		rows.holds("new", "report", EntryKindDirectory, newSnapshotAt, 8192)
		rows.live(snapshotRowsSpace, "report", EntryKindDirectory, newSnapshotAt, 8192, false)
	})
	got := map[string]found{}
	for key := range want {
		matches, _, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotRowsSpace, path.Base(key))
		if err != nil || len(matches) != 1 {
			t.Fatalf("search for %s = %+v, %v", key, matches, err)
		}
		result := found{inSpace: matches[0].InSpace}
		for _, version := range matches[0].Versions {
			result.current = append(result.current, version.Current)
		}
		got[matches[0].Path] = result
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("found %+v, want %+v", got, want)
	}
}

func TestSnapshotFolderChangesUseOnlyTheirOwnDescendants(t *testing.T) {
	s := newSnapshotRows(t, func(rows snapshotRows) {
		rows.snapshot("new", snapshotRowsSpace, newSnapshotAt, 0)
		folder := func(key string) {
			rows.holds("new", key, EntryKindDirectory, newSnapshotAt, 0)
			rows.live(snapshotRowsSpace, key, EntryKindDirectory, oldSnapshotAt, 0, false) // its own time does not count
		}
		folder("deep")
		folder("deep/sub")
		rows.holds("new", "deep/sub/gone.txt", EntryKindFile, newSnapshotAt, 3)
		rows.live("different-space", "deep/sub/gone.txt", EntryKindFile, newSnapshotAt, 3, false)
		folder("same")
		rows.holds("new", "same/untimed.txt", EntryKindFile, "", 4)
		rows.live(snapshotRowsSpace, "same/untimed.txt", EntryKindFile, newSnapshotAt, 4, false)
		rows.holds("new", "same-old", EntryKindDirectory, newSnapshotAt, 0)
		rows.holds("new", "same-old/gone.txt", EntryKindFile, newSnapshotAt, 4)
		folder("resized")
		rows.holds("new", "resized/a.txt", EntryKindFile, newSnapshotAt, 4)
		rows.live(snapshotRowsSpace, "resized/a.txt", EntryKindFile, newSnapshotAt, 5, false)
		folder("touched")
		rows.holds("new", "touched/a.txt", EntryKindFile, newSnapshotAt, 4)
		rows.live(snapshotRowsSpace, "touched/a.txt", EntryKindFile, oldSnapshotAt, 4, false)
		folder("replaced")
		rows.holds("new", "replaced/folder", EntryKindDirectory, newSnapshotAt, 0)
		rows.live(snapshotRowsSpace, "replaced/folder", EntryKindFile, newSnapshotAt, 8, false)
		rows.holds("new", "now a file", EntryKindDirectory, newSnapshotAt, 0)
		rows.live(snapshotRowsSpace, "now a file", EntryKindFile, newSnapshotAt, 8, false)
		rows.holds("new", "touched.txt", EntryKindFile, newSnapshotAt, 3)
		rows.live(snapshotRowsSpace, "touched.txt", EntryKindFile, oldSnapshotAt, 3, false)
	})
	entries, err := s.annotateChanges(t.Context(), Snapshot{ID: "new", SpaceID: snapshotRowsSpace}, "")
	if err != nil {
		t.Fatal(err)
	}
	changes := map[string]SnapshotChange{}
	for _, entry := range entries {
		changes[entry.Name] = entry.Change
	}
	if want := map[string]SnapshotChange{
		"deep": ChangeInside, "same": "", "same-old": ChangeRemoved, "resized": ChangeInside, "touched": ChangeInside,
		"replaced": ChangeInside, "now a file": ChangeRemoved, "touched.txt": ChangeModified,
	}; !reflect.DeepEqual(changes, want) {
		t.Fatalf("changes = %q, want %q", changes, want)
	}
}

// The list of what is gone holds 200 items, each from the newest snapshot
// that has it, and looks into no snapshot after a million files.
func TestRemovedEntriesStopAtTheirLimits(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		items, copies, fileCount int
		oldest                   bool // one more item, in an older snapshot
		want                     int
		truncated                bool
	}{
		{"200 items", 200, 1, 200, false, 200, false},
		{"201 items", 201, 1, 201, false, 200, true},
		{"200 items and an older one", 200, 1, 200, true, 200, true},
		{"150 items in three snapshots", 150, 3, 150, false, 150, false},
		{"a file less than a million", 2, 1, 999_999, true, 3, false},
		{"a million files", 2, 1, 1_000_000, true, 2, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var want []string
			s := newSnapshotRows(t, func(rows snapshotRows) {
				for index := range tc.copies {
					id := fmt.Sprintf("copy-%d", index)
					rows.snapshot(id, snapshotRowsSpace, fmt.Sprintf("2026-01-02T00:00:0%d.000000000Z", index), tc.fileCount)
					for number := range tc.items {
						rows.holds(id, fmt.Sprintf("gone-%03d.txt", number), EntryKindFile, newSnapshotAt, 8)
					}
				}
				for number := range tc.items {
					want = append(want, fmt.Sprintf("copy-%d:gone-%03d.txt", tc.copies-1, number))
				}
				if tc.oldest {
					rows.snapshot("oldest", snapshotRowsSpace, oldSnapshotAt, 1)
					rows.holds("oldest", "another.txt", EntryKindFile, newSnapshotAt, 8)
					want = append(want, "oldest:another.txt")
				}
			})
			items, truncated, err := s.RemovedEntries(t.Context(), accounts.User{}, snapshotRowsSpace)
			var got []string
			for _, item := range items {
				got = append(got, item.EntryID)
			}
			if err != nil || truncated != tc.truncated || !slices.Equal(got, want[:tc.want]) {
				t.Fatalf("%d items %q, truncated = %v, %v; want %d, %v", len(got), got, truncated, err, tc.want, tc.truncated)
			}
		})
	}
}
