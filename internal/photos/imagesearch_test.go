package photos_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func searchByImage(t *testing.T, service *photos.Service, p photos.Principal, image []byte) string {
	t.Helper()
	id, err := service.SearchByImage(context.Background(), p, bytes.NewReader(image))
	if err != nil {
		t.Fatalf("SearchByImage() error = %v", err)
	}
	return id
}

// The photos most like an image come first. Red photos show a phone to the
// detector: one a little less red than another but with a phone in it comes
// before it, when the detector is the calibrated one.
func TestAnImageFindsThePhotosLikeItByImageAndObjects(t *testing.T) {
	for calibrated, want := range map[string][]string{
		// The same picture in the library is no copy of the image; it is not
		// left out as a similar photo's own copies are.
		"detector-1":       {"red.png", "phone.png", "plain.png", "blue.png"},
		"another-detector": {"red.png", "plain.png", "phone.png", "blue.png"},
	} {
		service, worker := objectSearchService(t, calibrated, 0.6)
		private, shared := libraries(t, service, alice)
		importPhoto(t, service, alice, private.ID, "", "phone.png", solidPNG(150, 70, 70))
		importPhoto(t, service, alice, private.ID, "", "plain.png", solidPNG(110, 45, 45))
		importPhoto(t, service, alice, private.ID, "", "blue.png", blue)
		importPhoto(t, service, alice, shared.ID, "", "red.png", red)
		index(t, service, worker)

		id := searchByImage(t, service, alice, red)
		for _, limit := range []int{0, 1} {
			got := names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
				page, err := service.ImageSearchResults(context.Background(), alice, id, photos.SimilarRequest{Cursor: cursor, Limit: limit})
				return page.Assets, page.Next, err
			}))
			if !slices.Equal(got, want) {
				t.Errorf("calibrated for %s, pages of %d: results = %v, want %v", calibrated, limit, got, want)
			}
		}
	}
}

func TestAnImageSearchStaysWithItsMemberAndTheirScope(t *testing.T) {
	ctx := context.Background()
	service, embedder, _ := searchService(t)
	alicePrivate, shared := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	importPhoto(t, service, alice, alicePrivate.ID, "", "alice.png", red)
	importPhoto(t, service, bob, shared.ID, "", "shared.png", blue)
	importPhoto(t, service, bob, bobPrivate.ID, "", "bob.png", red)
	index(t, service, embedder)

	id := searchByImage(t, service, alice, red)
	page, err := service.ImageSearchResults(ctx, alice, id, photos.SimilarRequest{})
	if got := names(page.Assets); err != nil || !slices.Equal(got, []string{"alice.png", "shared.png"}) {
		t.Fatalf("alice's results = %v, %v; bob's private photos must never appear", got, err)
	}
	if _, err := service.ImageSearchResults(ctx, bob, id, photos.SimilarRequest{}); !errors.Is(err, photos.ErrImageSearchExpired) {
		t.Errorf("bob reading alice's image search error = %v, want expired", err)
	}
	if _, err := service.ImageSearchResults(ctx, alice, id, photos.SimilarRequest{Viewing: bobPrivate.ID}); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("results viewing bob's library without a grant error = %v, want not found", err)
	}
	if _, err := service.SearchByImage(ctx, photos.Principal{}, bytes.NewReader(red)); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("SearchByImage() without a caller error = %v, want forbidden", err)
	}
}

// A search is kept for half an hour after its last use, and 64 of them: the
// least recently used goes first.
func TestImageSearchesAreKeptForAWhileAfterTheirLastUse(t *testing.T) {
	service, _, clock := searchService(t)
	kept := func(id string) bool {
		t.Helper()
		_, err := service.ImageSearchResults(context.Background(), alice, id, photos.SimilarRequest{})
		if err != nil && !errors.Is(err, photos.ErrImageSearchExpired) {
			t.Fatal(err)
		}
		return err == nil
	}
	id := searchByImage(t, service, alice, red)
	for range 3 {
		clock.Advance(30*time.Minute - time.Second)
		if !kept(id) {
			t.Fatal("a search used less than half an hour ago expired")
		}
	}
	clock.Advance(30 * time.Minute)
	if kept(id) {
		t.Fatal("a search was kept half an hour after its last use")
	}

	first := searchByImage(t, service, alice, red)
	clock.Advance(time.Second)
	second := searchByImage(t, service, alice, blue)
	for range 63 {
		clock.Advance(time.Second)
		searchByImage(t, service, alice, green)
	}
	if kept(first) || !kept(second) {
		t.Fatal("of 65 searches the least recently used alone should go")
	}
}

func TestSearchByImageRefusesWhatItCannotRead(t *testing.T) {
	service, embedder, _ := searchService(t)
	padded := func(size int64) io.Reader { return io.LimitReader(io.MultiReader(bytes.NewReader(red), zeros{}), size) }
	refuses := func(name string, service *photos.Service, content io.Reader, want error) {
		t.Helper()
		if _, err := service.SearchByImage(context.Background(), alice, content); !errors.Is(err, want) {
			t.Errorf("SearchByImage(%s) error = %v, want %v", name, err, want)
		}
	}
	refuses("text", service, bytes.NewReader([]byte("not an image at all")), photos.ErrUnsupportedType)
	refuses("a GIF", service, bytes.NewReader([]byte("GIF89a\x01\x00\x01\x00\x00\x00\x00;")), photos.ErrUnsupportedType)
	refuses("a broken PNG", service, bytes.NewReader(red[:40]), photos.ErrUnsupportedType)
	refuses("junk named a JPEG", service, io.MultiReader(bytes.NewReader([]byte{0xff, 0xd8, 0xff}), padded(64)), photos.ErrUnsupportedType)
	// A header alone: at the limit of pixels it fails only when it is decoded.
	refuses("64 megapixels", service, bytes.NewReader(pngHeader(1<<13, 1<<13)), photos.ErrUnsupportedType)
	refuses("a row more", service, bytes.NewReader(pngHeader(1<<13, 1<<13+1)), photos.ErrTooLarge)
	refuses("as many bytes as allowed", service, padded(photos.MaxSearchImageBytes), nil)
	refuses("a byte more", service, padded(photos.MaxSearchImageBytes+1), photos.ErrTooLarge)

	embedder.setUnavailable(true)
	refuses("while the Worker is away", service, bytes.NewReader(red), photos.ErrAIUnavailable)
	refuses("without local AI", openAI(t, "", photos.Options{}), bytes.NewReader(red), photos.ErrAIUnavailable)
}

func TestTheDetectorAnImageSearchLoadedIsReleasedOnTheNextRound(t *testing.T) {
	service, worker := objectSearchService(t, "detector-1", 0.6)
	searchByImage(t, service, alice, red)
	// The search kept the gate closed; the runner's next round frees the
	// detector it loaded, and only once.
	for range 2 {
		processAI(t, service, worker, &fakeGate{reason: "foreground"})
	}
	if worker.released != 1 {
		t.Fatalf("detector released %d times after an image search, want once", worker.released)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}
