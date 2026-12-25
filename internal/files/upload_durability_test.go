package files_test

import (
	"context"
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

// trashLoser answers the first move to the recycle bin with an error, after
// making it, before it, or not at all until the next move there.
type trashLoser struct {
	files.FileSystem
	mode    string
	delayed func() error
}

var errBrokerGone = errors.New("the file broker went away")

func (l *trashLoser) Rename(ctx context.Context, from, to string) error {
	rename := func() error { return l.FileSystem.Rename(ctx, from, to) }
	if !strings.Contains(to, ".a-nas-trash") {
		return rename()
	}
	mode := l.mode
	l.mode = ""
	switch mode {
	case "moved":
		return errors.Join(rename(), errBrokerGone)
	case "late":
		l.delayed = rename
		return errBrokerGone
	case "not moved":
		return errBrokerGone
	}
	if l.delayed != nil {
		if err := l.delayed(); err == nil {
			return errors.New("the first move took effect after all")
		}
		l.delayed = nil
	}
	return rename()
}

// A File Broker that went away may have moved the original of a replacing
// upload to the recycle bin before its answer was lost. The original is found
// there, whatever reconciliation made of it meanwhile, and is an item like
// any other: under its own name, and restored to its own folder.
func TestAnOriginalWhoseMoveToTheTrashHadNoAnswerIsRecorded(t *testing.T) {
	list := func(f *raceFixture, folder string) { f.ids(folder) }
	whole := func(f *raceFixture, _ string) {
		if err := f.service.ReconcileVisibleSpaces(f.ctx, f.owner); err != nil {
			f.t.Fatal(err)
		}
	}
	bin := func(f *raceFixture, _ string) {
		if _, err := f.service.ListTrash(f.ctx, f.owner); err != nil {
			f.t.Fatal(err)
		}
	}
	for _, test := range []struct {
		name, mode string
		meanwhile  []func(f *raceFixture, folder string)
	}{
		{"nothing happens meanwhile", "moved", nil},
		{"the folder is listed", "moved", []func(*raceFixture, string){list}},
		{"the space is reconciled", "moved", []func(*raceFixture, string){list, whole}},
		{"the recycle bin is listed", "moved", []func(*raceFixture, string){bin}},
		{"never moved", "not moved", nil},
		{"moved only later", "late", nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			loser := &trashLoser{}
			f := newRaceFixtureOn(t, func(fsys files.FileSystem) files.FileSystem {
				loser.FileSystem = fsys
				return loser
			})
			folder := f.mkdir("", "合同")
			original := f.upload(folder.ID, "report.docx", "original")
			upload, err := f.service.BeginUpload(f.ctx, f.owner, files.UploadRequest{
				SpaceID: f.space.ID, ParentID: folder.ID, Name: "report.docx", Size: 3, Conflict: files.ConflictReplace,
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("new")); err != nil {
				t.Fatal(err)
			}
			loser.mode = test.mode
			if _, err := f.service.CommitUpload(f.ctx, f.owner, upload); !errors.Is(err, errBrokerGone) || !upload.Retryable(err) || upload.MayBeSaved() {
				t.Fatalf("CommitUpload() = %v, retryable %t, may be saved %t", err, upload.Retryable(err), upload.MayBeSaved())
			}
			for _, meanwhile := range test.meanwhile {
				meanwhile(f, folder.ID)
			}
			committed, err := f.service.CommitUpload(f.ctx, f.owner, upload)
			if err != nil || !committed.Replaced || committed.Entry.Name != "report.docx" {
				t.Fatalf("CommitUpload() again = %#v, %v; want report.docx replaced", committed, err)
			}
			items, err := f.service.ListTrash(f.ctx, f.owner)
			if err != nil || len(items) != 1 || items[0].Name != "report.docx" || items[0].OriginalPath != "合同" || items[0].OriginalGone {
				t.Fatalf("ListTrash() = %#v, %v; want report.docx from 合同", items, err)
			}
			if items[0].EntryID != original.ID {
				t.Fatalf("the original is %s now, want %s", items[0].EntryID, original.ID)
			}
			restored := f.restore(items[0], files.ConflictRename)
			if got := f.ids(folder.ID); len(got) != 2 || got["report.docx"] != committed.Entry.ID || got[restored.Name] != original.ID {
				t.Fatalf("the folder lists %v after restoring", got)
			}
			if body, err := os.ReadFile(filepath.Join(f.root, "合同", restored.Name)); err != nil || string(body) != "original" {
				t.Fatalf("the original = %q, %v", body, err)
			}
		})
	}
}

// stuckBroker makes the first move to the recycle bin and then answers
// nothing while it is stuck, to that call or a later one.
type stuckBroker struct {
	files.FileSystem
	stuck bool
}

func (b *stuckBroker) wait(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(5 * time.Second):
		return errors.New("the call waits without end")
	}
}

func (b *stuckBroker) Rename(ctx context.Context, from, to string) error {
	if !b.stuck {
		return b.FileSystem.Rename(ctx, from, to)
	}
	return errors.Join(b.FileSystem.Rename(ctx, from, to), b.wait(ctx))
}

func (b *stuckBroker) Remove(ctx context.Context, path string) error {
	if !b.stuck {
		return b.FileSystem.Remove(ctx, path)
	}
	return b.wait(ctx)
}

// A File Broker that stops answering during the move to the recycle bin does
// not hold the upload longer than its caller waits.
func TestAReplacementEndsWhenTheBrokerStopsAnswering(t *testing.T) {
	broker := &stuckBroker{}
	f := newUploadFixtureOn(t, func(volume string) files.FileSystem {
		broker.FileSystem = files.NewRootFileSystem(volume, true)
		return broker
	})
	files.SetTrashUndoWithin(f.service, 50*time.Millisecond)
	f.send(t, files.UploadRequest{Name: "report.docx"}, "original")
	upload := f.begin(t, files.UploadRequest{Name: "report.docx", Size: 3, Conflict: files.ConflictReplace})
	if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("new")); err != nil {
		t.Fatal(err)
	}
	broker.stuck = true
	ctx, cancel := context.WithTimeout(f.ctx, 50*time.Millisecond)
	defer cancel()
	began := time.Now()
	if _, err := f.service.CommitUpload(ctx, f.alice, upload); !errors.Is(err, context.DeadlineExceeded) || !upload.Retryable(err) {
		t.Fatalf("CommitUpload() = %v, retryable %t", err, upload.Retryable(err))
	}
	if took := time.Since(began); took > 3*time.Second {
		t.Fatalf("CommitUpload() took %v", took)
	}
	broker.stuck = false
	committed, err := f.service.CommitUpload(f.ctx, f.alice, upload)
	if err != nil || !committed.Replaced || committed.Entry.Name != "report.docx" {
		t.Fatalf("CommitUpload() again = %#v, %v", committed, err)
	}
}

// An upload given up before the original was found leaves it in the recycle
// bin under its own name.
func TestAnAbortedReplacementRecordsItsOriginal(t *testing.T) {
	for _, mode := range []string{"moved", "not moved"} {
		t.Run(mode, func(t *testing.T) {
			loser := &trashLoser{}
			f := newUploadFixtureOn(t, func(volume string) files.FileSystem {
				loser.FileSystem = files.NewRootFileSystem(volume, true)
				return loser
			})
			f.send(t, files.UploadRequest{Name: "report.docx"}, "original")
			upload := f.begin(t, files.UploadRequest{Name: "report.docx", Size: 3, Conflict: files.ConflictReplace})
			if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("new")); err != nil {
				t.Fatal(err)
			}
			loser.mode = mode
			if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); !errors.Is(err, errBrokerGone) || !upload.Replaced() {
				t.Fatalf("CommitUpload() = %v, replaced %t", err, upload.Replaced())
			}
			if err := f.service.AbortUpload(f.ctx, f.alice, upload); err != nil {
				t.Fatal(err)
			}
			items, err := f.service.ListTrash(f.ctx, f.alice)
			if err != nil {
				t.Fatal(err)
			}
			moved := mode == "moved"
			if upload.Replaced() != moved || (len(items) == 1 && items[0].Name == "report.docx") != moved || (len(f.names(t, "")) == 0) != moved {
				t.Fatalf("replaced %t, recycle bin %v, folder %v", upload.Replaced(), items, f.names(t, ""))
			}
		})
	}
}
