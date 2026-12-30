package files_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// recycled lists the entries in Alice's recycle bin.
func (f *filesFixture) recycled() []string {
	f.t.Helper()
	var ids []string
	for _, item := range f.trash() {
		ids = append(ids, item.EntryID)
	}
	return ids
}

// Between the last look at the file to replace and its move to the recycle
// bin, another writer can put something else at its name. That must come
// back, under its own ID, and the upload go beside it, whether the answer to
// the move arrived or was lost and the next attempt has to find out.
func TestReplacementCommitDoesNotRecycleNewArrival(t *testing.T) {
	another := func(f *filesFixture, docs string) (string, []string) {
		original := f.catalog()["docs/draft.txt"]
		saved := f.send(files.UploadRequest{ParentID: docs, Name: "draft.txt", Conflict: files.ConflictReplace}, "current")
		return saved.Entry.ID, []string{original}
	}
	edited := func(f *filesFixture, _ string) (string, []string) {
		f.smb("docs/draft.txt", "current")
		return f.catalog()["docs/draft.txt"], nil
	}
	folder := func(f *filesFixture, docs string) (string, []string) {
		f.must(f.tryMove(f.catalog()["docs/draft.txt"], "", docs, "other.txt"))
		return f.upload(f.mkdir(docs, "draft.txt").ID, "child", "keep").ID, nil
	}
	moveDocs := func(f *filesFixture, docs string) {
		f.must(f.tryMove(docs, "", "", "archive"))
		f.mkdir("", "docs")
	}
	reconcile := func(f *filesFixture, _ string) {
		f.clock.Advance(5 * time.Minute)
		f.must(f.service.ReconcileVisibleSpaces(f.ctx, f.alice))
	}
	kept := map[string]string{"docs": "/", "docs/draft.txt": "current", "docs/draft (1).txt": "late"}
	moved := map[string]string{"docs": "/", "archive": "/", "archive/draft.txt": "current", "archive/draft (1).txt": "late"}
	for _, test := range []struct {
		name string
		// takes puts something at the name. It returns an ID, which is to be
		// found at at, and what it deleted for that.
		takes func(f *filesFixture, docs string) (id string, recycled []string)
		at    string
		// after happens before the answer, meanwhile between a lost answer
		// and the next attempt, or the cancellation.
		after, meanwhile func(f *filesFixture, docs string)
		lost, cancel     bool
		want             map[string]string
	}{
		{name: "another upload's file", takes: another, at: "docs/draft.txt", want: kept},
		{name: "the file with new content", takes: edited, at: "docs/draft.txt", want: kept},
		{name: "another upload's file, and the name is taken again", takes: another, at: "docs/draft (恢复).txt",
			after: func(f *filesFixture, _ string) { f.smb("docs/draft.txt", "third") },
			want:  map[string]string{"docs": "/", "docs/draft.txt": "third", "docs/draft (恢复).txt": "current", "docs/draft (1).txt": "late"}},
		{name: "another upload's file, and the folder moves", takes: another, at: "archive/draft.txt", after: moveDocs, want: moved},
		{name: "no answer", lost: true, takes: another, at: "docs/draft.txt", want: kept},
		{name: "no answer, then a reconciliation", lost: true, takes: another, at: "docs/draft.txt", meanwhile: reconcile, want: kept},
		{name: "no answer, then a file in another letter case", lost: true, takes: another, at: "docs/draft (恢复).txt",
			meanwhile: func(f *filesFixture, docs string) {
				f.smb("docs/DRAFT.txt", "third")
				f.ids(docs)
			},
			want: map[string]string{"docs": "/", "docs/DRAFT.txt": "third", "docs/draft (恢复).txt": "current", "docs/draft (1).txt": "late"}},
		{name: "no answer, then the folder moves and the upload is canceled", lost: true, cancel: true, takes: another,
			at: "archive/draft.txt", meanwhile: moveDocs, want: map[string]string{"docs": "/", "archive": "/", "archive/draft.txt": "current"}},
		{name: "no answer, and another folder takes the folder's place", lost: true, takes: folder, at: "docs/draft.txt (恢复)/child",
			meanwhile: func(f *filesFixture, docs string) {
				f.smb("docs/draft.txt/child", "new")
				f.tree(docs)
				reconcile(f, docs)
			},
			want: map[string]string{"docs": "/", "docs/other.txt": "old", "docs/draft.txt": "/", "docs/draft.txt/child": "new",
				"docs/draft.txt (恢复)": "/", "docs/draft.txt (恢复)/child": "keep", "docs/draft (1).txt": "late"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			docs := f.mkdir("", "docs").ID
			f.upload(docs, "draft.txt", "old")
			late := f.begin(files.UploadRequest{ParentID: docs, Name: "draft.txt", Conflict: files.ConflictReplace}, "late")
			var id string
			var recycled []string
			f.fs.onRename(".a-nas-trash", func(_ string, move func() error) error {
				id, recycled = test.takes(f, docs)
				f.must(move())
				if test.after != nil {
					test.after(f, docs)
				}
				if test.lost {
					return errBrokerGone
				}
				return nil
			})
			if test.lost {
				if _, err := f.service.CommitUpload(f.ctx, f.alice, late); !errors.Is(err, errBrokerGone) || !late.Retryable(err) {
					t.Fatalf("CommitUpload() without an answer = %v, retryable %t", err, late.Retryable(err))
				}
				if test.meanwhile != nil {
					test.meanwhile(f, docs)
				}
				f.equal("the recycle bin before the next attempt", f.recycled(), recycled)
			}
			if test.cancel {
				f.must(f.service.AbortUpload(f.ctx, f.alice, late))
			} else if saved := f.commit(late); saved.Replaced || saved.Entry.Name != "draft (1).txt" {
				t.Errorf("CommitUpload() = %+v, want it beside what was there", saved)
			}
			f.equal("the ID of "+test.at, f.catalog()[test.at], id)
			f.equal("the recycle bin", f.recycled(), recycled)
			f.ids(docs) // what SMB added
			f.holds(test.want)
		})
	}
}

// offlineBin is a file system whose recycle bin cannot be used for a while:
// offline is then how a call for it ends.
type offlineBin struct {
	files.FileSystem
	offline func(ctx context.Context) error
}

func (b *offlineBin) Lstat(ctx context.Context, path string) (files.FileInfo, error) {
	if b.offline != nil && filepath.Base(path) == "content" {
		return files.FileInfo{}, b.offline(ctx)
	}
	return b.FileSystem.Lstat(ctx, path)
}

func (b *offlineBin) Remove(ctx context.Context, path string) error {
	if b.offline != nil {
		return b.offline(ctx)
	}
	return b.FileSystem.Remove(ctx, path)
}

func brokerGone(context.Context) error { return errBrokerGone }

// brokerHangs keeps its caller for as long as it waits.
func brokerHangs(ctx context.Context) error {
	<-ctx.Done()
	return ctx.Err()
}

// A restore that replaces has no later attempt to find out with. What it
// moved by mistake comes back at once or, when the recycle bin cannot be read
// then, with the next look at it.
func TestReplacementRestoreKeepsUnexpectedDirectory(t *testing.T) {
	for _, test := range []struct {
		name    string
		lost    bool
		offline func(context.Context) error
	}{
		{name: "with an answer"},
		{name: "no answer", lost: true},
		{name: "no answer, and the recycle bin is offline until the next pass", lost: true, offline: brokerGone},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			bin := &offlineBin{FileSystem: f.fs.FileSystem}
			f.fs.FileSystem = bin
			item := f.remove(f.upload("", "draft.txt", "old").ID)
			current := f.upload("", "draft.txt", "current").ID
			var child string
			f.fs.onRename(".a-nas-trash", func(_ string, move func() error) error {
				f.must(f.tryMove(current, "", "", "other.txt"))
				child = f.upload(f.mkdir("", "draft.txt").ID, "child", "keep").ID
				f.must(move())
				f.smb("draft.txt", "third")
				bin.offline = test.offline
				if test.lost {
					return errBrokerGone
				}
				return nil
			})
			want := map[string]string{"draft.txt": "third", "other.txt": "current", "draft.txt (恢复)": "/", "draft.txt (恢复)/child": "keep"}
			var recycled []string
			restored, err := f.service.Restore(f.ctx, f.alice, item.ID, "", "", files.ConflictReplace)
			if test.lost {
				recycled = []string{item.EntryID}
				if !errors.Is(err, errBrokerGone) {
					t.Errorf("Restore() without an answer = %+v, %v", restored, err)
				}
			} else {
				want["draft (恢复).txt"] = "old"
				if err != nil || restored.Replaced || restored.Name != "draft (恢复).txt" {
					t.Errorf("Restore() = %+v, %v; want it beside what is there", restored, err)
				}
			}
			if test.offline != nil {
				f.must(f.service.ReconcileVisibleSpaces(f.ctx, f.alice))
				bin.offline = nil
			}
			f.equal("the recycle bin", f.recycled(), recycled)
			f.equal("the ID of the child", f.catalog()["draft.txt (恢复)/child"], child)
			f.ids("") // what SMB added
			f.holds(want)
		})
	}
}

// When the answer is lost and the right file did move, it is an item of the
// recycle bin like any other, and the restore can be asked for again. A File
// Broker that hangs does not keep the caller much longer than it waits.
func TestReplacementByARestoreRecordsAMoveWithoutAnAnswer(t *testing.T) {
	for _, test := range []struct {
		name string
		// answer ends the move, and offline what is asked of the bin next.
		answer, offline func(context.Context) error
		want            error
	}{
		{"the answer is lost", brokerGone, nil, errBrokerGone},
		{"the File Broker hangs in the move", brokerHangs, brokerHangs, context.DeadlineExceeded},
		{"the File Broker hangs after the move", func(context.Context) error { return nil }, brokerHangs, context.DeadlineExceeded},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newFilesFixture(t)
				bin := &offlineBin{FileSystem: f.fs.FileSystem}
				f.fs.FileSystem = bin
				item := f.remove(f.upload("", "draft.txt", "old").ID)
				current := f.upload("", "draft.txt", "current").ID
				ctx, cancel := context.WithTimeout(f.ctx, time.Minute)
				defer cancel()
				f.fs.onRename(".a-nas-trash", func(_ string, move func() error) error {
					f.must(move())
					bin.offline = test.offline
					return test.answer(ctx)
				})
				began := time.Now()
				if _, err := f.service.Restore(ctx, f.alice, item.ID, "", "", files.ConflictReplace); !errors.Is(err, test.want) {
					t.Errorf("Restore() without an answer: error = %v, want %v", err, test.want)
				}
				if took := time.Since(began); took > 2*time.Minute {
					t.Errorf("Restore() took %s for a caller that waits a minute", took)
				}
				if test.offline != nil {
					bin.offline = nil
					f.trash() // The next look at the bin settles the move.
				}
				f.restore(item, files.ConflictReplace)
				f.holds(map[string]string{"draft.txt": "old"})
				f.equal("the recycle bin", f.recycled(), []string{current})
			})
		})
	}
}
