package files_test

import (
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Bringing files back out of a snapshot: whole or not at all, and never over
// what the space holds.

// snapshotTree reads a folder or a file of the shared space from the volume,
// bookkeeping included: every path with what a file holds and when it was
// modified.
func (f *snapshotFixture) snapshotTree(elements ...string) map[string]string {
	f.t.Helper()
	tree := map[string]string{}
	root := f.sharedPath(elements...)
	if err := filepath.WalkDir(root, func(path string, item fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(root, path)
		if err != nil || item.IsDir() {
			tree[relative+"/"] = ""
			return err
		}
		info, err := item.Info()
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		tree[relative] = string(data) + info.ModTime().UTC().Format(" 2006-01-02T15:04:05.000000000Z")
		return err
	}); err != nil {
		f.t.Fatal(err)
	}
	return tree
}

func TestSnapshotRestoreBringsBackAllItHolds(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	ctx := t.Context()
	folder := f.createFolder(f.shared, "", "报告")
	f.upload(f.admin, f.shared, folder.ID, "2026.txt", "first draft")
	f.upload(f.admin, f.shared, folder.ID, "空.txt", "")
	f.upload(f.admin, f.shared, f.createFolder(f.shared, folder.ID, "附件").ID, "图.png", "png")
	f.createFolder(f.shared, folder.ID, "空")
	all, reports, draft := f.snapshotTree(), f.snapshotTree("报告"), f.snapshotTree("报告", "2026.txt")
	snapshot := f.takeSnapshot(f.shared, "A")
	saved := f.snapshotEntries(f.shared, snapshot, "")["报告"]
	savedDraft := f.snapshotEntries(f.shared, snapshot, saved.ID)["2026.txt"]
	if _, err := f.files.DeleteByID(ctx, f.admin, folder.ID); err != nil {
		t.Fatal(err)
	}
	elsewhere := f.createFolder(f.shared, "", "别处")
	for _, tc := range []struct {
		name    string
		restore func() (files.Entry, error)
		path    []string
		want    map[string]string
	}{
		{"the whole snapshot", func() (files.Entry, error) {
			return f.files.RestoreSnapshot(ctx, f.admin, snapshot.ID, "", "全部")
		}, []string{"全部"}, all},
		{"a folder under its own name", func() (files.Entry, error) {
			return f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, saved.ID, "", "", false)
		}, []string{"报告"}, reports},
		{"a file, elsewhere and under another name", func() (files.Entry, error) {
			return f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, savedDraft.ID, elsewhere.ID, "旧.txt", false)
		}, []string{"别处", "旧.txt"}, draft},
	} {
		if restored, err := tc.restore(); err != nil || restored.Name != tc.path[len(tc.path)-1] {
			t.Fatalf("%s: restored %+v, %v", tc.name, restored, err)
		}
		if got := f.snapshotTree(tc.path...); !maps.Equal(got, tc.want) {
			t.Fatalf("%s: got %q, want %q", tc.name, got, tc.want)
		}
		before := f.snapshotTree()
		if _, err := tc.restore(); !errors.Is(err, files.ErrConflict) {
			t.Fatalf("%s: restoring to a taken name = %v, want ErrConflict", tc.name, err)
		}
		if after := f.snapshotTree(); !maps.Equal(after, before) {
			t.Fatalf("%s: the refusal changed %q to %q", tc.name, before, after)
		}
	}
	if events, want := f.events(f.shared)[1:], []string{
		"owner restored " + snapshot.ID, "owner folder_restored " + snapshot.ID, "owner file_restored " + snapshot.ID,
	}; !slices.Equal(events, want) {
		t.Fatalf("activity = %q, want %q", events, want)
	}
}

// Going back to an older version puts the file there now in the recycle bin.
// The restore succeeded once the older one is in its folder, even when its
// name did not reach the disk for certain or the catalog could not take it.
func TestSnapshotRestoreOverAFileRecyclesIt(t *testing.T) {
	const unsynced, unlisted = "its name is not synced", "it is not cataloged"
	for _, trouble := range []string{"nothing goes wrong", unsynced, unlisted} {
		t.Run(trouble, func(t *testing.T) {
			f := newSnapshotFixture(t)
			f.open()
			ctx := t.Context()
			plan := f.upload(f.admin, f.shared, "", "plan.txt", "first draft")
			folder := f.createFolder(f.shared, "", "folder")
			want := f.snapshotTree("plan.txt")
			snapshot := f.takeSnapshot(f.shared, "A")
			saved := f.snapshotEntries(f.shared, snapshot, "")
			if err := os.WriteFile(f.sharedPath("plan.txt"), []byte("second draft"), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, saved["folder"].ID, "", folder.Name, true); !errors.Is(err, files.ErrUnsupportedType) {
				t.Fatalf("replacing a folder: error = %v, want ErrUnsupportedType", err)
			}
			syncs := 0
			files.SetSyncFile(f.files, func(*os.File) error {
				if syncs++; syncs < 2 {
					return nil
				}
				switch trouble {
				case unsynced:
					return syscall.EIO
				case unlisted: // The file has its name; the catalog refuses it from here on.
					_, err := f.snapshotCatalog().Exec(`CREATE TRIGGER refuse BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'refused'); END`)
					return err
				}
				return nil
			})
			restored, err := f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, saved["plan.txt"].ID, "", "plan.txt", true)
			if err != nil || restored.Name != "plan.txt" || restored.ID == plan.ID || (restored.ID == "") != (trouble == unlisted) {
				t.Fatalf("RestoreSnapshotEntry(replace) = %+v, %v", restored, err)
			}
			if got := f.snapshotTree("plan.txt"); !maps.Equal(got, want) {
				t.Fatalf("plan.txt = %q, want %q", got, want)
			}
			items, err := f.files.ListTrash(ctx, f.admin)
			if err != nil || len(items) != 1 || items[0].EntryID != plan.ID {
				t.Fatalf("ListTrash() = %+v, %v; want the replaced plan", items, err)
			}
			if held := slices.Sorted(maps.Values(f.snapshotTree(".a-nas-trash"))); !strings.HasPrefix(held[len(held)-1], "second draft ") {
				t.Errorf("recycle bin holds %q, want the second draft", held)
			}
			events := f.events(f.shared)
			if want := []string{"owner created A", "owner file_replaced " + snapshot.ID}; !slices.Equal(events, want) {
				t.Errorf("activity = %q, want %q", events, want)
			}
		})
	}
}

// A snapshot's catalog listing, the size reported at open and the bytes
// actually sent by the Host Agent can disagree independently. See
// docs/investigations/2026-12-28-file-operation-integrity.md.
func TestSnapshotRestoreChecksAFileBeforePublishingIt(t *testing.T) {
	ctx := t.Context()
	f, backend := newMemorySnapshotFixture(t)
	snapshot := f.takeSnapshot(f.shared, "全部")
	entry := f.snapshotEntries(f.shared, snapshot, "")["a.txt"]
	f.upload(f.admin, f.shared, "", "a.txt", "current")
	listed := backend.objects[0]
	smaller, renamed, folder := listed, listed, listed
	smaller.SizeBytes, renamed.Name, folder.Kind = 2, "b.txt", files.EntryKindDirectory
	before := f.snapshotTree()
	for _, tc := range []struct {
		name   string
		object files.SnapshotObject
		body   func() io.Reader
	}{
		{"ends early", listed, func() io.Reader { return strings.NewReader("ab") }},
		{"ends early with its last bytes", listed, func() io.Reader { return iotest.DataErrReader(strings.NewReader("ab")) }},
		{"holds more", listed, func() io.Reader { return strings.NewReader("abcdef") }},
		{"fails after its last byte", listed, func() io.Reader {
			return io.MultiReader(strings.NewReader("abcde"), iotest.ErrReader(io.ErrClosedPipe))
		}},
		{"is smaller than listed", smaller, func() io.Reader { return strings.NewReader("ab") }},
		{"has another name", renamed, func() io.Reader { return strings.NewReader("abcde") }},
		{"is a folder", folder, func() io.Reader { return strings.NewReader("abcde") }},
	} {
		backend.opening = func(files.SnapshotObject) (io.Reader, files.SnapshotObject) { return tc.body(), tc.object }
		for mode, restore := range map[string]func() error{
			"copy": func() error {
				_, err := f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, entry.ID, "", "copy.txt", false)
				return err
			},
			"replace": func() error {
				_, err := f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, entry.ID, "", "a.txt", true)
				return err
			},
			"whole": func() error {
				_, err := f.files.RestoreSnapshot(ctx, f.admin, snapshot.ID, "", tc.name)
				if left := os.Remove(f.sharedPath(tc.name)); left != nil {
					t.Errorf("the folder for the copies is not left empty: %v", left)
				}
				return err
			},
			"download": func() error {
				content, err := f.files.OpenSnapshotContent(ctx, f.admin, snapshot.ID, entry.ID)
				if err != nil {
					return err
				}
				_, err = io.Copy(io.Discard, content.Reader)
				return errors.Join(err, content.Reader.Close())
			},
		} {
			t.Run(mode+"/"+tc.name, func(t *testing.T) {
				if err := restore(); err == nil {
					t.Error("reported success")
				}
				if after := f.snapshotTree(); !maps.Equal(after, before) {
					t.Errorf("space = %q, want %q", after, before)
					before = after
				}
			})
		}
	}
	if events := f.events(f.shared); !slices.Equal(events, []string{"owner created 全部"}) {
		t.Errorf("activity = %q, want no restore", events)
	}
}

// Deleting a snapshot makes its folders look empty. A restore that is under
// way keeps what it has and fails.
func TestSnapshotRestoreDetectsDeletionBetweenFolders(t *testing.T) {
	f, backend := newMemorySnapshotFixture(t)
	modified := time.Date(2026, 10, 1, 8, 0, 0, 0, time.UTC)
	backend.objects = []files.SnapshotObject{
		{Key: "a", Name: "a", Kind: files.EntryKindDirectory},
		{Key: "a/file", ParentKey: "a", Name: "file", Kind: files.EntryKindFile, SizeBytes: 5, ModifiedAt: modified},
		{Key: "b", Name: "b", Kind: files.EntryKindDirectory},
		{Key: "b/file", ParentKey: "b", Name: "file", Kind: files.EntryKindFile, SizeBytes: 5, ModifiedAt: modified},
	}
	snapshot := f.takeSnapshot(f.shared, "A")
	backend.opening = func(object files.SnapshotObject) (io.Reader, files.SnapshotObject) {
		// The first file is open, the second folder is not listed yet.
		if err := f.files.DeleteSnapshot(t.Context(), f.admin, snapshot.ID); err != nil {
			t.Error(err)
		}
		return strings.NewReader("first"), object
	}
	if _, err := f.files.RestoreSnapshot(t.Context(), f.admin, snapshot.ID, "", "copy"); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("RestoreSnapshot() of a deleted snapshot error = %v, want ErrNotFound", err)
	}
	want := map[string]string{"./": "", "a/": "", "a/file": "first 2026-10-01T08:00:00.000000000Z", "b/": ""}
	if got := f.snapshotTree("copy"); !maps.Equal(got, want) {
		t.Errorf("restored = %q, want %q", got, want)
	}
	if events := f.events(f.shared); !slices.Equal(events, []string{"owner created A", "owner deleted A"}) {
		t.Errorf("activity = %q, want no restore", events)
	}
}
