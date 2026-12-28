package files_test

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// A snapshot's catalog listing, the size reported at open and the bytes
// actually sent by the Host Agent can disagree independently.
type restoreStreamBackend struct {
	*memorySnapshots
	open func(string) (io.ReadCloser, files.SnapshotObject, error)
}

func (b *restoreStreamBackend) Open(_ context.Context, _, key string) (io.ReadCloser, files.SnapshotObject, error) {
	return b.open(key)
}

func TestSnapshotRestoreChecksFileSizeBeforePublishing(t *testing.T) {
	for _, mode := range []string{"copy", "replace", "whole", "download"} {
		for _, tc := range []struct {
			name, filename string
			size           int64
			body           io.Reader
		}{
			{"early EOF", "a.txt", 5, strings.NewReader("ab")},
			{"early EOF with data", "a.txt", 5, iotest.DataErrReader(strings.NewReader("ab"))},
			{"extra data", "a.txt", 5, strings.NewReader("abcdef")},
			{"read error after data", "a.txt", 5, io.MultiReader(strings.NewReader("abcde"), iotest.ErrReader(io.ErrClosedPipe))},
			{"wrong size at open", "a.txt", 2, strings.NewReader("ab")},
			{"wrong name at open", "b.txt", 5, strings.NewReader("abcde")},
		} {
			t.Run(mode+"/"+tc.name, func(t *testing.T) {
				ctx := t.Context()
				f := newSnapshotFixture(t)
				file := files.SnapshotObject{Key: "a.txt", Name: "a.txt", Kind: files.EntryKindFile, SizeBytes: 5}
				f.backend = &restoreStreamBackend{
					memorySnapshots: newMemorySnapshots(func(_ context.Context, visit func(files.SnapshotObject) error) error {
						return visit(file)
					}),
					open: func(string) (io.ReadCloser, files.SnapshotObject, error) {
						object := file
						object.Name, object.SizeBytes = tc.filename, tc.size
						return io.NopCloser(tc.body), object, nil
					},
				}
				f.open()
				snapshot, err := f.files.CreateSnapshot(ctx, f.admin, f.shared.ID, "source")
				if err != nil {
					t.Fatal(err)
				}
				entries, err := f.files.ListSnapshotEntries(ctx, f.admin, snapshot.ID, "")
				if err != nil || len(entries) != 1 {
					t.Fatalf("snapshot listing = %v, %v", entries, err)
				}
				if mode == "download" {
					content, err := f.files.OpenSnapshotContent(ctx, f.admin, snapshot.ID, entries[0].ID)
					if err == nil {
						_, err = io.ReadAll(content.Reader)
						_ = content.Reader.Close()
					}
					if err == nil {
						t.Error("download accepted an inconsistent snapshot file")
					}
					return
				}
				root := filepath.Join(f.volumeRoot, "spaces", "shared")
				action := "snapshot.file_restored"
				if mode == "whole" {
					action = "snapshot.restored"
					_, err = f.files.RestoreSnapshot(ctx, f.admin, snapshot.ID, "", "copy")
					root = filepath.Join(root, "copy")
				} else {
					if mode == "replace" {
						action = "snapshot.file_replaced"
						f.upload(f.admin, f.shared, "", file.Name, "current")
					}
					_, err = f.files.RestoreSnapshotEntry(ctx, f.admin, snapshot.ID, entries[0].ID, "", file.Name, mode == "replace")
				}
				if err == nil {
					t.Error("restore reported success for an inconsistent snapshot file")
				}
				if receipts := f.auditDetails(action); len(receipts) != 0 {
					t.Errorf("successful restore events = %v", receipts)
				}
				got, readErr := os.ReadFile(filepath.Join(root, file.Name))
				if mode == "replace" {
					if readErr != nil || string(got) != "current" {
						t.Errorf("current file after failed restore = %q, %v", got, readErr)
					}
					if trash, err := f.files.ListTrash(ctx, f.admin); err != nil || len(trash) != 0 {
						t.Errorf("trash after failed restore = %v, %v", trash, err)
					}
				} else if !errors.Is(readErr, os.ErrNotExist) {
					t.Errorf("partial restore published %q, %v", got, readErr)
				}
				if tmp, err := filepath.Glob(filepath.Join(root, ".a-nas-upload-*")); err != nil || len(tmp) != 0 {
					t.Errorf("temporary files = %v, %v", tmp, err)
				}
			})
		}
	}
}

func TestSnapshotRestoreDetectsDeletionBetweenFolders(t *testing.T) {
	ctx := t.Context()
	f := newSnapshotFixture(t)
	var snapshot files.Snapshot
	f.backend = &restoreStreamBackend{
		memorySnapshots: newMemorySnapshots(func(_ context.Context, visit func(files.SnapshotObject) error) error {
			for _, folder := range []string{"a", "b"} {
				if err := visit(files.SnapshotObject{Key: folder, Name: folder, Kind: files.EntryKindDirectory}); err != nil {
					return err
				}
				if err := visit(files.SnapshotObject{ParentKey: folder, Key: folder + "/file", Name: "file", Kind: files.EntryKindFile, SizeBytes: 5}); err != nil {
					return err
				}
			}
			return nil
		}),
		open: func(key string) (io.ReadCloser, files.SnapshotObject, error) {
			// The first file is already open when another request deletes
			// the snapshot. The second folder has not yet been enumerated.
			if err := f.files.DeleteSnapshot(ctx, f.admin, snapshot.ID); err != nil {
				t.Fatal(err)
			}
			return io.NopCloser(strings.NewReader("first")), files.SnapshotObject{Key: key, Name: "file", Kind: files.EntryKindFile, SizeBytes: 5}, nil
		},
	}
	f.open()
	var err error
	snapshot, err = f.files.CreateSnapshot(ctx, f.admin, f.shared.ID, "source")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.files.RestoreSnapshot(ctx, f.admin, snapshot.ID, "", "copy"); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("restoring a deleted snapshot returned %v, want ErrNotFound", err)
	}
	if got, err := os.ReadFile(filepath.Join(f.volumeRoot, "spaces", "shared", "copy", "a", "file")); err != nil || string(got) != "first" {
		t.Errorf("first restored file = %q, %v", got, err)
	}
	if receipts := f.auditDetails("snapshot.restored"); len(receipts) != 0 {
		t.Errorf("successful restore events = %v", receipts)
	}
}

func TestSnapshotRestoreKeepsEmptyFilesAndFolders(t *testing.T) {
	ctx := t.Context()
	f := newSnapshotFixture(t)
	f.open()
	if _, err := f.files.CreateDirectory(ctx, f.admin, f.shared.ID, "", "empty"); err != nil {
		t.Fatal(err)
	}
	f.upload(f.admin, f.shared, "", "zero.txt", "")
	snapshot, err := f.files.CreateSnapshot(ctx, f.admin, f.shared.ID, "source")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.files.RestoreSnapshot(ctx, f.admin, snapshot.ID, "", "copy"); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(f.volumeRoot, "spaces", "shared", "copy")
	if items, err := os.ReadDir(filepath.Join(root, "empty")); err != nil || len(items) != 0 {
		t.Errorf("restored empty directory = %v, %v", items, err)
	}
	if data, err := os.ReadFile(filepath.Join(root, "zero.txt")); err != nil || len(data) != 0 {
		t.Errorf("restored empty file = %q, %v", data, err)
	}
}
