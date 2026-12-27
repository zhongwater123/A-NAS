package files_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Interleave a second commit after the replace check but before the kernel
// moves the first request's target. No clocks or goroutine ordering involved.
type replacementWindow struct {
	files.FileSystem
	before    func()
	loseReply bool
}

func (w *replacementWindow) Rename(ctx context.Context, from, to string) error {
	if w.before == nil || filepath.Base(from) != "draft.txt" || filepath.Base(to) != "content" {
		return w.FileSystem.Rename(ctx, from, to)
	}
	before := w.before
	w.before = nil
	before()
	if err := w.FileSystem.Rename(ctx, from, to); err != nil {
		return err
	}
	if w.loseReply {
		return errBrokerGone
	}
	return nil
}

func TestReplacementCommitDoesNotRecycleNewArrival(t *testing.T) {
	for _, tc := range []struct {
		name       string
		lost, edit bool
		meanwhile  string
	}{
		{"second commit", false, false, ""},
		{"second commit and lost reply", true, false, ""},
		{"listed before retry", true, false, "list"},
		{"reconciled before retry", true, false, "reconcile"},
		{"original name taken again", true, false, "third"},
		{"same inode edited", false, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := &replacementWindow{loseReply: tc.lost}
			f := newUploadFixtureOn(t, func(volume string) files.FileSystem {
				w.FileSystem = files.NewRootFileSystem(volume, true)
				return w
			})
			original := f.send(t, files.UploadRequest{Name: "draft.txt"}, "old")
			request := files.UploadRequest{Name: "draft.txt", Size: 4, Conflict: files.ConflictReplace}
			late := f.begin(t, request)
			if _, err := f.service.WriteUpload(f.ctx, late, 0, strings.NewReader("late")); err != nil {
				t.Fatal(err)
			}
			currentID := original.Entry.ID
			w.before = func() {
				if tc.edit {
					if err := os.WriteFile(filepath.Join(f.root, request.Name), []byte("current"), 0o600); err != nil {
						t.Fatal(err)
					}
					return
				}
				first := f.send(t, request, "current")
				if !first.Replaced || first.Entry.Name != request.Name {
					t.Fatalf("first commit = %+v", first)
				}
				currentID = first.Entry.ID
			}
			saved, err := f.service.CommitUpload(f.ctx, f.alice, late)
			if tc.lost {
				if !errors.Is(err, errBrokerGone) || !late.Retryable(err) {
					t.Fatalf("lost reply = %v", err)
				}
				switch tc.meanwhile {
				case "list":
					if _, err := f.service.ListTrash(f.ctx, f.alice); err != nil {
						t.Fatal(err)
					}
				case "reconcile":
					if err := f.service.ReconcileVisibleSpaces(f.ctx, f.alice); err != nil {
						t.Fatal(err)
					}
				case "third":
					if err := os.WriteFile(filepath.Join(f.root, request.Name), []byte("third"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				saved, err = f.service.CommitUpload(f.ctx, f.alice, late)
			}
			currentName := request.Name
			if tc.meanwhile == "third" {
				currentName = "draft (恢复).txt"
				if data, err := os.ReadFile(filepath.Join(f.root, request.Name)); err != nil || string(data) != "third" {
					t.Errorf("latest file = %q, %v", data, err)
				}
			}
			if w.before != nil || err != nil || saved.Replaced || saved.Entry.Name != "draft (1).txt" {
				t.Errorf("late commit = %+v, %v, want a separate file", saved, err)
			}
			for name, want := range map[string]string{currentName: "current", "draft (1).txt": "late"} {
				if data, err := os.ReadFile(filepath.Join(f.root, name)); err != nil || string(data) != want {
					t.Errorf("%s = %q, %v, want %q", name, data, err, want)
				}
			}
			items, err := f.service.ListTrash(f.ctx, f.alice)
			if err != nil || (tc.edit && len(items) != 0) || (!tc.edit && (len(items) != 1 || items[0].EntryID != original.Entry.ID)) {
				t.Errorf("unexpected trash after replacement: %+v, %v", items, err)
			}
			if entry, _, err := f.service.Lookup(f.ctx, f.alice, currentID); err != nil || entry.Name != currentName {
				t.Errorf("current file lost its ID: %+v, %v", entry, err)
			}
		})
	}
}

func TestReplacementUndoFollowsMovedParent(t *testing.T) {
	for _, action := range []string{"retry", "cancel"} {
		t.Run(action, func(t *testing.T) {
			w := &replacementWindow{loseReply: true}
			f := newUploadFixtureOn(t, func(volume string) files.FileSystem {
				w.FileSystem = files.NewRootFileSystem(volume, true)
				return w
			})
			dir, err := f.service.CreateDirectory(f.ctx, f.alice, f.space.ID, "", "docs")
			if err != nil {
				t.Fatal(err)
			}
			request := files.UploadRequest{ParentID: dir.ID, Name: "draft.txt", Size: 4, Conflict: files.ConflictReplace}
			f.send(t, request, "old")
			late := f.begin(t, request)
			if _, err := f.service.WriteUpload(f.ctx, late, 0, strings.NewReader("late")); err != nil {
				t.Fatal(err)
			}
			var current files.CommittedUpload
			w.before = func() { current = f.send(t, request, "current") }
			if _, err := f.service.CommitUpload(f.ctx, f.alice, late); !errors.Is(err, errBrokerGone) {
				t.Fatalf("lost reply = %v", err)
			}
			if _, err := f.service.Move(f.ctx, f.alice, dir.ID, "", "", "archive"); err != nil {
				t.Fatal(err)
			}
			if _, err := f.service.CreateDirectory(f.ctx, f.alice, f.space.ID, "", "docs"); err != nil {
				t.Fatal(err)
			}
			if action == "cancel" {
				if err := f.service.AbortUpload(f.ctx, f.alice, late); err != nil {
					t.Fatal(err)
				}
			} else if saved, err := f.service.CommitUpload(f.ctx, f.alice, late); err != nil || saved.Replaced || saved.Entry.Name != "draft (1).txt" {
				t.Errorf("retry = %+v, %v", saved, err)
			}
			if items, err := os.ReadDir(filepath.Join(f.root, "docs")); err != nil || len(items) != 0 {
				t.Errorf("unrelated folder changed: %v, %v", items, err)
			}
			if data, err := os.ReadFile(filepath.Join(f.root, "archive", request.Name)); err != nil || string(data) != "current" {
				t.Errorf("current file in moved folder = %q, %v", data, err)
			}
			if entry, _, err := f.service.Lookup(f.ctx, f.alice, current.Entry.ID); err != nil || entry.ParentID != dir.ID {
				t.Errorf("current entry = %+v, %v", entry, err)
			}
		})
	}
}

func TestReplacementUndoKeepsDirectoryTogether(t *testing.T) {
	for _, name := range []string{"", "child", "distinct"} {
		t.Run("replacement child "+name, func(t *testing.T) {
			checkReplacementDirectory(t, name)
		})
	}
}

func checkReplacementDirectory(t *testing.T, newcomer string) {
	t.Helper()
	w := &replacementWindow{loseReply: true}
	f := newUploadFixtureOn(t, func(volume string) files.FileSystem {
		w.FileSystem = files.NewRootFileSystem(volume, true)
		return w
	})
	original := f.send(t, files.UploadRequest{Name: "draft.txt"}, "old")
	late := f.begin(t, files.UploadRequest{Name: "draft.txt", Size: 4, Conflict: files.ConflictReplace})
	if _, err := f.service.WriteUpload(f.ctx, late, 0, strings.NewReader("late")); err != nil {
		t.Fatal(err)
	}
	var child files.Entry
	w.before = func() {
		if _, err := f.service.Move(f.ctx, f.alice, original.Entry.ID, "", "", "other.txt"); err != nil {
			t.Fatal(err)
		}
		dir, err := f.service.CreateDirectory(f.ctx, f.alice, f.space.ID, "", "draft.txt")
		if err != nil {
			t.Fatal(err)
		}
		child = f.send(t, files.UploadRequest{ParentID: dir.ID, Name: "child"}, "keep").Entry
	}
	if _, err := f.service.CommitUpload(f.ctx, f.alice, late); !errors.Is(err, errBrokerGone) {
		t.Fatalf("lost reply = %v", err)
	}
	if items, err := f.service.ListTrash(f.ctx, f.alice); err != nil || len(items) != 0 {
		t.Errorf("unresolved move exposed as deleted files: %v, %v", items, err)
	}
	// A different writer can claim the path before the next whole scan.
	// A matching child name conflicts if the new subtree is parked twice.
	var newID string
	if newcomer != "" {
		dir := filepath.Join(f.root, "draft.txt")
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		newID = f.send(t, files.UploadRequest{Name: "incoming"}, "new").Entry.ID
		if err := os.Rename(filepath.Join(f.root, "incoming"), filepath.Join(dir, newcomer)); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.service.ReconcileVisibleSpaces(f.ctx, f.alice); err != nil {
		t.Fatal(err)
	}
	if newcomer != "" {
		if _, path, err := f.service.Lookup(f.ctx, f.alice, newID); err != nil || path != "draft.txt/"+newcomer {
			t.Errorf("new child after reconciliation = %q, %v", path, err)
		}
	}
	if saved, err := f.service.CommitUpload(f.ctx, f.alice, late); err != nil || saved.Replaced || saved.Entry.Name != "draft (1).txt" {
		t.Errorf("retry = %+v, %v", saved, err)
	}
	if entry, _, err := f.service.Lookup(f.ctx, f.alice, child.ID); err != nil || entry.ParentID != child.ParentID {
		t.Errorf("child lost its ID or parent: %+v, %v", entry, err)
	}
	if newcomer != "" {
		for name, want := range map[string]string{"draft.txt/" + newcomer: "new", "draft.txt (恢复)/child": "keep"} {
			if data, err := os.ReadFile(filepath.Join(f.root, name)); err != nil || string(data) != want {
				t.Errorf("reading %q = %q, %v, want %q", name, data, err, want)
			}
		}
	}
	if items, err := f.service.ListTrash(f.ctx, f.alice); err != nil || len(items) != 0 {
		t.Errorf("unexpected trash after undo: %v, %v", items, err)
	}
}
