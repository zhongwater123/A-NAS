package photos_test

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

var (
	alice = photos.Principal{UserID: "user:alice"}
	bob   = photos.Principal{UserID: "user:bob"}
	admin = photos.Principal{UserID: "user:admin", Admin: true}
)

func newClock() *clocktest.Clock { return clocktest.New(time.Date(2026, 10, 8, 9, 0, 0, 0, time.UTC)) }

func openService(t *testing.T, root string, now func() time.Time) *photos.Service {
	t.Helper()
	return openPhotos(t, root, photos.Options{Now: now, DisableCapacityReserve: true})
}

func openPhotos(t *testing.T, root string, options photos.Options) *photos.Service {
	t.Helper()
	service, err := photos.Open(root, options)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	t.Cleanup(func() { _ = service.Close() })
	if err := photos.SkipDiskSync(service); err != nil {
		t.Fatal(err)
	}
	return service
}

// Behavior tests start from the migrations of this test binary without
// replaying them for every fixture. The bytes have never held a library or
// asset. Each service still gets its own file, clock and directories. Tests
// of opening a brand-new or older catalog call Open on it directly.
var fixtureCatalog = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "anas-photo-catalog-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	path := filepath.Join(dir, "catalog.db")
	if err := photos.CreateFixtureCatalog(path); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
})

// newCatalogRoot returns a photo directory with such a catalog.
func newCatalogRoot(t *testing.T) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "photos")
	seed, err := fixtureCatalog()
	if err != nil {
		t.Fatalf("prepare fixture catalog: %v", err)
	}
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "catalog.db"), seed, 0o600); err != nil {
		t.Fatal(err)
	}
	return root
}

func newService(t *testing.T) (*photos.Service, *clocktest.Clock, string) {
	t.Helper()
	c, root := newClock(), newCatalogRoot(t)
	return openService(t, root, c.Now), c, root
}

// pngBytes returns a distinct small PNG for each shade.
func pngBytes(t *testing.T, shade uint8) []byte {
	t.Helper()
	return encodePNG(shade)
}

func encodePNG(shade uint8) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 4, 3))
	for x := range 4 {
		for y := range 3 {
			img.Set(x, y, color.RGBA{R: shade, G: 0x40, B: 0x80, A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		panic(err)
	}
	return buffer.Bytes()
}

func jpegBytes(t testing.TB) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, img, nil); err != nil {
		t.Fatalf("encode JPEG: %v", err)
	}
	return buffer.Bytes()
}

func libraries(t *testing.T, service *photos.Service, p photos.Principal) (private, shared photos.Library) {
	t.Helper()
	all, err := service.Libraries(context.Background(), p)
	if err != nil {
		t.Fatalf("Libraries(%s) error = %v", p.UserID, err)
	}
	for _, lib := range all {
		switch {
		case lib.Kind == photos.LibraryKindShared:
			shared = lib
		case lib.OwnerUserID == p.UserID:
			private = lib
		}
	}
	if private.ID == "" || shared.ID == "" {
		t.Fatalf("Libraries(%s) = %+v, want own private and shared", p.UserID, all)
	}
	return private, shared
}

func importPhoto(t *testing.T, service *photos.Service, p photos.Principal, libraryID, directoryID, name string, content []byte) photos.Asset {
	t.Helper()
	asset, err := service.Import(context.Background(), p, photos.ImportRequest{
		LibraryID: libraryID, DirectoryID: directoryID, Name: name, Content: bytes.NewReader(content),
	})
	if err != nil {
		t.Fatalf("Import(%s, %s) error = %v", p.UserID, name, err)
	}
	return asset
}

func purgeAsset(t *testing.T, service *photos.Service, p photos.Principal, assetID string) {
	t.Helper()
	if _, err := service.Trash(context.Background(), p, assetID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	if err := service.Purge(context.Background(), p, assetID); err != nil {
		t.Fatalf("Purge() error = %v", err)
	}
}

func objectFiles(t *testing.T, root string) []string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(root, "objects", "*", "*", "*"))
	if err != nil {
		t.Fatalf("glob objects: %v", err)
	}
	return matches
}

// requireContent reads a content the service opened and requires its bytes.
func requireContent(t *testing.T, want []byte) func(photos.Content, error) {
	return func(content photos.Content, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		defer func() { _ = content.Reader.Close() }()
		if got, err := io.ReadAll(content.Reader); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("read %d bytes, %v; want the %d of the original", len(got), err, len(want))
		}
	}
}

// nothingStored requires that no original and no staged file is left.
func nothingStored(t *testing.T, root string) {
	t.Helper()
	staged, err := os.ReadDir(filepath.Join(root, "staging"))
	if objects := objectFiles(t, root); err != nil || len(staged) != 0 || len(objects) != 0 {
		t.Errorf("left behind: staged %v, originals %v, %v", staged, objects, err)
	}
}

// pagedIDs reads a listing to its end and returns the photos of each page.
func pagedIDs(t *testing.T, page func(cursor string) (photos.Page, error)) [][]string {
	t.Helper()
	var pages [][]string
	for cursor := ""; ; {
		listed, err := page(cursor)
		if err != nil || len(pages) > 9 {
			t.Fatalf("after pages %v: %v", pages, err)
		}
		var ids []string
		for _, asset := range listed.Assets {
			ids = append(ids, asset.ID)
		}
		pages = append(pages, ids)
		if cursor = listed.Next; cursor == "" {
			return pages
		}
	}
}
