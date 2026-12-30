package photos_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func TestImportPersistsOriginalAcrossRestart(t *testing.T) {
	ctx := context.Background()
	c := newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service := openService(t, root, c.Now)
	private, shared := libraries(t, service, alice)
	original := jpegBytes(t)

	asset := importPhoto(t, service, alice, private.ID, "", "  IMG_0001.JPG ", original)
	want := photos.Asset{
		ID: asset.ID, LibraryID: private.ID, Name: "IMG_0001.JPG", MediaType: "image/jpeg", SizeBytes: int64(len(original)),
		UploadedBy: alice.UserID, ImportedAt: c.Now(), Width: 8, Height: 8, Thumbnail: photos.ThumbnailPending, Duplicate: photos.DuplicateNone,
	}
	if !strings.HasPrefix(asset.ID, "photo:") || !reflect.DeepEqual(asset, want) {
		t.Fatalf("Import() = %+v, want %+v", asset, want)
	}
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	reopened := openService(t, root, c.Now)
	reopenedPrivate, reopenedShared := libraries(t, reopened, alice)
	if reopenedPrivate.ID != private.ID || reopenedShared.ID != shared.ID {
		t.Fatalf("library IDs changed across restart")
	}
	if got, err := reopened.Get(ctx, alice, asset.ID); err != nil || !reflect.DeepEqual(got, asset) {
		t.Fatalf("Get() = %+v, %v; want %+v", got, err, asset)
	}
	content, err := reopened.Open(ctx, alice, asset.ID)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer func() { _ = content.Reader.Close() }()
	stored, err := io.ReadAll(content.Reader)
	if err != nil || !bytes.Equal(stored, original) || content.MediaType != asset.MediaType || content.Name != asset.Name || content.SizeBytes != asset.SizeBytes {
		t.Fatalf("Open() = %+v with other bytes, %v", content, err)
	}
	if _, err := content.Reader.Write([]byte("x")); err == nil {
		t.Fatalf("original was opened writable")
	}
}

// pngHeader returns a PNG signature and IHDR chunk declaring the given size;
// nothing after the header is needed to read the image configuration.
func pngHeader(width, height uint32) []byte {
	header := append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"), make([]byte, 13)...)
	binary.BigEndian.PutUint32(header[16:], width)
	binary.BigEndian.PutUint32(header[20:], height)
	header[24], header[25] = 8, 2 // 8-bit RGB
	return binary.BigEndian.AppendUint32(header, crc32.ChecksumIEEE(header[12:]))
}

func TestImportRefusesWhatItCannotKeepAndStoresNothing(t *testing.T) {
	const limit = 4096
	root := newCatalogRoot(t)
	service := openPhotos(t, root, photos.Options{DisableCapacityReserve: true, MaxImportBytes: limit})
	private, _ := libraries(t, service, alice)
	upload := func(name string, content []byte) error {
		return photoErr(service.Import(context.Background(), alice, photos.ImportRequest{LibraryID: private.ID, Name: name, Content: bytes.NewReader(content)}))
	}
	atLimit := append(encodePNG(9), make([]byte, limit-len(encodePNG(9)))...)

	for name, tc := range map[string]struct {
		content []byte
		want    error
	}{
		"empty":                        {nil, photos.ErrUnsupportedType},
		"text":                         {[]byte("hello, this is not a photo"), photos.ErrUnsupportedType},
		"gif":                          {[]byte("GIF89a\x01\x00\x01\x00\x00\x00\x00;"), photos.ErrUnsupportedType},
		"garbage after a signature":    {append([]byte{0xff, 0xd8, 0xff}, bytes.Repeat([]byte{0x42}, 64)...), photos.ErrUnsupportedType},
		"more pixels than are safe":    {pngHeader(9000, 9000), photos.ErrTooLarge},
		"one byte over the size limit": {append(atLimit, 0), photos.ErrTooLarge},
	} {
		if err := upload("upload.png", tc.content); !errors.Is(err, tc.want) {
			t.Errorf("%s: Import() = %v, want %v", name, err, tc.want)
		}
	}
	for _, name := range []string{"", "   ", ".", "..", ".hidden.png", "a/b.png", `a\b.png`, "tab\tname.png", "bad\xffname.png", strings.Repeat("x", 256)} {
		if err := upload(name, encodePNG(1)); !errors.Is(err, photos.ErrInvalidName) {
			t.Errorf("Import(name %q) = %v, want ErrInvalidName", name, err)
		}
	}
	nothingStored(t, root)
	if err := upload(strings.Repeat("x", 255), atLimit); err != nil {
		t.Errorf("Import() of the longest name and the largest file = %v", err)
	}
}

func TestIdenticalImportsShareOneOriginalAndFormADuplicateSet(t *testing.T) {
	ctx := context.Background()
	service, c, root := newService(t)
	private, shared := libraries(t, service, alice)
	same := encodePNG(7)
	first := importPhoto(t, service, alice, private.ID, "", "a.png", same)
	c.Advance(time.Second)
	second := importPhoto(t, service, alice, private.ID, "", "b.png", same)
	other := importPhoto(t, service, alice, private.ID, "", "c.png", encodePNG(8))
	inShared := importPhoto(t, service, bob, shared.ID, "", "a.png", same)
	if files := objectFiles(t, root); len(files) != 2 || first.ID == second.ID {
		t.Fatalf("%s and %s share %d original files; want two photos and one file per distinct original", first.ID, second.ID, len(files))
	}
	roles := func(want ...photos.DuplicateRole) {
		t.Helper()
		var got []photos.DuplicateRole
		for _, asset := range []photos.Asset{first, second, other, inShared} {
			got = append(got, details(t, service, alice, asset.ID).Duplicate)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("duplicate roles = %q, want %q", got, want)
		}
	}
	// Duplicate sets never span libraries.
	roles(photos.DuplicateFirst, photos.DuplicateRepeated, photos.DuplicateNone, photos.DuplicateNone)
	if _, err := service.Trash(ctx, alice, first.ID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	roles(photos.DuplicateNone, photos.DuplicateNone, photos.DuplicateNone, photos.DuplicateNone)
}

func TestDirectoryListingPagesByName(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	directory := func(parentID, name string) string {
		t.Helper()
		created, err := service.CreateDirectory(ctx, alice, private.ID, parentID, name)
		if err != nil {
			t.Fatalf("CreateDirectory() error = %v", err)
		}
		return created.ID
	}
	album := directory("", "Album")
	directory(album, "b")
	directory(album, "a")
	for parentID, wantDirectories := range map[string][]string{"": {"Album"}, album: {"a", "b"}} {
		photo := func(name string) string {
			return importPhoto(t, service, alice, private.ID, parentID, name, encodePNG(1)).ID
		}
		// Photos of one name come by ID, across pages too.
		same := []string{photo("m.png"), photo("m.png")}
		slices.Sort(same)
		last, first, trashed := photo("z.png"), photo("a.png"), photo("b.png")
		if _, err := service.Trash(ctx, alice, trashed); err != nil {
			t.Fatal(err)
		}
		var directories []string
		got := pagedIDs(t, func(cursor string) (photos.Page, error) {
			listing, err := service.ListDirectory(ctx, alice, private.ID, parentID, cursor, 2)
			if cursor != "" && len(listing.Directories) != 0 {
				t.Errorf("a later page repeats the directories %+v", listing.Directories)
			}
			for _, child := range listing.Directories {
				directories = append(directories, child.Name)
			}
			return photos.Page{Assets: listing.Assets, Next: listing.Next}, err
		})
		if want := [][]string{{first, same[0]}, {same[1], last}}; !reflect.DeepEqual(got, want) || !slices.Equal(directories, wantDirectories) {
			t.Errorf("listing of %q = %v with %q, want %v with %q", parentID, got, directories, want, wantDirectories)
		}
	}
	if _, err := service.ListDirectory(ctx, alice, private.ID, "", "not a cursor", 2); !errors.Is(err, photos.ErrInvalidCursor) {
		t.Errorf("ListDirectory(bad cursor) = %v, want ErrInvalidCursor", err)
	}
}

func TestVirtualDirectoriesOrganiseWithoutChangingAssets(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, shared := libraries(t, service, alice)
	create := func(libraryID, parentID, name string) photos.Directory {
		t.Helper()
		created, err := service.CreateDirectory(ctx, alice, libraryID, parentID, name)
		if err != nil {
			t.Fatalf("CreateDirectory(%s) error = %v", name, err)
		}
		return created
	}
	year := create(private.ID, "", "2026")
	month := create(private.ID, year.ID, "October")
	inner := create(private.ID, month.ID, "2026") // the same name under another parent
	elsewhere := create(shared.ID, "", "Elsewhere")
	asset := importPhoto(t, service, alice, private.ID, month.ID, "cat.png", encodePNG(1))

	refused := func(what string, err, want error) {
		t.Helper()
		if !errors.Is(err, want) {
			t.Fatalf("%s: %v, want %v", what, err, want)
		}
	}
	into := func(id, parentID string) error {
		return photoErr(service.UpdateDirectory(ctx, alice, id, photos.DirectoryUpdate{ParentID: new(parentID)}))
	}
	refused("a sibling's name", photoErr(service.CreateDirectory(ctx, alice, private.ID, "", "2026")), photos.ErrConflict)
	refused("an invalid name", photoErr(service.CreateDirectory(ctx, alice, private.ID, "", "a/b")), photos.ErrInvalidName)
	refused("move beside its name", into(inner.ID, ""), photos.ErrConflict)
	refused("move into itself", into(year.ID, year.ID), photos.ErrConflict)
	refused("move under its child", into(year.ID, inner.ID), photos.ErrConflict)
	refused("move to another library", into(inner.ID, elsewhere.ID), photos.ErrNotFound)
	refused("delete with a photo", service.DeleteDirectory(ctx, alice, month.ID), photos.ErrConflict)
	refused("delete with a directory", service.DeleteDirectory(ctx, alice, year.ID), photos.ErrConflict)
	// The rename sent along does not apply either.
	refused("photo to another library", photoErr(service.Update(ctx, alice, asset.ID,
		photos.AssetUpdate{Name: new("dog.png"), DirectoryID: new(elsewhere.ID)})), photos.ErrNotFound)
	level := func(directoryID string, directory photos.Directory, assets ...photos.Asset) {
		t.Helper()
		listing, err := service.ListDirectory(ctx, alice, private.ID, directoryID, "", 0)
		if err != nil || !reflect.DeepEqual(listing.Directories, []photos.Directory{directory}) || !reflect.DeepEqual(listing.Assets, append([]photos.Asset{}, assets...)) {
			t.Fatalf("ListDirectory() = %+v, %v; want %+v and %+v", listing, err, directory, assets)
		}
	}
	level("", year)
	level(year.ID, month)
	level(month.ID, inner, asset)

	// Moving and renaming, together and alone: neither changes the other.
	for _, to := range []struct {
		update            photos.AssetUpdate
		name, directoryID string
	}{
		{photos.AssetUpdate{Name: new("dog.png"), DirectoryID: new("")}, "dog.png", ""},
		{photos.AssetUpdate{DirectoryID: new(year.ID)}, "dog.png", year.ID},
		{photos.AssetUpdate{Name: new("kitten.png")}, "kitten.png", year.ID},
	} {
		asset.Name, asset.DirectoryID = to.name, to.directoryID
		if got, err := service.Update(ctx, alice, asset.ID, to.update); err != nil || !reflect.DeepEqual(got, asset) {
			t.Fatalf("Update() = %+v, %v; want %+v", got, err, asset)
		}
	}
	for _, to := range []struct {
		update         photos.DirectoryUpdate
		name, parentID string
	}{
		{photos.DirectoryUpdate{Name: new("Inner"), ParentID: new(year.ID)}, "Inner", year.ID},
		{photos.DirectoryUpdate{Name: new("Innermost")}, "Innermost", year.ID},
		{photos.DirectoryUpdate{ParentID: new("")}, "Innermost", ""},
	} {
		inner.Name, inner.ParentID = to.name, to.parentID
		if got, err := service.UpdateDirectory(ctx, alice, inner.ID, to.update); err != nil || !reflect.DeepEqual(got, inner) {
			t.Fatalf("UpdateDirectory() = %+v, %v; want %+v", got, err, inner)
		}
	}

	// A photo in the trash does not keep its directory, and is restored
	// without it.
	if _, err := service.Trash(ctx, alice, asset.ID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	for _, directory := range []photos.Directory{inner, month, year} {
		if err := service.DeleteDirectory(ctx, alice, directory.ID); err != nil {
			t.Fatalf("DeleteDirectory(%s) error = %v", directory.Name, err)
		}
	}
	asset.DirectoryID = ""
	if restored, err := service.Restore(ctx, alice, asset.ID); err != nil || !reflect.DeepEqual(restored, asset) {
		t.Fatalf("Restore() = %+v, %v; want %+v at the library's root", restored, err, asset)
	}
}

func TestTrashRestoreAndPurge(t *testing.T) {
	ctx := context.Background()
	service, c, root := newService(t)
	private, _ := libraries(t, service, alice)
	asset := importPhoto(t, service, alice, private.ID, "", "beach.png", encodePNG(4))
	conflict := func(operations map[string]error) {
		t.Helper()
		for name, err := range operations {
			if !errors.Is(err, photos.ErrConflict) {
				t.Errorf("%s = %v, want ErrConflict", name, err)
			}
		}
	}
	conflict(map[string]error{
		"restoring a photo outside the trash": photoErr(service.Restore(ctx, alice, asset.ID)),
		"purging a photo outside the trash":   service.Purge(ctx, alice, asset.ID),
	})

	want := asset
	want.Trash = &photos.TrashState{TrashedAt: c.Now(), TrashedBy: alice.UserID, PurgeAfter: c.Now().Add(15 * 24 * time.Hour)}
	if trashed, err := service.Trash(ctx, alice, asset.ID); err != nil || !reflect.DeepEqual(trashed, want) {
		t.Fatalf("Trash() = %+v, %v; want %+v", trashed, err, want)
	}
	c.Advance(time.Hour)
	conflict(map[string]error{
		"trashing twice":           photoErr(service.Trash(ctx, alice, asset.ID)),
		"renaming a trashed photo": photoErr(service.Update(ctx, alice, asset.ID, photos.AssetUpdate{Name: new("x.png")})),
		"copying a trashed photo":  photoErr(service.Copy(ctx, alice, asset.ID, private.ID, "")),
	})
	if trash, err := service.ListTrash(ctx, alice, private.ID); err != nil || !reflect.DeepEqual(trash, []photos.Asset{want}) {
		t.Fatalf("ListTrash() = %+v, %v; want %+v", trash, err, want)
	}
	if restored, err := service.Restore(ctx, alice, asset.ID); err != nil || !reflect.DeepEqual(restored, asset) {
		t.Fatalf("Restore() = %+v, %v; want %+v", restored, err, asset)
	}
	purgeAsset(t, service, alice, asset.ID)
	if _, err := service.Get(ctx, alice, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("Get(purged) error = %v, want ErrNotFound", err)
	}
	nothingStored(t, root)
}

func TestCopyIsIndependentButSharesTheOriginal(t *testing.T) {
	ctx := context.Background()
	service, c, root := newService(t)
	private, shared := libraries(t, service, alice)
	original := exifJPEG(t, 8, 8, 1, "2024:05:01 18:20:30", "")
	source := importPhoto(t, service, alice, private.ID, "", "dog.jpg", original)
	if _, err := service.AddTag(ctx, alice, source.ID, "狗"); err != nil {
		t.Fatal(err)
	}
	directory, err := service.CreateDirectory(ctx, bob, shared.ID, "", "Pets")
	if err != nil {
		t.Fatal(err)
	}
	c.Advance(time.Hour)

	copied, err := service.Copy(ctx, alice, source.ID, shared.ID, directory.ID)
	if err != nil || copied.ID == source.ID {
		t.Fatalf("Copy() = %+v, %v", copied, err)
	}
	want := source
	want.ID, want.LibraryID, want.DirectoryID, want.ImportedAt, want.Tags = copied.ID, shared.ID, directory.ID, c.Now(), []string{"狗"}
	if got := details(t, service, alice, copied.ID); !reflect.DeepEqual(got, want) {
		t.Fatalf("the copy = %+v, want %+v", got, want)
	}
	// Changing, trashing or purging one leaves the other.
	if _, err := service.Update(ctx, alice, copied.ID, photos.AssetUpdate{Name: new("family dog.jpg")}); err != nil {
		t.Fatalf("Rename(copy) error = %v", err)
	}
	if got := details(t, service, alice, source.ID); got.Name != "dog.jpg" || len(objectFiles(t, root)) != 1 {
		t.Fatalf("after renaming the copy the source is %+v, with %d files stored", got, len(objectFiles(t, root)))
	}
	purgeAsset(t, service, alice, source.ID)
	requireContent(t, original)(service.Open(ctx, bob, copied.ID))
	purgeAsset(t, service, admin, copied.ID)
	nothingStored(t, root)
}

func TestExpireTrashAfterRetention(t *testing.T) {
	ctx := context.Background()
	service, c, root := newService(t)
	private, _ := libraries(t, service, alice)
	asset := importPhoto(t, service, alice, private.ID, "", "old.png", encodePNG(6))
	kept := importPhoto(t, service, alice, private.ID, "", "kept.png", encodePNG(7))
	if _, err := service.Trash(ctx, alice, asset.ID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	c.Advance(photos.DefaultTrashRetention - time.Second)
	if purged, err := service.ExpireTrash(ctx); err != nil || purged != 0 || len(objectFiles(t, root)) != 2 {
		t.Fatalf("ExpireTrash() before retention = %d, %v, leaving %d files", purged, err, len(objectFiles(t, root)))
	}
	c.Advance(time.Second)
	if purged, err := service.ExpireTrash(ctx); err != nil || purged != 1 || len(objectFiles(t, root)) != 1 {
		t.Fatalf("ExpireTrash() at retention = %d, %v, leaving %d files", purged, err, len(objectFiles(t, root)))
	}
	if _, err := service.Get(ctx, alice, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("Get(expired) error = %v, want ErrNotFound", err)
	}
	details(t, service, alice, kept.ID)
}

func TestEmptyTrashOnlyPurgesWhatTheCallerMay(t *testing.T) {
	ctx := context.Background()
	service, c, _ := newService(t)
	alicePrivate, shared := libraries(t, service, alice)
	trash := func(p photos.Principal, libraryID string, shade uint8) string {
		t.Helper()
		id := importPhoto(t, service, p, libraryID, "", "p.png", encodePNG(shade)).ID
		if _, err := service.Trash(ctx, p, id); err != nil {
			t.Fatalf("Trash() error = %v", err)
		}
		return id
	}
	left := func(p photos.Principal, libraryID string, want ...string) {
		t.Helper()
		assets, err := service.ListTrash(ctx, p, libraryID)
		var ids []string
		for _, asset := range assets {
			ids = append(ids, asset.ID)
		}
		if err != nil || !slices.Equal(ids, want) {
			t.Fatalf("trash of %s = %v, %v; want %v", libraryID, ids, err, want)
		}
	}
	aliceShared := trash(alice, shared.ID, 10)
	private := trash(alice, alicePrivate.ID, 12)
	trash(bob, shared.ID, 11)

	if purged, err := service.EmptyTrash(ctx, bob, shared.ID, c.Now()); err != nil || purged != 1 {
		t.Fatalf("member EmptyTrash(shared) = %d, %v; want only their own", purged, err)
	}
	left(admin, shared.ID, aliceShared)
	viewer := photos.Principal{UserID: admin.UserID, Admin: true, Viewing: []photos.ViewingGrant{
		{OwnerUserID: alice.UserID, ExpiresAt: c.Now().Add(time.Hour)},
	}}
	if purged, err := service.EmptyTrash(ctx, viewer, alicePrivate.ID, c.Now()); err != nil || purged != 0 {
		t.Fatalf("viewing administrator's EmptyTrash(private) = %d, %v; want nothing purged", purged, err)
	}
	left(alice, alicePrivate.ID, private)
	// A photo trashed after the administrator read the list stays.
	seen := c.Now()
	c.Advance(time.Nanosecond)
	later := trash(bob, shared.ID, 13)
	if purged, err := service.EmptyTrash(ctx, admin, shared.ID, seen); err != nil || purged != 1 {
		t.Fatalf("admin EmptyTrash(shared) = %d, %v", purged, err)
	}
	left(admin, shared.ID, later)
}
