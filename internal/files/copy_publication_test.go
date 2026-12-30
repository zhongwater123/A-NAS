package files_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Once a copy has its name, another writer can change it before the service
// catalogs it. What is then there is not the copy: the operation says so, a
// move keeps its source, and an item put in its place keeps its own ID.
func TestCopyRejectsReplacementAfterPublication(t *testing.T) {
	const report = "report/docs/draft"
	for _, test := range []struct {
		name string
		// change happens to the published copy, after its rename or, with
		// scanned, once its folder has been read.
		change  func(f *filesFixture)
		scanned func(found []files.ScanEntry) []files.ScanEntry
		// incoming is where the item with an ID of its own went.
		incoming string
		// file moves the draft alone instead of the folder it is in.
		file bool
	}{
		{name: "the folder is replaced", incoming: "report", change: func(f *filesFixture) {
			f.smbRename("report", "saved")
			f.smbRename("other", "report")
		}},
		{name: "the folder is replaced once it was read", incoming: "report",
			change: func(f *filesFixture) {
				f.smbRename("report", "saved")
				f.smbRename("other", "report")
			},
			scanned: func(found []files.ScanEntry) []files.ScanEntry { return found }},
		{name: "a file in it is replaced", incoming: report, change: func(f *filesFixture) {
			f.smbRename("other/inside", report)
		}},
		{name: "a file in it is gone", change: func(f *filesFixture) {
			f.must(os.Remove(filepath.Join(f.root, report)))
		}},
		// "incoming" is as long as "original".
		{name: "a file moved alone is replaced by one of its size and date", file: true, incoming: "draft",
			change: func(f *filesFixture) {
				copied, err := os.Stat(filepath.Join(f.root, "draft"))
				f.must(err)
				f.must(os.Chtimes(filepath.Join(f.root, "other/inside"), copied.ModTime(), copied.ModTime()))
				f.smbRename("other/inside", "draft")
			}},
		{name: "a file was added", change: func(f *filesFixture) { f.smb("report/docs/new", "new") }},
		{name: "a folder in it cannot be read", change: func(*filesFixture) {},
			scanned: func(found []files.ScanEntry) []files.ScanEntry {
				found[0].Unlisted = true
				return found
			}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			source, err := f.service.CreateDirectory(f.ctx, f.alice, sharedSpace, "", "report")
			f.must(err)
			docs, err := f.service.CreateDirectory(f.ctx, f.alice, sharedSpace, source.ID, "docs")
			f.must(err)
			draft := f.uploadTo(sharedSpace, docs.ID, "draft", "original")
			f.smb("other/inside", "incoming")
			other := f.tree("")
			if test.file {
				source = draft
			}
			target := filepath.Join(f.root, source.Name)
			f.fs.onRename(target, func(_ string, move func() error) error {
				f.must(move())
				if test.scanned == nil {
					test.change(f)
					return nil
				}
				f.fs.onScan(target, func(found []files.ScanEntry) []files.ScanEntry {
					test.change(f)
					return test.scanned(found)
				})
				return nil
			})
			if got, err := f.service.Move(f.ctx, f.alice, source.ID, f.space.ID, "", ""); err == nil || got != (files.Entry{}) {
				t.Errorf("Move() = %+v, %v; want ErrDestinationChanged", got, err)
			} else {
				f.equal("the error", err, files.ErrDestinationChanged)
			}
			if entry, _, err := f.service.Lookup(f.ctx, f.alice, draft.ID); err != nil || f.content(entry.ID) != "original" {
				t.Errorf("the source = %+v, %v; want it kept", entry, err)
			}
			if test.incoming != "" {
				from := "other"
				if test.incoming != "report" {
					from = "other/inside"
				}
				f.equal("the ID of the item in its place", f.tree("")[test.incoming], other[from])
			}
		})
	}
}
