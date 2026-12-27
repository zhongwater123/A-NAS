package files

import (
	"context"
	"io/fs"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// sambaTrashScan supplies a parent-first scan of an isolated
// per-user trash directory. No filesystem writes or broker needed.
type sambaTrashScan struct {
	FileSystem
	t       testing.TB
	path    string
	entries []ScanEntry
	scans   int
}

func (fs *sambaTrashScan) Scan(_ context.Context, name string, skip ScanSkip) ([]ScanEntry, error) {
	fs.t.Helper()
	if name != fs.path || len(skip.Names)+len(skip.Prefixes)+len(skip.Opaque) != 0 || skip.Shallow || skip.Strict || skip.Limit != 0 {
		fs.t.Fatalf("Scan(%q, %+v), want full scan of %q", name, skip, fs.path)
	}
	fs.scans++
	return fs.entries, nil
}

// Samba has moved each live file in the fixture out of its former path.
func (*sambaTrashScan) Lstat(context.Context, string) (FileInfo, error) {
	return FileInfo{}, fs.ErrNotExist
}

func sambaScanEntry(path, name, kind string, inode uint64) ScanEntry {
	return ScanEntry{Path: path, Info: FileInfo{Name: name, Kind: kind, Inode: inode, Size: 10, ModTime: sambaScanTime}}
}

var sambaScanTime = time.Date(2026, time.December, 10, 0, 0, 0, 0, time.UTC)

func TestReconcileSambaTrashPreservesDirectoryCoverageAndIDs(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	const relativeRoot = ".a-nas-trash/owner/"
	fake := &sambaTrashScan{
		t: t, path: filepath.Join(root, ".a-nas-trash", "owner"),
		entries: []ScanEntry{
			sambaScanEntry("Batch", "Batch", KindDirectory, 10),
			sambaScanEntry("Batch/folder", "folder", KindDirectory, 11),
			sambaScanEntry("Batch/folder/attached.txt", "attached.txt", KindFile, 12),
			sambaScanEntry("Batch (1)", "Batch (1)", KindDirectory, 20),
			sambaScanEntry("Batch (1)/sibling.txt", "sibling.txt", KindFile, 21),
			sambaScanEntry("batch", "batch", KindDirectory, 30),
			sambaScanEntry("batch/case.txt", "case.txt", KindFile, 31),
			sambaScanEntry("other", "other", KindDirectory, 40),
			sambaScanEntry("other/归档", "归档", KindDirectory, 41),
			sambaScanEntry("other/归档/protected.txt", "protected.txt", KindFile, 42),
			sambaScanEntry("other/归档.txt", "归档.txt", KindFile, 43),
			sambaScanEntry("rec-a", "rec-a", KindDirectory, 70),
			sambaScanEntry("rec-b", "rec-b", KindDirectory, 71),
			sambaScanEntry("rec-c", "rec-c", KindDirectory, 72),
			sambaScanEntry("recorded.txt", "recorded.txt", KindFile, 50),
			sambaScanEntry("shortcut", "shortcut", KindSymlink, 60),
		},
	}
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	space := accounts.Space{ID: "space:synthetic"}
	actor := accounts.User{ID: "user:synthetic", Username: "owner"}
	now := sambaScanTime
	service := NewService(store, root, nil, fake, Options{Now: func() time.Time { return now }})

	seedEntry := func(id, name, kind, relative string, inode uint64, trashID string) {
		t.Helper()
		if _, err := store.db.ExecContext(ctx, "INSERT INTO entries(id, space_id, name, kind, relative_path, inode, size_bytes, modified_at, trashed, trash_id) VALUES (?, ?, ?, ?, ?, ?, 10, ?, ?, ?)",
			id, space.ID, name, kind, relative, inode, formatTime(now), trashID != "", trashID); err != nil {
			t.Fatal(err)
		}
	}
	seedTrash := func(entryID, name, kind, relative string, inode uint64, trashID string) {
		t.Helper()
		seedEntry(entryID, name, kind, relativeRoot+relative, inode, trashID)
		if _, err := store.db.ExecContext(ctx, "INSERT INTO trash(id, entry_id, space_id, original_name, trash_relative_path, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			trashID, entryID, space.ID, name, relativeRoot+relative, actor.ID, formatTime(now)); err != nil {
			t.Fatal(err)
		}
	}
	seedTrash("file:web", "Batch", KindDirectory, "Batch", 10, "trash:web")
	seedEntry("file:attached", "attached.txt", KindFile, relativeRoot+"Batch/folder/attached.txt", 12, "trash:web")
	seedTrash("file:nested", "归档", KindDirectory, "other/归档", 41, "trash:nested")
	seedTrash("file:rec-a", "rec-a", KindDirectory, "rec-a", 70, "trash:rec-a")
	seedTrash("file:rec-b", "rec-b", KindDirectory, "rec-b", 71, "trash:rec-b")
	seedTrash("file:rec-c", "rec-c", KindDirectory, "rec-c", 72, "trash:rec-c")
	seedTrash("file:recorded", "recorded.txt", KindFile, "recorded.txt", 50, "trash:recorded")
	seedEntry("file:sibling", "sibling.txt", KindFile, "Batch (1)/sibling.txt", 21, "")
	seedEntry("file:case", "case.txt", KindFile, "batch/case.txt", 31, "")
	seedEntry("file:suffix", "归档.txt", KindFile, "other/归档.txt", 43, "")

	type record struct{ relative, entry string }
	want := []record{
		{relativeRoot + "Batch", "file:web"},
		{relativeRoot + "other/归档", "file:nested"},
		{relativeRoot + "rec-a", "file:rec-a"},
		{relativeRoot + "rec-b", "file:rec-b"},
		{relativeRoot + "rec-c", "file:rec-c"},
		{relativeRoot + "recorded.txt", "file:recorded"},
		{relativeRoot + "Batch (1)/sibling.txt", "file:sibling"},
		{relativeRoot + "batch/case.txt", "file:case"},
		{relativeRoot + "other/归档.txt", "file:suffix"},
	}
	for pass := range 2 {
		if pass == 1 {
			// An earlier directory still covers a child the scan supplied
			// after visiting other recorded directories.
			fake.entries = append(fake.entries, sambaScanEntry("Batch/late.txt", "late.txt", KindFile, 100))
		}
		if err := service.reconcileSambaTrash(ctx, actor, space, root); err != nil {
			t.Fatal(err)
		}
		got := func() []record {
			rows, err := store.db.QueryContext(ctx, "SELECT trash_relative_path, entry_id FROM trash ORDER BY rowid")
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			var records []record
			for rows.Next() {
				var row record
				if err := rows.Scan(&row.relative, &row.entry); err != nil {
					t.Fatal(err)
				}
				records = append(records, row)
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			return records
		}()
		if !slices.Equal(got, want) || fake.scans != pass+1 {
			t.Fatalf("pass %d: got %v from %d scans, want %v from %d scans", pass+1, got, fake.scans, want, pass+1)
		}
	}
	var attachedTrash string
	if err := store.db.QueryRowContext(ctx, "SELECT trash_id FROM entries WHERE id = 'file:attached'").Scan(&attachedTrash); err != nil || attachedTrash != "trash:web" {
		t.Fatalf("attached child trash = %q, %v; want original Web trash ID", attachedTrash, err)
	}
}
