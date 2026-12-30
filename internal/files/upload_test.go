package files_test

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// brokenBody is a request body whose connection drops with its last bytes.
type brokenBody string

func (b brokenBody) Read(buffer []byte) (int, error) { return copy(buffer, b), io.ErrUnexpectedEOF }

// The bytes of an upload arrive in parts, each of which continues where the
// upload stands, whatever happened to the one before.
func TestUploadInPartsResumesFromItsOffset(t *testing.T) {
	f := newFilesFixture(t)
	content := strings.Repeat("0123456", 1<<18) // more than is read at once
	size := int64(len(content))
	upload, err := f.service.BeginUpload(f.ctx, f.alice, files.UploadRequest{SpaceID: f.space.ID, Name: "报告.txt", Size: size, Conflict: files.ConflictAsk})
	f.must(err)
	canceled, cancel := context.WithCancel(f.ctx)
	cancel()
	rest := strings.NewReader(content[5:] + "more")
	for _, part := range []struct {
		name            string
		ctx             context.Context
		offset, written int64
		body            io.Reader
		want            error
	}{
		{"a part whose connection drops", f.ctx, 0, 5, brokenBody(content[:5]), io.ErrUnexpectedEOF},
		{"a part that starts again", f.ctx, 0, 0, rest, files.ErrUploadOffset},
		{"a canceled part", canceled, 5, 0, rest, context.Canceled},
		{"the rest", f.ctx, 5, size - 5, rest, nil},
		{"a part after the last byte", f.ctx, size, 0, rest, nil},
	} {
		if upload.Offset() < size {
			if _, err := f.service.CommitUpload(f.ctx, f.alice, upload); !errors.Is(err, files.ErrUploadIncomplete) {
				t.Errorf("CommitUpload() before %s: error = %v, want ErrUploadIncomplete", part.name, err)
			}
		}
		before := upload.Offset()
		written, err := f.service.WriteUpload(part.ctx, upload, part.offset, part.body)
		if written != part.written || !errors.Is(err, part.want) || upload.Offset() != before+written {
			t.Errorf("%s: wrote %d of %d, %v, and stands at %d; want %v", part.name, written, part.written, err, upload.Offset(), part.want)
		}
	}
	f.equal("the bytes past the declared size left unread", rest.Len(), len("more"))
	f.equal("the listing before the commit", f.ids(""), map[string]string{})
	saved := f.commit(upload)
	if saved.Entry.SizeBytes != size || f.content(saved.Entry.ID) != content {
		t.Errorf("the saved file = %+v, or its content, is not what was sent", saved.Entry)
	}
	aborted := f.begin(files.UploadRequest{Name: "撤销.txt"}, "x")
	f.must(f.service.AbortUpload(f.ctx, f.alice, aborted))
	f.equal("the number of files", len(f.onDisk(f.root)), 1)
	for _, ended := range []*files.PendingUpload{upload, aborted} {
		_, writeErr := f.service.WriteUpload(f.ctx, ended, ended.Offset(), rest)
		_, commitErr := f.service.CommitUpload(f.ctx, f.alice, ended)
		if !errors.Is(writeErr, files.ErrUploadIncomplete) || !errors.Is(commitErr, files.ErrUploadIncomplete) {
			t.Errorf("%s: writing and saving after the end = %v, %v; want ErrUploadIncomplete", ended.Name, writeErr, commitErr)
		}
	}
}

// The user is asked about a taken name before any byte is sent. A name taken
// while the bytes arrive keeps both instead of failing the finished upload.
func TestUploadConflictPolicies(t *testing.T) {
	f := newFilesFixture(t)
	f.upload("", "photo.jpg", "first")
	kept := f.send(files.UploadRequest{Name: "photo.jpg", Conflict: files.ConflictRename}, "second")
	f.equal("the name when both are kept", kept.Entry.Name, "photo (1).jpg")
	late := f.begin(files.UploadRequest{Name: "notes.txt"}, "mine")
	f.upload("", "notes.txt", "else")
	if saved := f.commit(late); saved.Replaced || saved.Entry.Name != "notes (1).txt" {
		t.Errorf("CommitUpload() with the name taken meanwhile = %+v, want notes (1).txt", saved)
	}
	f.holds(map[string]string{"photo.jpg": "first", "photo (1).jpg": "second", "notes.txt": "else", "notes (1).txt": "mine"})
}

func TestFolderUploadCreatesAndReusesFolders(t *testing.T) {
	f := newFilesFixture(t)
	trip := f.mkdir("", "旅行").ID
	first := f.send(files.UploadRequest{Directories: []string{"旅行", "2026"}, Name: "a.jpg"}, "a").Entry
	second := f.send(files.UploadRequest{ParentID: trip, Directories: []string{"2026"}, Name: "b.jpg"}, "b").Entry
	f.equal("the folder of the second file", second.ParentID, first.ParentID)
	folders, err := f.service.Folders(f.ctx, f.alice, f.space.ID, first.ParentID)
	f.must(err)
	f.equal("the folders of the upload", folders, []files.Folder{{ID: trip, Name: "旅行"}, {ID: first.ParentID, Name: "2026"}})
	f.refused("a folder whose name a file has", files.ErrFolderBlocked, func() error {
		return f.tryBegin(files.UploadRequest{
			SpaceID: f.space.ID, ParentID: first.ParentID, Directories: []string{"a.jpg"}, Name: "c.jpg", Conflict: files.ConflictAsk,
		})
	})
	f.holds(map[string]string{"旅行": "/", "旅行/2026": "/", "旅行/2026/a.jpg": "a", "旅行/2026/b.jpg": "b"})
}

func TestUploadFollowsItsFolderWhenItMoves(t *testing.T) {
	f := newFilesFixture(t)
	want := map[string]string{}
	for to, move := range map[string]func(id string){
		"经网页": func(id string) {
			f.must(f.tryMove(id, "", "", "经网页"))
		},
		"经 SMB": func(string) { f.smbRename("收件箱", "经 SMB") },
	} {
		folder := f.mkdir("", "收件箱").ID
		upload := f.begin(files.UploadRequest{ParentID: folder, Name: "movie.mkv"}, "data")
		move(folder)
		f.equal("the folder of the saved file", f.commit(upload).Entry.ParentID, folder)
		want[to], want[to+"/movie.mkv"] = "/", "data"
	}
	f.holds(want)
	gone := f.mkdir("", "临时").ID
	orphan := f.begin(files.UploadRequest{ParentID: gone, Name: "x.bin"}, "x")
	f.remove(gone)
	if _, err := f.service.CommitUpload(f.ctx, f.alice, orphan); !errors.Is(err, files.ErrNotFound) || orphan.Retryable(err) {
		t.Errorf("CommitUpload() to a deleted folder = %v, retryable %t; want ErrNotFound", err, orphan.Retryable(err))
	}
	f.holds(want)
}

// Uploads and copies first write under a hidden name, which no listing
// shows. Reconciliation removes what a restart left behind (#162), not what
// is in use or was only just made.
func TestReconciliationRemovesOnlyUnheldTemporaries(t *testing.T) {
	f := newFilesFixture(t)
	album := f.mkdir("", "相册")
	photo := f.upload(album.ID, "a.jpg", "a")
	f.begin(files.UploadRequest{Name: "big.iso"}, "held")
	for path := range f.onDisk(f.root) {
		if strings.HasPrefix(path, ".a-nas-upload-") {
			old := f.clock.Now().Add(-time.Hour)
			f.must(os.Chtimes(filepath.Join(f.root, path), old, old))
		}
	}
	for age, name := range map[time.Duration]string{9 * time.Minute: ".a-nas-upload-fresh", 11 * time.Minute: ".a-nas-upload-stale"} {
		f.smb(name, name)
		made := f.clock.Now().Add(-age)
		f.must(os.Chtimes(filepath.Join(f.root, name), made, made))
	}
	f.smb(".a-nas-copy-stale/a.jpg", "stale")
	left := func() []string {
		t.Helper()
		listed := f.tree("")
		var left []string
		for path, content := range f.onDisk(f.root) {
			if strings.HasPrefix(filepath.Base(path), ".") {
				left = append(left, content)
				if listed[path] != "" {
					t.Errorf("%s is listed", path)
				}
			}
		}
		slices.Sort(left)
		return left
	}
	var copying []string
	f.fs.onCreate(func(string) { copying = left() })
	f.must(f.tryCopy(photo.ID, "", album.ID, "副本.jpg"))
	f.fs.onCreate(func(string) { f.smb("重名.jpg", "taken") })
	if _, err := f.service.Copy(f.ctx, f.alice, photo.ID, "", "", "重名.jpg"); !errors.Is(err, files.ErrConflict) {
		t.Errorf("Copy() with the name taken meanwhile: error = %v, want ErrConflict", err)
	}
	for path := range f.onDisk(f.root) {
		if strings.Contains(path, ".a-nas-copy-") {
			t.Errorf("the refused copy left %s", path)
		}
	}
	f.equal("the temporaries during a copy", copying, []string{".a-nas-upload-fresh", "a", "held"})
	f.equal("the temporaries after copies", left(), []string{".a-nas-upload-fresh", "held"})
	f.service = f.open(false)
	f.equal("the temporaries after a restart", left(), []string{".a-nas-upload-fresh"})
}

// An archive holds each selected item under its own name, folders with all
// they hold, and says which of them it could not read.
func TestArchiveItemsListSelectionsOfOneSpace(t *testing.T) {
	f := newFilesFixture(t)
	f.project()
	f.smb("说明.txt", "note")
	f.smb("其他/说明.txt", "other")
	f.must(os.Symlink("计划.txt", filepath.Join(f.root, "项目", "链接")))
	ids := f.tree("")
	f.begin(files.UploadRequest{ParentID: ids["项目"], Name: "未完成.jpg"}, "unfinished")
	f.fs.onScan(filepath.Join(f.root, "项目"), func(found []files.ScanEntry) []files.ScanEntry {
		for index := range found {
			found[index].Unlisted = found[index].Path == "资料"
		}
		return found
	})
	archive := func(ids ...string) ([]files.ArchiveItem, error) { return f.service.ArchiveItems(f.ctx, f.alice, ids) }
	items, err := archive(ids["项目"], ids["说明.txt"], ids["其他/说明.txt"])
	f.must(err)
	type archived struct {
		path, content string
		size          int64
		unlisted      bool
	}
	var got []archived
	sources := []string{"项目", "项目/计划.txt", "项目/资料", "项目/资料/预算.txt", "说明.txt", "其他/说明.txt"}
	if len(items) != len(sources) {
		t.Fatalf("the archive holds %+v, want %v", items, sources)
	}
	for index, item := range items {
		listed := archived{path: item.Path, size: item.Size, unlisted: item.Unlisted}
		file, err := f.service.OpenArchiveItem(f.ctx, item)
		if errors.Is(err, files.ErrUnsupportedType) && item.Kind == files.EntryKindDirectory {
			listed.content = "/"
		} else {
			f.must(err)
			content, err := io.ReadAll(file)
			f.must(err)
			_ = file.Close()
			listed.content = string(content)
		}
		if info, err := os.Stat(filepath.Join(f.root, sources[index])); err != nil || !item.ModTime.Equal(info.ModTime()) {
			t.Errorf("%s has the time %s, want that of %s", item.Path, item.ModTime, sources[index])
		}
		got = append(got, listed)
	}
	f.equal("the archive", got, []archived{
		{"项目", "/", 0, false}, {"项目/计划.txt", "plan", 4, false}, {"项目/资料", "/", 0, true}, {"项目/资料/预算.txt", "budget", 6, false},
		{"说明.txt", "note", 4, false}, {"说明 (1).txt", "other", 5, false},
	})

	shared := f.uploadTo(sharedSpace, "", "共享.txt", "shared")
	for _, test := range []struct {
		what string
		ids  []string
		want error
	}{
		{"nothing", nil, files.ErrInvalidSelection},
		{"1000 items", slices.Repeat([]string{shared.ID}, 1000), nil},
		{"1001 items", slices.Repeat([]string{shared.ID}, 1001), files.ErrInvalidSelection},
		{"an unknown item", []string{"file:unknown"}, files.ErrNotFound},
		{"items of two spaces", []string{shared.ID, ids["说明.txt"]}, files.ErrNotFound},
	} {
		if items, err := archive(test.ids...); !errors.Is(err, test.want) || (err != nil && items != nil) {
			t.Errorf("an archive of %s: %d items, error = %v, want %v", test.what, len(items), err, test.want)
		}
	}
	if _, err := f.service.ArchiveItems(f.ctx, f.member("bob"), []string{ids["说明.txt"]}); !errors.Is(err, files.ErrForbidden) {
		t.Errorf("an archive of Alice's file for Bob: error = %v, want ErrForbidden", err)
	}
}

// A part is checked against the volume before it is written: without its
// disk the volume's folder would be one of the system disk.
func TestAPartIsNotWrittenWithoutTheVolume(t *testing.T) {
	f := newFilesFixture(t)
	upload, err := f.service.BeginUpload(f.ctx, f.alice, files.UploadRequest{SpaceID: f.space.ID, Name: "a.txt", Size: 5, Conflict: files.ConflictAsk})
	f.must(err)
	f.must(os.Rename(f.volume, f.volume+"-away"))
	written, err := f.open(true).WriteUpload(f.ctx, upload, 0, strings.NewReader("hello"))
	if written != 0 || upload.Offset() != 0 || !errors.Is(err, files.ErrVolumeUnavailable) || !upload.Retryable(err) {
		t.Errorf("WriteUpload() without the volume = %d, %v, at %d", written, err, upload.Offset())
	}
	if _, err := os.Lstat(f.volume); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the volume's folder: %v, want it not made", err)
	}
	f.must(os.Rename(f.volume+"-away", f.volume))
	for _, content := range f.onDisk(f.root) {
		f.equal("the temporary", content, "")
	}
}
