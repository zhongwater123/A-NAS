package files_test

import (
	"context"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// hugeFiles is a file system on which every item is larger than any disk.
type hugeFiles struct{ files.FileSystem }

func (hugeFiles) Usage(context.Context, string) (int64, error) { return 1 << 60, nil }

// A change whose rows the catalog does not take is undone on the disk.
func TestAChangeTheCatalogRefusesIsUndoneOnTheDisk(t *testing.T) {
	f := newFilesFixture(t)
	folder := f.project()["项目"]
	item := f.remove(f.upload("", "旧.txt", "old").ID)
	before := filesBelow(t, f.volume, "")
	f.must(errOf(f.db.Exec("CREATE TRIGGER refuse BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'refused'); END")))
	for what, run := range map[string]func() error{
		"a move":          func() error { return f.tryMove(folder, "", "", "工程") },
		"a deletion":      func() error { return errOf(f.service.DeleteByID(f.ctx, f.alice, folder)) },
		"a restored item": func() error { return f.tryRestore(item.ID, "", "", files.ConflictAsk) },
	} {
		if err := run(); err == nil {
			t.Errorf("%s: the refusal was not reported", what)
		}
		f.equal("the volume after "+what, filesBelow(t, f.volume, ""), before)
	}
}

// An operation that is refused says why and changes nothing.
func TestRefusedOperationsChangeNothing(t *testing.T) {
	f := newFilesFixture(t)
	ids := f.project()
	folder, file := ids["项目"], ids["项目/计划.txt"]
	deleted := f.remove(f.upload("", "旧.txt", "old").ID).ID
	deletedFolder := f.remove(f.mkdir("", "旧").ID).ID
	bob := f.member("bob")
	bobs := findPrivateSpace(t, mustSpaces(t, f.users, bob)).ID
	theirs, err := f.service.Upload(f.ctx, bob, bobs, "", "私人.txt", strings.NewReader("private"))
	f.must(err)
	bobsItem, err := f.service.Upload(f.ctx, bob, bobs, "", "删除.txt", strings.NewReader("private"))
	f.must(err)
	trashed, err := f.service.DeleteByID(f.ctx, bob, bobsItem.ID)
	f.must(err)
	// Another client just saved these: no listing has seen them yet.
	f.smb("刚到.txt", "just arrived")
	f.smb("项目/刚到.txt", "just arrived")

	folders := func(space, folder string) error { return errOf(f.service.Folders(f.ctx, f.alice, space, folder)) }
	open := func(id string) error { return errOf(f.service.OpenContent(f.ctx, f.alice, id)) }
	remove := func(space, id string) error { return errOf(f.service.Delete(f.ctx, f.alice, space, id)) }
	removeByID := func(id string) error { return errOf(f.service.DeleteByID(f.ctx, f.alice, id)) }
	purge := func(item string) error { return f.service.Purge(f.ctx, f.alice, item) }
	mine, ask, x := f.space.ID, files.ConflictAsk, strings.NewReader("x")
	const unknown = "file:unknown"
	for _, refusal := range []struct {
		what string
		want error
		run  func() error
	}{
		{"a folder at the name of a new file", files.ErrConflict, func() error { return f.tryMkdir(mine, "", "刚到.txt") }},
		{"an upload over a new file", files.ErrConflict, func() error { return f.tryUpload(mine, "", "刚到.txt", x) }},
		{"a resumable upload over a new file", files.ErrConflict, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: mine, Name: "刚到.txt", Conflict: ask})
		}},
		{"a move over a new file", files.ErrConflict, func() error { return f.tryMove(file, "", folder, "刚到.txt") }},
		{"a copy over a new file", files.ErrConflict, func() error { return f.tryCopy(file, "", "", "刚到.txt") }},
		{"restoring over a new file", files.ErrConflict, func() error { return f.tryRestore(deleted, "", "刚到.txt", ask) }},

		{"a folder moved into itself", files.ErrConflict, func() error { return f.tryMove(folder, "", ids["项目/资料"], "") }},
		{"a folder copied into itself", files.ErrConflict, func() error { return f.tryCopy(folder, "", ids["项目/资料"], "") }},
		{"an upload whose connection breaks", io.ErrUnexpectedEOF, func() error { return f.tryUpload(mine, "", "新.txt", brokenBody("part")) }},

		{"opening an unknown file", files.ErrNotFound, func() error { return open(unknown) }},
		{"deleting an unknown file", files.ErrNotFound, func() error { return remove(mine, unknown) }},
		{"deleting an unknown file by its ID", files.ErrNotFound, func() error { return removeByID(unknown) }},
		{"deleting a file of another space", files.ErrNotFound, func() error { return remove(sharedSpace, file) }},
		{"moving an unknown file", files.ErrNotFound, func() error { return f.tryMove(unknown, "", "", "a") }},
		{"copying an unknown file", files.ErrNotFound, func() error { return f.tryCopy(unknown, "", "", "a") }},
		{"moving to an unknown folder", files.ErrNotFound, func() error { return f.tryMove(file, "", unknown, "") }},
		{"copying to an unknown folder", files.ErrNotFound, func() error { return f.tryCopy(file, "", unknown, "") }},
		{"a folder in an unknown folder", files.ErrNotFound, func() error { return f.tryMkdir(mine, unknown, "a") }},
		{"an upload to an unknown folder", files.ErrNotFound, func() error { return f.tryUpload(mine, unknown, "a", x) }},
		{"a resumable upload to an unknown folder", files.ErrNotFound, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: mine, ParentID: unknown, Name: "a", Conflict: ask})
		}},
		{"restoring an unknown item", files.ErrNotFound, func() error { return f.tryRestore(unknown, "", "", ask) }},
		{"restoring to an unknown folder", files.ErrNotFound, func() error { return f.tryRestore(deleted, unknown, "", ask) }},
		{"purging an unknown item", files.ErrNotFound, func() error { return purge(unknown) }},
		{"the folders of an unknown folder", files.ErrNotFound, func() error { return folders(mine, unknown) }},

		{"a file opened as a folder", files.ErrNotFound, func() error { return folders(mine, file) }},
		{"an upload into a file", files.ErrNotFound, func() error { return f.tryUpload(mine, file, "a", x) }},
		{"a move into a file", files.ErrNotFound, func() error { return f.tryMove(ids["项目/资料"], "", file, "") }},
		{"a folder opened as a file", files.ErrUnsupportedType, func() error { return open(folder) }},
		{"restoring a folder in place of an item", files.ErrUnsupportedType, func() error { return f.tryRestore(deletedFolder, "", "", files.ConflictReplace) }},
		{"restoring with an unknown policy", files.ErrInvalidName, func() error { return f.tryRestore(deleted, "", "", "overwrite") }},
		{"an upload with an unknown policy", files.ErrInvalidUpload, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: mine, Name: "a", Conflict: "overwrite"})
		}},
		{"an upload of no size", files.ErrInvalidUpload, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: mine, Name: "a", Size: -1, Conflict: ask})
		}},
		{"an upload below 33 folders", files.ErrInvalidUpload, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: mine, Directories: slices.Repeat([]string{"d"}, 33), Name: "a", Conflict: ask})
		}},

		{"the folders of Bob's space", files.ErrForbidden, func() error { return folders(bobs, "") }},
		{"opening Bob's file", files.ErrForbidden, func() error { return open(theirs.ID) }},
		{"a folder in Bob's space", files.ErrForbidden, func() error { return f.tryMkdir(bobs, "", "a") }},
		{"an upload to Bob's space", files.ErrForbidden, func() error { return f.tryUpload(bobs, "", "a", x) }},
		{"a resumable upload to Bob's space", files.ErrForbidden, func() error {
			return f.tryBegin(files.UploadRequest{SpaceID: bobs, Name: "a", Conflict: ask})
		}},
		{"moving Bob's file", files.ErrForbidden, func() error { return f.tryMove(theirs.ID, mine, "", "") }},
		{"copying Bob's file", files.ErrForbidden, func() error { return f.tryCopy(theirs.ID, mine, "", "") }},
		{"moving a file to Bob", files.ErrForbidden, func() error { return f.tryMove(file, bobs, "", "") }},
		{"copying a file to Bob", files.ErrForbidden, func() error { return f.tryCopy(file, bobs, "", "") }},
		{"deleting Bob's file", files.ErrForbidden, func() error { return remove(bobs, theirs.ID) }},
		{"deleting Bob's file by its ID", files.ErrForbidden, func() error { return removeByID(theirs.ID) }},
		{"restoring Bob's file", files.ErrForbidden, func() error { return f.tryRestore(trashed.ID, "", "", ask) }},
		{"purging Bob's file", files.ErrForbidden, func() error { return purge(trashed.ID) }},
	} {
		f.refused(refusal.what, refusal.want, refusal.run)
	}

	f.service, f.fs.FileSystem = f.open(true), hugeFiles{f.fs.FileSystem}
	f.refused("an upload larger than the disk", files.ErrInsufficientSpace, func() error {
		return f.tryBegin(files.UploadRequest{SpaceID: mine, Name: "a", Size: 1 << 60, Conflict: ask})
	})
	f.refused("a copy larger than the disk", files.ErrInsufficientSpace, func() error { return f.tryCopy(file, "", "", "a") })
	f.refused("a move to another space larger than the disk", files.ErrInsufficientSpace, func() error { return f.tryMove(file, sharedSpace, "", "") })
	f.refused("moving a file to where it is", nil, func() error { return f.tryMove(file, "", folder, "计划.txt") })
}
