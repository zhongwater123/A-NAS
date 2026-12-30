package files_test

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// A selection to share holds each item once, whatever else holds it, with
// all of its folders, empty ones too. Only its owner can make one.
func TestShareSelectionDeduplicatesDescendantsAndKeepsEmptyDirectories(t *testing.T) {
	f := newFilesFixture(t)
	photos := f.mkdir("", "photos")
	empty := f.mkdir(photos.ID, "empty")
	hello := f.upload(photos.ID, "hello.txt", "hello")
	twin := f.uploadTo(sharedSpace, "", "Photos", "a file of that name")
	share := func(ids ...string) ([]files.ShareSource, error) { return f.service.ShareSelection(f.ctx, f.alice, ids) }
	selection, err := share(hello.ID, photos.ID, empty.ID, photos.ID, twin.ID)
	f.must(err)
	got := map[string]string{}
	versions := map[string]bool{}
	for _, source := range selection {
		got[source.Path] = source.ID
		versions[source.Version] = true
	}
	f.equal("the selection", got, map[string]string{
		"photos": photos.ID, "photos/empty": empty.ID, "photos/hello.txt": hello.ID, "Photos (1)": twin.ID,
	})
	f.equal("the number of items and of their versions", []int{len(selection), len(versions)}, []int{4, 4})
	content, err := f.service.OpenShareContent(f.ctx, f.alice, hello.ID)
	f.must(err)
	data, err := io.ReadAll(content.Reader)
	f.must(err)
	_ = content.Reader.Close()
	f.equal("the shared content", string(data), "hello")

	stranger := f.member("stranger")
	if _, err := f.service.ShareSelection(f.ctx, stranger, []string{hello.ID}); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("a stranger sharing the file: error = %v, want ErrNotFound", err)
	}
	if _, err := f.service.OpenShareContent(f.ctx, stranger, hello.ID); !errors.Is(err, files.ErrNotFound) {
		t.Errorf("a stranger opening the file: error = %v, want ErrNotFound", err)
	}
	// The version tells that a file changed.
	f.smb("photos/hello.txt", "hello again")
	changed, err := share(hello.ID)
	f.must(err)
	if versions[changed[0].Version] {
		t.Errorf("the changed file still has the version %s", changed[0].Version)
	}
	// A folder that SMB replaced with a file is not shared as an empty one.
	f.must(os.Remove(filepath.Join(f.root, "photos", "empty")))
	f.smb("photos/empty", "replacement")
	for what, ids := range map[string][]string{
		"nothing":                     nil,
		"1001 items":                  slices.Repeat([]string{hello.ID}, 1001),
		"a folder that became a file": {empty.ID},
	} {
		if selection, err := share(ids...); !errors.Is(err, files.ErrInvalidSelection) || selection != nil {
			t.Errorf("sharing %s = %v, %v; want ErrInvalidSelection", what, selection, err)
		}
	}
	if _, err := share(slices.Repeat([]string{hello.ID}, 1000)...); err != nil {
		t.Errorf("sharing 1000 items: %v", err)
	}
}

// A share holds a whole folder or fails: the scan does not stop early.
func TestStrictShareScanBoundsDirectoryEnumeration(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a", "b", "c"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for limit, want := range map[int]error{2: files.ErrInvalidSelection, 3: nil} {
		got, err := files.NewRootFileSystem(root, true).Scan(t.Context(), root, files.ScanSkip{Strict: true, Limit: limit})
		if !errors.Is(err, want) || err == nil && len(got) != 3 {
			t.Errorf("three files with a limit of %d = %v, %v; want %v", limit, got, err, want)
		}
	}
}
