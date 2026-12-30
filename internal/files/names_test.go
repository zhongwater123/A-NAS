package files_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// naming is an operation that gives an item in Alice's space a name.
type naming struct {
	what string
	run  func(name string) error
}

// namings are the operations that give an item a name the user chose, each
// with an item of its own.
func (f *filesFixture) namings() []naming {
	f.t.Helper()
	folder := f.mkdir("", "folder")
	file := f.upload(folder.ID, "file.txt", "file")
	deleted := f.remove(f.upload("", "deleted.txt", "deleted").ID)
	f.ids("") // the time the file gave its folder
	begin := func(request files.UploadRequest) error {
		request.SpaceID, request.Size, request.Conflict = f.space.ID, 1, files.ConflictAsk
		return f.tryBegin(request)
	}
	return []naming{
		{"a new folder", func(name string) error { return f.tryMkdir(f.space.ID, "", name) }},
		{"an upload", func(name string) error { return f.tryUpload(f.space.ID, "", name, strings.NewReader("x")) }},
		{"a resumable upload", func(name string) error { return begin(files.UploadRequest{Name: name}) }},
		{"a move", func(name string) error { return f.tryMove(file.ID, "", "", name) }},
		{"a copy", func(name string) error { return f.tryCopy(file.ID, "", "", name) }},
		{"a restored item", func(name string) error { return f.tryRestore(deleted.ID, "", name, files.ConflictAsk) }},
		{"a folder of an upload", func(name string) error {
			return begin(files.UploadRequest{Directories: []string{"folder", name}, Name: "a.txt"})
		}},
	}
}

// New names must fit the file system and work over SMB on Windows and
// macOS; the errors say which rule a name broke.
func TestNewNamesFitTheFileSystemAndSMBClients(t *testing.T) {
	f := newFilesFixture(t)
	mkdir := func(name string) error { return f.tryMkdir(f.space.ID, "", name) }
	for want, names := range map[error][]string{
		files.ErrNameTooLong: {strings.Repeat("长", 85) + "a"},
		files.ErrNameNotPortable: {
			"a\tb", "line\nbreak", "delete\x7f", "a:b", "a*b", "what?", `say "hi"`, "<x", "x>", "a|b", "raw\xff",
			"CON", "con.txt", "CON .txt", "prn", "aux", "NUL.tar.gz", "COM1", "Lpt9", "ends with a dot.", "ends with a space ",
		},
		files.ErrInvalidName: {"", " ", ".", "..", "a/b", `a\b`, "a\x00b", ".a-nas-trash"},
	} {
		for _, name := range names {
			f.refused(name, want, func() error { return mkdir(name) })
			if err := mkdir(name); !errors.Is(err, files.ErrInvalidName) {
				t.Errorf("%q: error = %v, want an ErrInvalidName", name, err)
			}
		}
	}
	for _, name := range []string{strings.Repeat("长", 85), "CONSOLE", "con-notes", "COM0", "a.b.c", ".hidden", " leading space", "résumé", "照片 😀"} {
		if err := mkdir(name); err != nil {
			t.Errorf("%q: error = %v", name, err)
		}
	}
	for _, operation := range f.namings() {
		for name, want := range map[string]error{
			strings.Repeat("a", 256): files.ErrNameTooLong, "a:b": files.ErrNameNotPortable, ".a-nas-trash": files.ErrInvalidName,
		} {
			f.refused(operation.what, want, func() error { return operation.run(name) })
		}
	}
}

// Names that differ only in letter case are one name to SMB clients.
func TestNamesThatDifferOnlyInCaseAreTaken(t *testing.T) {
	f := newFilesFixture(t)
	taken := f.mkdir("", "Dup")
	for _, operation := range f.namings() {
		if operation.what != "a folder of an upload" {
			f.refused(operation.what, files.ErrConflict, func() error { return operation.run("dup") })
		}
	}
	// An item may change its own case, but have no copy beside it that differs
	// in nothing else.
	f.refused("a copy beside the original", files.ErrConflict, func() error { return f.tryCopy(taken.ID, "", "", "dUP") })
	renamed, err := f.service.Move(f.ctx, f.alice, taken.ID, "", "", "DUP")
	f.must(err)
	f.equal("the renamed folder", []string{renamed.ID, renamed.Name}, []string{taken.ID, "DUP"})
	// A folder upload goes into the folder of the other case.
	inside := f.send(files.UploadRequest{Directories: []string{"dup"}, Name: "inside.txt"}, "x")
	f.equal("the folder of an upload to dup", inside.Entry.ParentID, taken.ID)
	// Keeping both skips numbered names taken in another case.
	f.upload("", "Report.txt", "1")
	f.upload("", "report (1).TXT", "2")
	kept := f.send(files.UploadRequest{Name: "report.txt", Conflict: files.ConflictRename}, "3")
	f.equal("the name of the third report", kept.Entry.Name, "report (2).txt")

	// The letters of every language count, and so do the few whose other
	// case is outside ASCII.
	for _, pair := range []struct {
		there, wanted string
		free          bool
	}{
		{"IMG_1.JPG", "img_1.jpg", false},
		{"IMG_10.JPG", "img_1.jpg", true},
		{"Étagère", "étagère", false},
		{"\u212aeep", "keep", false}, // the Kelvin sign
		{"KITE", "\u212aite", false},
		{"\u017fand", "sand", false}, // the long s
	} {
		folder := f.mkdir("", "for "+pair.wanted+" beside "+pair.there)
		f.mkdir(folder.ID, pair.there)
		_, err := f.service.CreateDirectory(f.ctx, f.alice, f.space.ID, folder.ID, pair.wanted)
		if free := err == nil; free != pair.free || (!free && !errors.Is(err, files.ErrConflict)) {
			t.Errorf("%q beside %q: error = %v, want it free: %t", pair.wanted, pair.there, err, pair.free)
		}
	}
	// A name in another folder or in the recycle bin takes nothing.
	f.mkdir("", "img_1.jpg")
	f.remove(taken.ID)
	f.mkdir("", "dup")
}

// An item that already has a name the rules refuse, for example one made
// over SMB on Linux, keeps it when it moves or comes back from the trash.
func TestExistingNamesAreKept(t *testing.T) {
	f := newFilesFixture(t)
	f.smb("notes:old.txt", "legacy")
	f.smb("archive/a.txt", "a")
	f.smb("taken/NOTES:OLD.txt", "other")
	ids := f.tree("")
	legacy := ids["notes:old.txt"]
	move := func(parentID, name string) error { return f.tryMove(legacy, "", parentID, name) }
	f.refused("another name the rules refuse", files.ErrNameNotPortable, func() error { return move("", "notes:new.txt") })
	f.refused("a folder where the name is taken", files.ErrConflict, func() error { return move(ids["taken"], "") })
	f.must(move(ids["archive"], ""))
	f.restore(f.remove(legacy), files.ConflictAsk)
	f.must(f.tryCopy(legacy, "", "", ""))
	f.holds(map[string]string{
		"archive": "/", "archive/a.txt": "a", "archive/notes:old.txt": "legacy",
		"taken": "/", "taken/NOTES:OLD.txt": "other", "notes:old.txt": "legacy",
	})
}

// Keeping both trims a long name so the number still fits.
func TestNumberedCopiesOfLongNamesFit(t *testing.T) {
	f := newFilesFixture(t)
	name := strings.Repeat("长", 83) + ".txt" // 253 bytes
	f.upload("", name, "1")
	kept := f.send(files.UploadRequest{Name: name, Conflict: files.ConflictRename}, "2")
	f.equal("the kept name", kept.Entry.Name, strings.Repeat("长", 82)+" (1).txt")
}
