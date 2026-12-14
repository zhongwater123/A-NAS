package family

import (
	"context"
	"errors"
	"testing"
)

// The memories page says what the photo service gives, or that there is
// none; a photo service that does not answer leaves the screen as it is.
func TestMemoryPage(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	none := MemoryPage{Title: memoryNone, Why: memoryNoneHint}
	if page, err := f.store.ScreenMemory(ctx); err != nil || page.Key() != none.Key() || page.Cover != nil {
		t.Fatalf("no memory: %+v, %v", page, err)
	}
	f.photos.screen = &ScreenMemory{Key: "trip:2024-10-06", Title: "海澄的三天", Why: "两年前的今天", CoverID: "a1", Photos: 12, Cover: []byte{1, 2}}
	page, err := f.store.ScreenMemory(ctx)
	want := MemoryPage{Story: "trip:2024-10-06", Title: "海澄的三天", Why: "两年前的今天", Photos: "12 张照片", CoverID: "a1"}
	if err != nil || page.Story != want.Story || page.Title != want.Title || page.Why != want.Why || page.Photos != want.Photos ||
		page.CoverID != want.CoverID || len(page.Cover) != 2 {
		t.Fatalf("a memory: %+v, %v", page, err)
	}
	// Another cover, as in the morning when the first shows a face, is
	// another picture.
	other := page
	other.CoverID = "a2"
	if other.Key() == page.Key() || page.Key() == none.Key() {
		t.Error("the key leaves out the cover, or a memory has the key of none")
	}
	f.photos.down = true
	if _, err := f.store.ScreenMemory(ctx); !errors.Is(err, ErrPhotosUnavailable) {
		t.Errorf("the photo service down: %v", err)
	}
	withoutPhotos, err := Open(t.TempDir(), Options{Accounts: func(context.Context) (map[string]Account, error) { return nil, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = withoutPhotos.Close() })
	if page, err := withoutPhotos.ScreenMemory(ctx); err != nil || page.Title != memoryNone {
		t.Errorf("without a photo service: %+v, %v", page, err)
	}
}
