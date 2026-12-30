package files_test

import (
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Replacing displaces one file: the only one of that name, which for an
// upload is the one it found when it began. Everything else that has the name
// by then, in any letter case, stays, and the incoming file goes beside it.
func TestReplacementDisplacesOnlyTheFileTheUserChose(t *testing.T) {
	const name, twin = "report.txt", "REPORT.TXT"
	f := newFilesFixture(t)
	for _, test := range []struct {
		name string
		// there are the files of the folder, and unseen one that SMB added
		// since it was last listed.
		there  []string
		unseen string
		// meanwhile is a file written while the bytes of an upload arrive.
		// A restore takes no time.
		meanwhile string
		// replaced is the file that goes to the recycle bin.
		replaced string
	}{
		{name: "the file of the name", there: []string{name}, replaced: name},
		{name: "a file in another letter case", there: []string{twin}, replaced: twin},
		{name: "a file and a twin", there: []string{twin, name}},
		{name: "a file SMB just added beside its twin", there: []string{twin}, unseen: name},
		{name: "two twins", there: []string{twin, "Report.txt"}},
		{name: "a folder", there: []string{name + "/inside"}},
		{name: "a folder and a twin", there: []string{name + "/inside", twin}},
		{name: "a file and a folder of the other case", there: []string{name, twin + "/inside"}},
		{name: "the name was free and is taken", meanwhile: name},
		{name: "the file is written to", there: []string{name}, meanwhile: name},
		{name: "a twin arrives", there: []string{name}, meanwhile: twin},
		{name: "a file arrives beside its twin", there: []string{twin}, meanwhile: name},
	} {
		for _, incoming := range []string{"upload", "restore"} {
			if incoming == "restore" && test.meanwhile != "" {
				continue
			}
			t.Run(test.name+"/"+incoming, func(t *testing.T) {
				f.t = t
				folder := f.mkdir("", test.name+" "+incoming)
				in := func(name string) string { return filepath.Join(folder.Name, name) }
				item := f.remove(f.upload(folder.ID, name, "incoming").ID)
				for _, path := range test.there {
					f.smb(in(path), "there")
				}
				f.tree(folder.ID)
				if test.unseen != "" {
					f.smb(in(test.unseen), "there")
				}
				want, beside := f.onDisk(f.root), "report (恢复).txt"
				var saved files.Entry
				var replaced bool
				if incoming == "upload" {
					beside = "report (1).txt"
					upload := f.begin(files.UploadRequest{ParentID: folder.ID, Name: name, Conflict: files.ConflictReplace}, "incoming")
					if test.meanwhile != "" {
						f.smb(in(test.meanwhile), "arrived")
						want[in(test.meanwhile)] = "arrived"
						f.ids(folder.ID)
					}
					committed := f.commit(upload)
					saved, replaced = committed.Entry, committed.Replaced
					f.must(f.service.Purge(f.ctx, f.alice, item.ID))
				} else {
					restored := f.restore(item, files.ConflictReplace)
					saved, replaced = restored.Entry, restored.Replaced
				}
				var recycled []string
				if test.replaced != "" {
					recycled, beside = []string{test.replaced}, name
					delete(want, in(test.replaced))
				}
				want[in(beside)] = "incoming"
				f.ids(folder.ID) // what SMB just added
				f.holds(want)
				f.equal("the name it was saved under", saved.Name, beside)
				f.equal("it replaced a file", replaced, test.replaced != "")
				var names []string
				for _, item := range f.trash() {
					if item.OriginalPath == folder.Name {
						names = append(names, item.Name)
						f.equal("the size of the replaced file", item.SizeBytes, int64(len("there")))
					}
				}
				f.equal("the recycle bin", names, recycled)
			})
		}
	}
}
