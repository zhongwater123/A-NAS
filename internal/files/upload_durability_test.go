package files_test

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// A finished upload is synced under its temporary name, so that its real name
// never shows missing data, and once more after the rename, so that a power
// cut does not take the name back.
func TestAFinishedUploadIsSyncedBeforeAndAfterItsRename(t *testing.T) {
	f := newUploadFixture(t)
	var synced []string
	files.SetSyncFile(f.service, func(file *os.File) error {
		names, err := os.ReadDir(f.root)
		if err != nil {
			t.Error(err)
		}
		for _, name := range names {
			if info, err := name.Info(); err == nil {
				if open, err := file.Stat(); err == nil && os.SameFile(info, open) {
					synced = append(synced, strings.TrimRight(name.Name(), "0123456789abcdef"))
				}
			}
		}
		return file.Sync()
	})
	taken := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
	f.send(t, files.UploadRequest{Name: "holiday.mov", ModTime: taken}, "every byte")
	if want := []string{".a-nas-upload-", "holiday.mov"}; !slices.Equal(synced, want) {
		t.Fatalf("synced as %q, want %q", synced, want)
	}
	if info, err := os.Stat(filepath.Join(f.root, "holiday.mov")); err != nil || !info.ModTime().Equal(taken) {
		t.Fatalf("saved file = %v, %v; want it modified at %s", info, err, taken)
	}
}

// The kernel may drop the bytes it could not write and report the next sync
// as done, so an upload whose sync failed is never saved.
func TestAnUploadThatDidNotReachTheDiskIsNotSavedLater(t *testing.T) {
	f := newUploadFixture(t)
	failing := true
	files.SetSyncFile(f.service, func(*os.File) error {
		if failing {
			return syscall.EIO
		}
		return nil
	})
	upload := f.begin(t, files.UploadRequest{Name: "holiday.mov", Size: 5})
	if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	_, err := f.service.CommitUpload(f.ctx, f.alice, upload)
	if !errors.Is(err, files.ErrVolumeUnavailable) || upload.Retryable(err) {
		t.Fatalf("CommitUpload() = %v, retryable %t", err, upload.Retryable(err))
	}
	failing = false
	if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); err == nil {
		t.Fatal("an upload that lost bytes was saved")
	}
	if err := f.service.AbortUpload(f.ctx, f.alice, upload); err != nil {
		t.Fatal(err)
	}
	if names := f.names(t, ""); len(names) != 0 {
		t.Fatalf("folder = %v, want it empty", names)
	}
}

// When only the name does not reach the disk, the file is there but may not
// stay: the caller must not call it saved, nor discard it.
func TestAnUploadWhoseNameDidNotReachTheDiskIsUnsettled(t *testing.T) {
	f := newUploadFixture(t)
	syncs := 0
	files.SetSyncFile(f.service, func(*os.File) error {
		if syncs++; syncs == 2 {
			return syscall.EIO
		}
		return nil
	})
	upload := f.begin(t, files.UploadRequest{Name: "holiday.mov", Size: 5})
	if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	_, err := f.service.CommitUpload(f.ctx, f.alice, upload)
	if !errors.Is(err, files.ErrUploadUnsettled) || upload.Retryable(err) {
		t.Fatalf("CommitUpload() = %v, retryable %t", err, upload.Retryable(err))
	}
	if err := f.service.AbortUpload(f.ctx, f.alice, upload); err != nil {
		t.Fatal(err)
	}
	if body, err := os.ReadFile(filepath.Join(f.root, "holiday.mov")); err != nil || string(body) != "hello" {
		t.Fatalf("file = %q, %v", body, err)
	}
}
