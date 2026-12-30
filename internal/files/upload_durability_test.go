package files_test

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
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
	f := newFilesFixture(t)
	var synced []string
	files.SetSyncFile(f.service, func(file *os.File) error {
		open, err := file.Stat()
		f.must(err)
		for path := range f.onDisk(f.root) {
			if info, err := os.Stat(filepath.Join(f.root, path)); err == nil && os.SameFile(info, open) {
				synced = append(synced, strings.TrimRight(path, "0123456789abcdef"))
			}
		}
		return file.Sync()
	})
	taken := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
	saved := f.send(files.UploadRequest{Name: "holiday.mov", ModTime: taken}, "every byte")
	f.equal("the names it was synced under", synced, []string{".a-nas-upload-", "holiday.mov"})
	info, err := os.Stat(filepath.Join(f.root, "holiday.mov"))
	f.must(err)
	if !info.ModTime().Equal(taken) || !saved.Entry.ModifiedAt.Equal(taken) {
		t.Errorf("saved with the time %s, and %s in the catalog; want %s", info.ModTime(), saved.Entry.ModifiedAt, taken)
	}
}

// The kernel may drop the bytes it could not write and report the next sync
// as done, so an upload whose bytes were not synced is never saved. When only
// its name did not reach the disk or the catalog, the file is there: it is
// not called saved, nor sent again, nor discarded.
func TestAFailedSyncIsNeverReportedAsSaved(t *testing.T) {
	for _, test := range []struct {
		name  string
		fails int // which sync does, or 0 for the catalog
		cause error
		want  error
		kept  bool
	}{
		{"its bytes", 1, syscall.EIO, files.ErrVolumeUnavailable, false},
		{"its bytes, on a full disk", 1, syscall.ENOSPC, files.ErrInsufficientSpace, false},
		{"its name", 2, syscall.EIO, files.ErrUploadUnsettled, true},
		{"its row", 0, nil, files.ErrUploadUnlisted, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			upload := f.begin(files.UploadRequest{Name: "holiday.mov"}, "hello")
			if test.fails == 0 {
				f.must(errOf(f.db.Exec("CREATE TRIGGER refuse BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'refused'); END")))
			}
			syncs := 0
			files.SetSyncFile(f.service, func(*os.File) error {
				if syncs++; syncs == test.fails {
					return test.cause
				}
				return nil
			})
			saved, err := f.service.CommitUpload(f.ctx, f.alice, upload)
			if !errors.Is(err, test.want) || upload.Retryable(err) || upload.MayBeSaved() != test.kept {
				t.Errorf("CommitUpload() = %v, retryable %t, may be saved %t", err, upload.Retryable(err), upload.MayBeSaved())
			}
			if test.kept && saved.Entry.Name != "holiday.mov" {
				t.Errorf("CommitUpload() = %+v, want the name of the file", saved)
			}
			if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); !errors.Is(err, files.ErrUploadIncomplete) {
				t.Errorf("CommitUpload() again: error = %v, want ErrUploadIncomplete", err)
			}
			f.must(f.service.AbortUpload(f.ctx, f.alice, upload))
			want := map[string]string{}
			if test.kept {
				want["holiday.mov"] = "hello"
			}
			f.equal("the space", f.onDisk(f.root), want)
		})
	}
}

// Whether a failed commit can be tried again, and whether the file may be
// there although it failed, depends on what the rename answered.
func TestAFailedCommitSaysWhatCanBeDone(t *testing.T) {
	f := newFilesFixture(t)
	want := map[string]string{}
	for index, test := range []struct {
		answer                error
		retryable, mayBeSaved bool
	}{
		{files.ErrForbidden, false, false},
		{fs.ErrPermission, false, false},
		{files.ErrVolumeUnavailable, true, false},
		{files.ErrInsufficientSpace, true, false},
		{errBrokerGone, true, true},
	} {
		name := fmt.Sprintf("%d.txt", index)
		upload := f.begin(files.UploadRequest{Name: name}, "every byte")
		f.fs.onRename(name, func(string, func() error) error { return test.answer })
		_, err := f.service.CommitUpload(f.ctx, f.alice, upload)
		if !errors.Is(err, test.answer) || upload.Retryable(err) != test.retryable || upload.MayBeSaved() != test.mayBeSaved {
			t.Errorf("CommitUpload() = %v, retryable %t, may be saved %t; want %+v", err, upload.Retryable(err), upload.MayBeSaved(), test)
		}
		if test.retryable {
			f.commit(upload)
			want[name] = "every byte"
		} else {
			f.must(f.service.AbortUpload(f.ctx, f.alice, upload))
		}
		f.holds(want)
	}
}

// A File Broker that went away may have renamed the upload before its answer
// was lost, or may do so later. The next commit finds the file and does not
// save it twice, but does not take another one for it. Its ID is the one a
// listing gave it meanwhile, and never that of a gone file whose inode number
// it has. An upload that is given up leaves the saved file as it is.
func TestAnUploadRenamedWithoutAnAnswerIsFound(t *testing.T) {
	for _, test := range []struct {
		name                                string
		moved, late, listed, taken, abandon bool
	}{
		{name: "at once", moved: true},
		{name: "at once, and it is listed", moved: true, listed: true},
		{name: "late", late: true},
		{name: "not, and another file takes the name", taken: true},
		{name: "at once, and the upload is given up", moved: true, abandon: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			gone := f.upload("", "旧.txt", "old").ID
			f.must(os.Remove(filepath.Join(f.root, "旧.txt")))
			f.ids("")
			upload := f.begin(files.UploadRequest{Name: "新.txt"}, "new")
			for path := range f.onDisk(f.root) { // the temporary
				f.must(errOf(f.db.Exec("UPDATE entries SET inode = ? WHERE id = ?", inodeOf(t, filepath.Join(f.root, path)), gone)))
			}
			lost := func() {
				t.Helper()
				if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); err == nil || !upload.Retryable(err) || !upload.MayBeSaved() {
					t.Fatalf("CommitUpload() = %v, retryable %t, may be saved %t", err, upload.Retryable(err), upload.MayBeSaved())
				}
			}
			f.fs.onRename("新.txt", func(_ string, move func() error) error {
				if test.moved {
					f.must(move())
				}
				if test.late { // just before the next one
					f.fs.onRename("新.txt", func(_ string, again func() error) error {
						f.must(move())
						return again()
					})
				}
				return errBrokerGone
			})
			lost()
			if test.late {
				lost()
			}
			name, want := "新.txt", map[string]string{"新.txt": "new"}
			if test.taken {
				f.smb("新.txt", "another")
				name, want = "新 (1).txt", map[string]string{"新.txt": "another", "新 (1).txt": "new"}
			}
			listed := map[string]string{}
			if test.listed {
				listed = f.ids("")
			}
			if test.abandon {
				f.must(f.service.AbortUpload(f.ctx, f.alice, upload))
			} else {
				saved := f.commit(upload).Entry
				if saved.Name != name || saved.ID == gone || test.listed && saved.ID != listed[name] {
					t.Errorf("CommitUpload() = %+v; the gone file had the ID %s, and it was listed as %v", saved, gone, listed)
				}
			}
			f.ids("")
			f.holds(want)
		})
	}
}

// The original of a replacing upload may be in the recycle bin although the
// answer to its move was lost. It is found there, whatever reconciliation
// made of it meanwhile, and is an item like any other: under its own name and
// ID, from its own folder. An upload that is given up records it too.
func TestAnOriginalWhoseMoveToTheTrashHadNoAnswerIsRecorded(t *testing.T) {
	for _, test := range []struct {
		name                       string
		moved, late, listed, abort bool
	}{
		{name: "moved", moved: true},
		{name: "moved, and everything is listed", moved: true, listed: true},
		{name: "not moved"},
		{name: "moved only later", late: true},
		{name: "moved, and the upload is given up", moved: true, abort: true},
		{name: "not moved, and the upload is given up", abort: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			folder := f.mkdir("", "合同").ID
			original := f.upload(folder, "report.docx", "original")
			upload := f.begin(files.UploadRequest{ParentID: folder, Name: "report.docx", Conflict: files.ConflictReplace}, "new")
			f.fs.onRename(".a-nas-trash", func(_ string, move func() error) error {
				if test.moved {
					f.must(move())
				}
				if test.late {
					f.fs.onRename(".a-nas-trash", func(_ string, again func() error) error {
						if move() == nil {
							t.Error("the first move took effect after the second began")
						}
						return again()
					})
				}
				return errBrokerGone
			})
			if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); !errors.Is(err, errBrokerGone) || !upload.Retryable(err) || upload.MayBeSaved() || !upload.Replaced() {
				t.Fatalf("CommitUpload() = %v, retryable %t, may be saved %t, replaced %t", err, upload.Retryable(err), upload.MayBeSaved(), upload.Replaced())
			}
			if test.listed {
				f.ids(folder)
				f.clock.Advance(5 * time.Minute)
				f.must(f.service.ReconcileVisibleSpaces(f.ctx, f.alice))
				f.trash()
			}
			want := map[string]string{"合同": "/"}
			if test.abort {
				f.must(f.service.AbortUpload(f.ctx, f.alice, upload))
				f.equal("it replaced a file", upload.Replaced(), test.moved)
				if !test.moved {
					want["合同/report.docx"] = "original"
				}
			} else {
				want["合同/report.docx"] = "new"
				if saved := f.commit(upload); !saved.Replaced || saved.Entry.Name != "report.docx" {
					t.Errorf("CommitUpload() = %+v, want report.docx replaced", saved)
				}
			}
			f.holds(want)
			items := f.trash()
			if test.abort && !test.moved {
				f.equal("the recycle bin", items, []files.TrashItem(nil))
				return
			}
			if len(items) != 1 || items[0].Name != "report.docx" || items[0].OriginalPath != "合同" || items[0].OriginalGone {
				t.Fatalf("the recycle bin = %+v, want report.docx from 合同", items)
			}
			restored := f.restore(items[0], files.ConflictRename)
			f.equal("the ID of the original", restored.ID, original.ID)
			f.equal("the original", f.content(restored.ID), "original")
		})
	}
}
