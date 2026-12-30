package files_test

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// whileScanned runs change after the next scan of a folder read it, before
// the service writes what the scan saw.
func (f *filesFixture) whileScanned(path string, change func()) {
	f.fs.onScan(filepath.Join(f.root, path), func(found []files.ScanEntry) []files.ScanEntry {
		change()
		return found
	})
}

// A library whose folder moves while it is read is not reported as empty.
func TestTreeDoesNotReportEmptyWhenRootMovesDuringScan(t *testing.T) {
	f := newFilesFixture(t)
	project := f.project()["项目"]
	f.whileScanned("项目", func() {
		f.must(f.tryMove(project, "", "", "工程"))
	})
	tree, err := f.service.Tree(f.ctx, f.alice, f.space.ID, project)
	if !files.IsLocationUnresolved(err) || !errors.Is(err, files.ErrNotFound) {
		t.Errorf("Tree() of a folder that moved = %v, %v; want its location unresolved", tree, err)
	}
	if tree := f.tree(project); len(tree) != 3 {
		t.Errorf("the next Tree() = %v, want everything in the folder", tree)
	}
}

// A listing scans the space, and changes made through A-NAS before it writes
// what it saw are newer: it neither drops what is new, nor moves back what
// moved, nor writes a deleted folder's old paths into its recycle-bin rows,
// which made restoring it fail on every try (#164).
func TestAStaleScanDoesNotUndoWhatChangedMeanwhile(t *testing.T) {
	f := newFilesFixture(t)
	want := f.project()
	moving := f.upload("", "会议.txt", "minutes")
	target := f.mkdir("", "归档")
	var item files.TrashItem
	f.whileScanned("", func() {
		item = f.remove(want["项目"])
		f.must(f.tryMove(moving.ID, "", target.ID, ""))
		want["新建"] = f.mkdir("", "新建").ID
		want["新.txt"] = f.upload("", "新.txt", "new").ID
	})
	f.ids("")
	f.equal("the restored folder", f.restore(item, files.ConflictAsk).ID, want["项目"])
	want["归档"], want["归档/会议.txt"] = target.ID, moving.ID
	f.equal("the catalog", f.catalog(), want)
	f.equal("the space after another pass", f.tree(""), want)
}

// A listing of the space or of the recycle bin that comes after a deletion
// moved the folder, but before the deletion recorded it, must neither drop
// the folder's rows as missing nor import its files one by one as if they
// had been deleted over SMB.
func TestReconciliationDuringADeletionKeepsTheFolderWhole(t *testing.T) {
	f := newFilesFixture(t)
	want := f.project()
	f.fs.onRename(".a-nas-trash", func(_ string, move func() error) error {
		f.must(move())
		f.ids("")
		f.trash()
		return nil
	})
	item := f.remove(want["项目"])
	f.equal("the recycle bin", f.trash(), []files.TrashItem{item})
	f.equal("the size of the item", item.SizeBytes, int64(len("plan")+len("budget")))
	f.restore(item, files.ConflictAsk)
	f.equal("the space", f.tree(""), want)
}

// Deleting and restoring a folder while other requests keep reconciling the
// space always succeeds and keeps every ID.
func TestDeleteAndRestoreWhileReconcilingAlwaysSucceed(t *testing.T) {
	f := newFilesFixture(t)
	want := f.project()
	stop := make(chan struct{})
	var background sync.WaitGroup
	for _, reconcile := range []func() error{
		func() error { return errOf(f.service.List(f.ctx, f.alice, f.space.ID, "")) },
		func() error { return errOf(f.service.ListTrash(f.ctx, f.alice)) },
		func() error { return f.service.ReconcileVisibleSpaces(f.ctx, f.alice) },
		func() error { return errOf(f.service.Tree(f.ctx, f.alice, f.space.ID, "")) },
	} {
		background.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				if err := reconcile(); err != nil {
					t.Errorf("reconciliation failed: %v", err)
					return
				}
			}
		})
	}
	func() {
		defer background.Wait()
		defer close(stop)
		for range 15 {
			f.restore(f.remove(want["项目"]), files.ConflictAsk)
		}
	}()
	f.equal("the space", f.tree(""), want)
}

// A row whose path now holds another file does not open that file.
func TestOpeningAnEntryChecksItIsStillTheSameFile(t *testing.T) {
	f := newFilesFixture(t)
	original := f.upload("", "报告.txt", "first")
	f.smb("报告.txt.tmp", "second")
	f.smbRename("报告.txt.tmp", "报告.txt")
	if _, err := f.service.OpenContent(f.ctx, f.alice, original.ID); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("OpenContent() of the replaced file: error = %v, want ErrNotFound", err)
	}
	current := f.ids("")["报告.txt"]
	if current == original.ID || f.content(current) != "second" {
		t.Errorf("报告.txt is %s after another file took its place, want a new ID", current)
	}
}

// Earlier versions let a stale scan write the paths a folder had in the space
// back into its recycle-bin rows. Such rows do not keep those paths from new
// entries, and the item still comes back whole beside them.
func TestDamagedRecycleBinRowsDoNotBlockTheirOldPaths(t *testing.T) {
	f := newFilesFixture(t)
	original := f.project()
	item := f.remove(original["项目"])
	for path, id := range original {
		f.must(errOf(f.db.Exec("UPDATE entries SET relative_path = ? WHERE id = ?", path, id)))
	}
	again := f.mkdir("", "项目")
	plan := f.upload(again.ID, "计划.txt", "new plan")
	f.equal("the restored folder", f.restore(item, files.ConflictRename).Name, "项目 (恢复)")
	want := map[string]string{"项目": again.ID, "项目/计划.txt": plan.ID}
	for path, id := range original {
		want["项目 (恢复)"+path[len("项目"):]] = id
	}
	f.equal("the space", f.tree(""), want)
	f.equal("the restored file", f.content(original["项目/资料/预算.txt"]), "budget")
}

// The recycle bin and the space can hold one inode: a hard link made outside
// A-NAS, or a number the file system gave out again. The item keeps it as
// long as its file is there, and no longer.
func TestARecycleBinRowKeepsAFileOnlyWhileTheBinStillHoldsIt(t *testing.T) {
	for _, gone := range []bool{false, true} {
		f := newFilesFixture(t)
		item := f.remove(f.upload("", "旧.txt", "old").ID)
		recycled := filepath.Join(f.root, f.rows("SELECT trash_relative_path FROM trash")[0])
		f.must(os.Link(recycled, filepath.Join(f.root, "现在.txt")))
		if gone {
			f.must(os.Remove(recycled))
		}
		id, listed := f.ids("")["现在.txt"]
		if listed != gone || id == item.EntryID {
			t.Errorf("the recycled file gone: %t; the file in the space is listed: %t, as %q", gone, listed, id)
		}
		if !gone {
			f.equal("the recycle bin", f.trash(), []files.TrashItem{item})
		}
	}
}
