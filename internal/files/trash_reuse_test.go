package files_test

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Samba can reuse an empty recycle path as soon as the old file is gone,
// even if the service never finished removing its rows.
func interruptedSambaPurge(t *testing.T) (*raceFixture, files.TrashItem, files.Entry, string) {
	t.Helper()
	f := newRaceFixture(t)
	old := f.upload("", "report", "old")
	bin := filepath.Join(f.root, ".a-nas-trash", "owner")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(f.root, "report")
	recycled := filepath.Join(bin, "report")
	if err := os.Rename(source, recycled); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].EntryID != old.ID {
		t.Fatalf("first import = %+v, %v", items, err)
	}
	first := items[0]
	next := f.upload("", "report", "new")
	if _, err := f.db.Exec(`UPDATE trash SET deleted_at = '2000-01-01T00:00:00Z';
CREATE TRIGGER interrupt BEFORE DELETE ON trash BEGIN SELECT RAISE(ABORT, 'interrupted'); END`); err != nil {
		t.Fatal(err)
	}
	if err := f.service.Purge(f.ctx, f.owner, first.ID); err == nil {
		t.Fatal("purge unexpectedly succeeded")
	}
	if _, err := f.db.Exec("DROP TRIGGER interrupt"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(recycled); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("recycle path still occupied: %v", err)
	}
	return f, first, next, recycled
}

func TestSambaRecyclePathReusedAfterInterruptedPurge(t *testing.T) {
	f, first, next, recycled := interruptedSambaPurge(t)
	source := filepath.Join(f.root, "report")
	if err := os.Rename(source, recycled); err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil {
		t.Fatal(err)
	}
	if content, err := os.ReadFile(recycled); err != nil || string(content) != "new" {
		t.Fatalf("new file after ListTrash = %q, %v", content, err)
	}
	if len(items) != 1 || items[0].ID == first.ID || items[0].EntryID != next.ID || items[0].PurgeAt.Before(before.Add(30*24*time.Hour)) {
		t.Fatalf("want a fresh item for %s, got %+v", next.ID, items)
	}
	f.restore(items[0], files.ConflictAsk)
	if content, err := os.ReadFile(source); err != nil || string(content) != "new" {
		t.Fatalf("restored file = %q, %v", content, err)
	}
}

func TestSambaRecyclePathBecomesParent(t *testing.T) {
	f, _, _, recycled := interruptedSambaPurge(t)
	if err := os.Mkdir(recycled, 0o700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(recycled, "draft")
	if err := os.WriteFile(child, []byte("notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.ReconcileVisibleSpaces(f.ctx, f.owner); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(child); err != nil || string(b) != "notes" {
		t.Fatalf("background cleanup lost the new folder's child: %q, %v", b, err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].Name != "draft" {
		t.Fatalf("want the child as a separate item, got %+v, %v", items, err)
	}
}

func TestSambaRecycleReusedInode(t *testing.T) {
	f, first, next, recycled := interruptedSambaPurge(t)
	if err := os.Rename(filepath.Join(f.root, "report"), recycled); err != nil {
		t.Fatal(err)
	}
	// Simulate a number reused before any scan saw the new file. Both
	// files have three bytes, but the replacement has a different mtime.
	stamp := time.Unix(1600000000, 0)
	if err := os.Chtimes(recycled, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("DELETE FROM entries WHERE id = ?", next.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE entries SET inode = ? WHERE id = ?", inodeOf(t, recycled), first.EntryID); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].ID == first.ID {
		t.Fatalf("want a new retention period after inode reuse, got %+v, %v", items, err)
	}
	f.restore(items[0], files.ConflictAsk)
	if b, err := os.ReadFile(filepath.Join(f.root, "report")); err != nil || string(b) != "new" {
		t.Fatalf("restored file = %q, %v", b, err)
	}
}

func TestSambaRecycleInPlaceEditKeepsFileID(t *testing.T) {
	f := newRaceFixture(t)
	video := f.upload("", "clip.mp4", "original")
	bin := filepath.Join(f.root, ".a-nas-trash", "owner")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	recycled := filepath.Join(bin, video.Name)
	if err := os.Rename(filepath.Join(f.root, video.Name), recycled); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].EntryID != video.ID {
		t.Fatalf("first import = %+v, %v", items, err)
	}
	first := items[0]
	if _, err := f.db.Exec("UPDATE trash SET deleted_at = '2000-01-01T00:00:00Z' WHERE id = ?", first.ID); err != nil {
		t.Fatal(err)
	}
	const edited = "updated content"
	if err := os.WriteFile(recycled, []byte(edited), 0o600); err != nil {
		t.Fatal(err)
	}
	// A failed renewal must not detach the entry from its old trash row.
	if _, err := f.db.Exec("CREATE TRIGGER interrupt BEFORE UPDATE OF id ON trash BEGIN SELECT RAISE(ABORT, 'interrupted'); END"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.ListTrash(f.ctx, f.owner); err == nil {
		t.Fatal("interrupted renewal unexpectedly succeeded")
	}
	if _, err := f.db.Exec("DROP TRIGGER interrupt"); err != nil {
		t.Fatal(err)
	}
	var linked string
	if err := f.db.QueryRow("SELECT id FROM entries WHERE trash_id = ?", first.ID).Scan(&linked); err != nil || linked != video.ID {
		t.Fatalf("failed renewal left entry %q, %v", linked, err)
	}
	before := time.Now()
	items, err = f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].ID == first.ID || items[0].PurgeAt.Before(before.Add(30*24*time.Hour)) {
		t.Fatalf("expected a renewed trash item, got %+v, %v", items, err)
	}
	if err := f.service.Purge(f.ctx, f.owner, first.ID); !errors.Is(err, files.ErrNotFound) {
		t.Fatalf("purge by old trash ID = %v", err)
	}
	restored := f.restore(items[0], files.ConflictAsk)
	// Media playback opens the original entry ID, not the trash ID.
	content, err := f.service.OpenContent(f.ctx, f.owner, video.ID)
	if err != nil {
		t.Fatalf("open original ID %s after restoring %s: %v", video.ID, restored.ID, err)
	}
	defer func() { _ = content.Reader.Close() }()
	if got, err := io.ReadAll(content.Reader); err != nil || string(got) != edited || content.SizeBytes != int64(len(edited)) {
		t.Fatalf("restored content = %q, size %d, %v", got, content.SizeBytes, err)
	}
}

func TestSambaRecycleReusedPathCannotTakeAnotherTrashEntry(t *testing.T) {
	f, _, _, recycled := interruptedSambaPurge(t)
	kept := f.upload("", "kept", "original")
	item, err := f.service.Delete(f.ctx, f.owner, f.space.ID, kept.ID)
	if err != nil {
		t.Fatal(err)
	}
	var relative string
	if err := f.db.QueryRow("SELECT trash_relative_path FROM trash WHERE id = ?", item.ID).Scan(&relative); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(f.root, filepath.FromSlash(relative)), recycled); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].ID != item.ID || items[0].EntryID != kept.ID {
		t.Fatalf("another link took the existing trash entry: %+v, %v", items, err)
	}
	if restored := f.restore(item, files.ConflictAsk); restored.ID != kept.ID {
		t.Fatalf("restored entry = %s, want %s", restored.ID, kept.ID)
	}
	if items, err := f.service.ListTrash(f.ctx, f.owner); err != nil || len(items) != 0 {
		t.Fatalf("another link took the restored entry: %+v, %v", items, err)
	}
	if got := f.ids("")[kept.Name]; got != kept.ID {
		t.Fatalf("entry after another scan = %s, want %s", got, kept.ID)
	}
}

func TestSambaRecyclePurgeDuringRestore(t *testing.T) {
	f := newRaceFixture(t)
	bin := filepath.Join(f.root, ".a-nas-trash", "owner")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	recycled := filepath.Join(bin, "draft")
	if err := os.WriteFile(recycled, []byte("draft"), 0o600); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 {
		t.Fatalf("import = %+v, %v", items, err)
	}
	first := items[0]
	f.fs.hooks(nil, func(from, to string) {
		// SMB immediately recycles the restored file again: same inode,
		// path and bytes. The first restore has not committed yet.
		if err := os.Rename(to, from); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(f.ctx, 200*time.Millisecond)
		defer cancel()
		if err := f.service.Purge(ctx, f.owner, first.ID); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("concurrent purge = %v, want to wait for the restore", err)
		}
	})
	_, err = f.service.Restore(f.ctx, f.owner, first.ID, "", "", files.ConflictAsk)
	if !errors.Is(err, files.ErrNotFound) {
		t.Fatalf("restored file already moved again: %v", err)
	}
	f.fs.hooks(nil, nil)
	items, err = f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].ID == first.ID || items[0].EntryID != first.EntryID {
		t.Fatalf("second import = %+v, %v", items, err)
	}
	f.restore(items[0], files.ConflictAsk)
}

func TestSambaRecycleExpirationAfterInterruptedPurge(t *testing.T) {
	f, _, _, recycled := interruptedSambaPurge(t)
	other := filepath.Join(filepath.Dir(recycled), "other")
	if err := os.WriteFile(other, []byte("expired"), 0o600); err != nil {
		t.Fatal(err)
	}
	items, err := f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 1 || items[0].Name != "other" {
		t.Fatalf("expected stale rows removed, got %+v, %v", items, err)
	}
	if _, err := f.db.Exec("UPDATE trash SET deleted_at = '2000-01-01T00:00:00Z'"); err != nil {
		t.Fatal(err)
	}
	items, err = f.service.ListTrash(f.ctx, f.owner)
	if err != nil || len(items) != 0 {
		t.Fatalf("expired items = %+v, %v", items, err)
	}
	if _, err := os.Stat(other); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired file remains: %v", err)
	}
}

func TestSambaRecycleStaleActionsBeforeNextScan(t *testing.T) {
	for _, action := range []string{"purge", "restore"} {
		t.Run(action, func(t *testing.T) {
			f, first, _, recycled := interruptedSambaPurge(t)
			if err := os.Rename(filepath.Join(f.root, "report"), recycled); err != nil {
				t.Fatal(err)
			}
			current := filepath.Join(f.root, "current")
			f.upload("", "current", "keep")
			var err error
			if action == "purge" {
				err = f.service.Purge(f.ctx, f.owner, first.ID)
			} else {
				_, err = f.service.Restore(f.ctx, f.owner, first.ID, "", "current", files.ConflictReplace)
			}
			if !errors.Is(err, files.ErrNotFound) {
				t.Errorf("stale %s = %v, want ErrNotFound", action, err)
			}
			for path, want := range map[string]string{current: "keep", recycled: "new"} {
				if got, err := os.ReadFile(path); err != nil || string(got) != want {
					t.Errorf("%s after stale %s = %q, %v", path, action, got, err)
				}
			}
		})
	}
}
