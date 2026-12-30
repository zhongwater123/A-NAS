package files_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestNASVideoRequiresSelectionAndUnchangedFile(t *testing.T) {
	f := newFilesFixture(t)
	entry := f.upload("", "scene.mp4", "first")
	refuse := func(video files.Entry) {
		t.Helper()
		if file, err := f.service.OpenSelectedVideo(f.ctx, f.alice, video); err == nil {
			_ = file.Close()
			t.Fatal("opened unselected or changed video")
		}
	}
	refuse(entry)
	if err := f.service.SelectVideo(f.ctx, f.alice, entry); err != nil {
		t.Fatal(err)
	}
	file, err := f.service.OpenSelectedVideo(f.ctx, f.alice, entry)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	if _, err := file.Write([]byte("write")); err == nil {
		t.Fatal("source is writable")
	}
	path := filepath.Join(f.root, entry.Name)
	want, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := file.Stat()
	if err != nil || !os.SameFile(got, want) {
		t.Fatal("expected original inode")
	}
	wrong := entry
	wrong.Name = "other.mp4"
	refuse(wrong)
	wrong = entry
	wrong.ModifiedAt = entry.ModifiedAt.Add(time.Millisecond)
	refuse(wrong)
	wrong = entry
	wrong.SizeBytes++
	refuse(wrong)
	// Replacing the inode without a folder reconciliation cannot inherit
	// an old entry's permission, even at the exact same size and mtime.
	other := filepath.Join(f.root, "other.mp4")
	if err := os.WriteFile(other, []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(other, want.ModTime(), want.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(other, path); err != nil {
		t.Fatal(err)
	}
	refuse(entry)
	if err := f.service.SelectVideo(f.ctx, f.alice, entry); err == nil {
		t.Fatal("selected a replacement under its old ID")
	}
}
