package files_test

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

const retention = 30 * 24 * time.Hour

// The recycle bin says where an item came from, what it holds and when it
// goes, and restoring still works once the original folder is gone.
func TestTrashItemsSayWhereTheyCameFromAndWhenTheyGo(t *testing.T) {
	f := newFilesFixture(t)
	documents := f.mkdir("", "文档")
	projects := f.mkdir(documents.ID, "项目")
	plan := f.upload(projects.ID, "计划.txt", "twelve bytes")
	f.upload(projects.ID, "预算.txt", "four")
	f.upload(f.mkdir(projects.ID, "往年").ID, "预算.txt", "eighteen")
	expect := func(what string, got files.TrashItem, want files.TrashItem) files.TrashItem {
		t.Helper()
		want.ID, want.SpaceID, want.DeletedBy = got.ID, f.space.ID, f.alice.ID
		want.DeletedAt = f.clock.Now()
		want.PurgeAt = want.DeletedAt.Add(retention)
		f.equal(what, got, want)
		return got
	}
	file := expect("the deleted file", f.remove(plan.ID), files.TrashItem{
		EntryID: plan.ID, Name: "计划.txt", Kind: files.EntryKindFile, SizeBytes: 12, OriginalPath: "文档/项目",
	})
	// Renaming the original folder moves where the file goes back.
	f.must(f.tryMove(documents.ID, "", "", "资料"))
	file.OriginalPath = "资料/项目"
	f.equal("the recycle bin after the folder moved", f.trash(), []files.TrashItem{file})
	// The deleted folder is an item of its own, and the file's folder gone.
	f.clock.Advance(time.Hour)
	folder := expect("the deleted folder", f.remove(projects.ID), files.TrashItem{
		EntryID: projects.ID, Name: "项目", Kind: files.EntryKindDirectory, SizeBytes: 12, OriginalPath: "资料",
	})
	file.OriginalGone = true
	f.equal("the recycle bin, the latest first", f.trash(), []files.TrashItem{folder, file})
	restored := f.restore(file, files.ConflictAsk)
	f.equal("the restored file", []string{restored.ID, restored.ParentID, restored.Name}, []string{plan.ID, "", "计划.txt"})
	f.restore(folder, files.ConflictAsk)
	f.holds(map[string]string{
		"计划.txt": "twelve bytes", "资料": "/", "资料/项目": "/", "资料/项目/预算.txt": "four",
		"资料/项目/往年": "/", "资料/项目/往年/预算.txt": "eighteen",
	})
}

// A name taken where an item goes back is the user's choice. Keeping both
// numbers the item's name; TestReplacementDisplacesOnlyTheFileTheUserChose
// has the replacements.
func TestRestoreOntoATakenNameKeepsBothOrReplaces(t *testing.T) {
	f := newFilesFixture(t)
	var items []files.TrashItem
	for _, content := range []string{"first", "second"} {
		items = append(items, f.remove(f.upload("", "计划.txt", content).ID))
	}
	folder := f.remove(f.mkdir("", "v1.2").ID)
	f.upload("", "计划.txt", "new")
	f.mkdir("", "v1.2")
	f.refused("restoring without a choice", files.ErrConflict, func() error { return f.tryRestore(items[0].ID, "", "", files.ConflictAsk) })
	for _, item := range append(items, folder) {
		if restored := f.restore(item, files.ConflictRename); restored.Replaced || restored.ID != item.EntryID {
			t.Errorf("Restore() = %+v, want %s beside what is there", restored, item.EntryID)
		}
	}
	f.holds(map[string]string{
		"计划.txt": "new", "计划 (恢复).txt": "first", "计划 (恢复 2).txt": "second", "v1.2": "/", "v1.2 (恢复)": "/",
	})
}

// In a space many members write to, each member's recycle bin holds only what
// they deleted: no one else, not even an administrator, sees, restores or
// purges it (docs/specs/basic-storage-and-sharing.md#文件回收站与快照).
func TestOnlyTheDeleterSeesRestoresAndPurgesARecycleBinItem(t *testing.T) {
	f := newFilesFixture(t)
	bob := f.member("bob")
	mine := f.remove(f.uploadTo(sharedSpace, "", "alice.txt", "alice's").ID)
	folder, err := f.service.CreateDirectory(f.ctx, bob, sharedSpace, "", "bob")
	f.must(err)
	f.must(errOf(f.service.Upload(f.ctx, bob, sharedSpace, folder.ID, "bob.txt", strings.NewReader("bob's"))))
	bobs, err := f.service.Delete(f.ctx, bob, sharedSpace, folder.ID)
	f.must(err)
	for _, bin := range []struct {
		user accounts.User
		want []files.TrashItem
	}{{f.alice, []files.TrashItem{mine}}, {bob, []files.TrashItem{bobs}}, {f.owner, nil}} {
		items, err := f.service.ListTrash(f.ctx, bin.user)
		f.must(err)
		f.equal(bin.user.Username+"'s recycle bin", items, bin.want)
	}
	for _, user := range []accounts.User{bob, f.owner} {
		f.refused(user.Username+" restoring Alice's item", files.ErrForbidden, func() error {
			return errOf(f.service.Restore(f.ctx, user, mine.ID, "", "", files.ConflictAsk))
		})
		f.refused(user.Username+" purging Alice's item", files.ErrForbidden, func() error { return f.service.Purge(f.ctx, user, mine.ID) })
	}
	// Purging deletes the item with all it holds, and nothing else.
	f.must(f.service.Purge(f.ctx, bob, bobs.ID))
	f.equal("the entries left", f.rows("SELECT id FROM entries"), []string{mine.EntryID})
	var left []string
	for _, content := range filesBelow(t, filepath.Join(f.volume, "spaces", "shared"), "") {
		if content != "/" {
			left = append(left, content)
		}
	}
	f.equal("the files left", left, []string{"alice's"})
	// An item of a space the member no longer has is not shown either.
	f.must(os.RemoveAll(filepath.Join(f.volume, "spaces", "shared")))
	f.must(errOf(f.db.Exec("UPDATE trash SET space_id = 'space:closed'")))
	f.equal("the recycle bin without the space", f.trash(), []files.TrashItem(nil))
}

// Samba moves what is deleted over SMB to the user's recycle bin, below the
// folders it was in. Each file is an item that goes back there. A folder
// deleted through A-NAS beside them stays one item.
func TestSambaKeeptreeDeletionsBecomeSeparateRestorableItems(t *testing.T) {
	f := newFilesFixture(t)
	const bin = ".a-nas-trash/alice/"
	project := f.project()
	whole := f.remove(project["项目"])
	docs := f.mkdir("", "docs")
	sub := f.mkdir(docs.ID, "sub")
	first, deep := f.upload(docs.ID, "first.txt", "1"), f.upload(sub.ID, "deep.txt", "22")
	kept := f.upload(docs.ID, "kept.txt", "kept")
	f.smbRename("docs/first.txt", bin+"docs/first.txt")
	f.smbRename("docs/sub/deep.txt", bin+"docs/sub/deep.txt")
	f.smb(bin+"没见过/new.txt", "333")
	// Another item's path is not one below the folder's, though it begins alike.
	beside := filepath.Dir(f.rows("SELECT trash_relative_path FROM trash")[0]) + "/content (1)/beside.txt"
	f.smb(beside, "4444")
	f.must(os.Symlink("docs", filepath.Join(f.root, bin, "link")))
	items := f.trash()
	type imported struct {
		name, entry, from string
		gone              bool
		size              int64
	}
	var got []imported
	for _, item := range items {
		entry := item.EntryID
		if item.Name == "new.txt" || item.Name == "beside.txt" {
			entry = ""
		}
		got = append(got, imported{item.Name, entry, item.OriginalPath, item.OriginalGone, item.SizeBytes})
		if item.PurgeAt != f.clock.Now().Add(retention) {
			t.Errorf("%s goes at %s, want 30 days from now", item.Name, item.PurgeAt)
		}
	}
	slices.SortFunc(got, func(a, b imported) int { return strings.Compare(a.name, b.name) })
	f.equal("the recycle bin", got, []imported{
		{"beside.txt", "", strings.TrimPrefix(filepath.Dir(beside), bin), true, 4},
		{"deep.txt", deep.ID, "docs/sub", false, 2},
		{"first.txt", first.ID, "docs", false, 1},
		{"new.txt", "", "没见过", true, 3},
		{"项目", project["项目"], "", false, 10},
	})
	f.equal("the recycle bin the next time", f.trash(), items)

	// What an item's folder was does not matter once it is gone.
	f.remove(sub.ID)
	f.restore(whole, files.ConflictAsk)
	for _, item := range items {
		if item.EntryID == first.ID || item.EntryID == deep.ID {
			f.restore(item, files.ConflictAsk)
		}
	}
	project["docs"], project["docs/kept.txt"], project["docs/first.txt"], project["deep.txt"] = docs.ID, kept.ID, first.ID, deep.ID
	f.equal("the space", f.catalog(), project)
	if info, err := os.Stat(filepath.Join(f.root, bin)); err != nil || !info.IsDir() {
		t.Errorf("the user's folder of the recycle bin = %v, %v; want Samba to find it", info, err)
	}
}

// A purge or a restore that stopped before its rows leaves an item whose file
// is gone, and Samba gives its path to the next file of that name and folder.
func TestAnItemWithoutItsFileDoesNotPurgeTheNextFileAtItsPath(t *testing.T) {
	f := newFilesFixture(t)
	const recycled = ".a-nas-trash/alice/报告.txt"
	content := func() string {
		data, err := os.ReadFile(filepath.Join(f.root, recycled))
		if errors.Is(err, os.ErrNotExist) {
			return "none"
		}
		f.must(err)
		return string(data)
	}
	f.upload("", "报告.txt", "old")
	f.smbRename("报告.txt", recycled)
	f.trash()
	next := f.upload("", "报告.txt", "new")
	f.must(os.Remove(filepath.Join(f.root, recycled)))
	f.clock.Advance(retention)
	f.smbRename("报告.txt", recycled)
	f.equal("the item", f.recycled(), []string{next.ID})
	f.equal("the file deleted now", content(), "new")
	// It goes with its own time.
	f.clock.Advance(retention - time.Second)
	f.equal("the item before its time", f.recycled(), []string{next.ID})
	f.clock.Advance(time.Second)
	f.equal("the item when its time is up", f.recycled(), []string(nil))
	f.equal("the file when its time is up", content(), "none")
	f.equal("rows of the file", f.rows("SELECT id FROM entries"), []string(nil))
}
