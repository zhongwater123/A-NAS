package files_test

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// wholePasses counts the scans since the last take that covered all of
// Alice's space.
func (f *filesFixture) wholePasses() int {
	count := 0
	for _, scan := range f.fs.take() {
		if scan.path == f.root && !scan.shallow {
			count++
		}
	}
	return count
}

// A listing shows a folder as it is now, folders first, whoever changed it.
func TestAListingShowsTheFolderAsItIs(t *testing.T) {
	f := newFilesFixture(t)
	ids := f.project()
	project := ids["项目"]
	taken := time.Date(2020, 1, 2, 3, 4, 5, 678, time.UTC)
	f.must(os.Symlink("计划.txt", filepath.Join(f.root, "项目", "链接")))
	entry := func(id, name, content string) files.Entry {
		full := filepath.Join(f.root, "项目", name)
		kind := files.EntryKindDirectory
		if content != "" {
			kind = files.EntryKindFile
			f.smb("项目/"+name, content)
		}
		f.must(os.Chtimes(full, taken, taken))
		info, err := os.Stat(full)
		f.must(err)
		return files.Entry{ID: id, SpaceID: f.space.ID, ParentID: project, Name: name, Kind: kind, SizeBytes: info.Size(), ModifiedAt: taken}
	}
	want := []files.Entry{
		entry(ids["项目/资料"], "资料", ""),
		entry(f.upload(project, "a.txt", "a").ID, "a.txt", "changed over SMB"),
		entry(f.upload(project, "B.txt", "b").ID, "B.txt", "b"),
		entry(ids["项目/计划.txt"], "计划.txt", "longer plan"),
	}
	entries, err := f.service.List(f.ctx, f.alice, f.space.ID, project)
	f.must(err)
	f.equal("the listing", entries, want)
	for _, entry := range want {
		got, path, err := f.service.Lookup(f.ctx, f.alice, entry.ID)
		f.must(err)
		f.equal("the entry at "+path, got, entry)
		f.equal("its path", path, "项目/"+entry.Name)
	}
}

// Listing a folder scans and writes what the folder holds, and a tree what is
// below it, not what the space holds (#167).
func TestListingsAndTreesReconcileOnlyTheirFolder(t *testing.T) {
	f := newFilesFixture(t)
	for _, path := range []string{"照片/1.jpg", "照片/2.jpg", "影视/海报.jpg", "影视/电影/甲.mkv"} {
		f.smb(path, "a")
	}
	library := f.tree("")["影视"]
	writes := countEntryWrites(t, f.db)
	expect := func(what string, scan recordedScan, written int) {
		t.Helper()
		f.equal("the scans of "+what, f.fs.take(), []recordedScan{scan})
		f.equal("the rows written by "+what, writes(), written)
	}
	f.fs.take()
	f.ids("")
	expect("listing the root", recordedScan{f.root, true, 2}, 0)
	f.ids(library)
	expect("listing 影视", recordedScan{filepath.Join(f.root, "影视"), true, 2}, 0)
	f.smb("影视/电影/乙.mkv", "b")
	later := f.clock.Now()
	f.must(os.Chtimes(filepath.Join(f.root, "影视", "电影"), later, later))
	if tree := f.tree(library); len(tree) != 4 || tree["电影/乙.mkv"] == "" {
		t.Errorf("影视 holds %v, want the new file too", tree)
	}
	// The new file and its folder's modification time.
	expect("the tree of 影视", recordedScan{filepath.Join(f.root, "影视"), false, 4}, 2)
}

// What is renamed or moved over SMB keeps its ID, and so does everything in
// it, in whatever order the folders are looked at next. Only a folder opened
// where it no longer is costs a pass over the whole space.
func TestWhatMovesOverSMBKeepsItsID(t *testing.T) {
	const plan, budget = "项目/计划.txt", "项目/资料/预算.txt"
	for _, test := range []struct {
		name, from, to string
		// listed are the folders looked at afterwards, by their paths before,
		// and what is then in them.
		listed [][2]string
		whole  int
		// added is what another client put at the old path.
		added []string
	}{
		{"a folder is renamed", "项目", "工程", [][2]string{{"", "工程 归档"}, {"项目", "计划.txt 资料"}}, 0, nil},
		{"a file moves, and the folder it left is listed first", plan, "归档/计划.txt",
			[][2]string{{"项目", "资料"}, {"归档", "计划.txt"}}, 0, nil},
		{"a folder moves, and the folder it left is listed first", "项目/资料", "归档/资料",
			[][2]string{{"项目", "计划.txt"}, {"归档", "资料"}, {"项目/资料", "预算.txt"}}, 0, nil},
		{"a folder moves and is opened before the folder it went to", "项目/资料", "归档/资料",
			[][2]string{{"项目/资料", "预算.txt"}, {"归档", "资料"}}, 1, nil},
		{"another folder takes the place of a renamed one", "项目", "旧项目",
			[][2]string{{"", "归档 旧项目 项目"}, {"项目", "计划.txt 资料"}}, 0, []string{"项目", plan, "项目/资料", budget}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			f.mkdir("", "归档")
			before := f.project()
			f.smbRename(test.from, test.to)
			for _, path := range test.added {
				if strings.HasSuffix(path, ".txt") {
					f.smb(path, "new")
				}
			}
			f.fs.take()
			for _, listing := range test.listed {
				names := slices.Sorted(maps.Keys(f.ids(before[listing[0]])))
				f.equal("what the former "+listing[0]+" lists", strings.Join(names, " "), listing[1])
			}
			f.equal("the moved file", f.content(before[budget]), "budget")
			f.equal("passes over the whole space", f.wholePasses(), test.whole)

			want := map[string]string{}
			for path, id := range before {
				if rest, moved := strings.CutPrefix(path, test.from); moved {
					path = test.to + rest
				}
				want[path] = id
			}
			got := f.tree("")
			for _, path := range test.added {
				if id := got[path]; id == "" || id == before[path] {
					t.Errorf("the new %s has the ID %q, want one of its own", path, id)
				}
				delete(got, path)
			}
			f.equal("the space", got, want)
		})
	}
}

// What was deleted over SMB leaves the listing at once, and then neither
// opens nor keeps its name. Its row goes in the next pass over the whole
// space, however many there are; the recycle bin's rows stay.
func TestAWholeReconciliationDropsWhatWasDeletedOverSMB(t *testing.T) {
	f := newFilesFixture(t)
	for index := range 300 { // more than one batch of rows
		f.smb(fmt.Sprintf("已移除/%03d.txt", index), "old")
	}
	f.smb("readme.txt", "old")
	kept := f.upload("", "保留.txt", "keep")
	recycled := f.remove(f.upload("", "回收.txt", "trash").ID)
	readme := f.tree("")["readme.txt"]
	f.must(os.RemoveAll(filepath.Join(f.root, "已移除")))
	f.must(os.Remove(filepath.Join(f.root, "readme.txt")))
	f.equal("the listing", f.ids(""), map[string]string{"保留.txt": kept.ID})
	if _, _, err := f.service.Lookup(f.ctx, f.alice, readme); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("Lookup() of the deleted file: error = %v, want ErrNotFound", err)
	}
	again := f.upload("", "README.txt", "new")
	f.clock.Advance(5 * time.Minute)
	f.must(f.service.ReconcileVisibleSpaces(f.ctx, f.alice))
	f.equal("the catalog", f.catalog(), map[string]string{"保留.txt": kept.ID, "README.txt": again.ID})
	f.equal("the recycle bin", f.trash(), []files.TrashItem{recycled})
}

// The file system gives the number of a deleted file out again, on ext4 at
// once. What A-NAS makes with it must not take the ID of the file that is
// gone, which shares, transfers and libraries may still name.
func TestANewItemDoesNotTakeTheIDOfAGoneOne(t *testing.T) {
	for _, test := range []struct {
		name string
		run  func(f *filesFixture)
		// at is where below the new item, once made, the number is used.
		at string
	}{
		{"an upload", func(f *filesFixture) { f.upload("", "新", "new") }, ""},
		{"a resumable upload", func(f *filesFixture) { f.send(files.UploadRequest{Name: "新"}, "new") }, ""},
		{"a folder", func(f *filesFixture) { f.mkdir("", "新") }, ""},
		{"the folder of an upload", func(f *filesFixture) { f.send(files.UploadRequest{Directories: []string{"新"}, Name: "a"}, "a") }, ""},
		{"a folder made over SMB", func(f *filesFixture) {
			f.smb("新/a", "a")
			f.must(f.fs.made(filepath.Join(f.root, "新"), nil))
			f.ids("")
		}, ""},
		{"a copy", func(f *filesFixture) {
			f.must(f.tryCopy(f.ids("")["项目"], "", "", "新"))
		}, ""},
		{"a file in a copy", func(f *filesFixture) {
			f.must(f.tryCopy(f.ids("")["项目"], "", "", "新"))
		}, "计划.txt"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFilesFixture(t)
			f.project()
			gone := f.upload("", "旧", "old")
			f.must(os.Remove(filepath.Join(f.root, "旧")))
			f.ids("")
			f.fs.onCreate(func(path string) {
				f.must(errOf(f.db.Exec("UPDATE entries SET inode = ? WHERE id = ?", inodeOf(t, filepath.Join(path, test.at)), gone.ID)))
			})
			test.run(f)
			path := filepath.Join("新", test.at)
			if id := f.catalog()[path]; id == "" || id == gone.ID {
				t.Errorf("%s has the ID %q; the gone file had %s", path, id, gone.ID)
			}
			f.equal("rows of the gone file", f.rows("SELECT id FROM entries WHERE id = ?", gone.ID), []string(nil))
		})
	}
}

// Folders that are listed while a pass over the whole space scans do not
// discard it: on a busy space it would never be written, and rows of deleted
// files would never go. A listing that found something new does, since the
// scan does not know of it.
func TestListingDuringAWholePassLetsItBeWritten(t *testing.T) {
	for _, arrives := range []bool{false, true} {
		f := newFilesFixture(t)
		project := f.project()["项目"]
		f.upload("", "已删.txt", "gone")
		f.tree("")
		// Out of the space, not deleted: its inode number stays taken.
		f.must(os.Rename(filepath.Join(f.root, "已删.txt"), filepath.Join(f.volume, "已删.txt")))
		var listed map[string]string
		f.whileScanned("", func() {
			if arrives {
				f.smb("项目/新.txt", "new")
			}
			listed = f.ids(project)
		})
		f.tree("")
		if _, kept := f.catalog()["已删.txt"]; kept != arrives {
			t.Errorf("a new file arrived: %t; the gone file still has a row: %t", arrives, kept)
		}
		f.equal("项目 after the pass", f.ids(project), listed)
	}
}

// Passes over the whole space run one at a time, and callers that waited
// for one share the next; the background loop skips a space just passed.
func TestPassesOverTheWholeSpaceAreShared(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFilesFixture(t)
		f.fs.take()
		var callers sync.WaitGroup
		tree := func() {
			if _, err := f.service.Tree(f.ctx, f.alice, f.space.ID, ""); err != nil {
				t.Errorf("Tree() error = %v", err)
			}
		}
		f.whileScanned("", func() {
			for range 3 {
				callers.Go(tree)
			}
			synctest.Wait() // for the three to wait for this pass
		})
		callers.Go(tree)
		callers.Wait()
		f.equal("the passes for four callers", f.wholePasses(), 2)
		for _, step := range []struct {
			later  time.Duration
			passes int
		}{{4*time.Minute - time.Second, 0}, {time.Second, 1}} {
			f.clock.Advance(step.later)
			f.must(f.service.ReconcileVisibleSpaces(f.ctx, f.alice))
			f.equal(fmt.Sprintf("the background passes %s later", step.later), f.wholePasses(), step.passes)
		}
	})
}
