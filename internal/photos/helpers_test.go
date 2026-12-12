package photos_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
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
	service, err := photos.Open(root, photos.Options{Now: now, DisableCapacityReserve: true})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	t.Cleanup(func() { _ = service.Close() })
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

func newService(t *testing.T) (*photos.Service, *clocktest.Clock, string) {
	t.Helper()
	c := newClock()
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
	return openService(t, root, c.Now), c, root
}

func TestPreparedCatalogsDoNotShareData(t *testing.T) {
	ctx := context.Background()
	first, _, _ := newService(t)
	_, shared := libraries(t, first, alice)
	asset := importPhoto(t, first, alice, shared.ID, "", "fixture.png", pngBytes(t, 1))

	second, _, _ := newService(t)
	_, otherShared := libraries(t, second, alice)
	if otherShared.ID == shared.ID {
		t.Fatal("the fixture seed already held a shared library")
	}
	if _, err := second.Get(ctx, alice, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("the other catalog sees an asset from the first: %v", err)
	}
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

func objectFiles(t *testing.T, root string) []string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(root, "objects", "*", "*", "*"))
	if err != nil {
		t.Fatalf("glob objects: %v", err)
	}
	return matches
}
