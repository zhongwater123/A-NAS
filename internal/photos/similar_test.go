package photos_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func similar(t *testing.T, service *photos.Service, p photos.Principal, assetID string, request photos.SimilarRequest) photos.SimilarPage {
	t.Helper()
	page, err := service.Similar(context.Background(), p, assetID, request)
	if err != nil {
		t.Fatalf("Similar(%s) error = %v", assetID, err)
	}
	return page
}

// blockPNG is a grey picture with a red block at (x, y). Wherever the block
// is, colorEmbedder gives it the same vector; colorDetector finds a phone only
// when the block covers the centre.
func blockPNG(grey uint8, x, y int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 48, 48))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{R: grey, G: grey, B: grey, A: 0xff}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(x, y, x+16, y+16), image.NewUniform(color.RGBA{R: 0xff, A: 0xff}), image.Point{}, draw.Src)
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		panic(err)
	}
	return buffer.Bytes()
}

// The closest photos by image come first, and those showing the same thing
// before some that are a little closer. A duplicate of the photo is the same
// photo, not a similar one.
func TestSimilarPhotosAreClosestByImageAndShareObjects(t *testing.T) {
	service, worker := objectSearchService(t, "detector-1", 0.6)
	private, shared := libraries(t, service, alice)
	source := importPhoto(t, service, alice, private.ID, "", "phone.png", blockPNG(100, 16, 16))
	importPhoto(t, service, alice, shared.ID, "", "phone again.png", blockPNG(100, 16, 16))
	importPhoto(t, service, alice, private.ID, "", "same colours.png", blockPNG(100, 0, 0))
	importPhoto(t, service, alice, private.ID, "", "phone on darker grey.png", blockPNG(80, 16, 16))
	importPhoto(t, service, alice, shared.ID, "", "blue.png", blue)
	if before := similar(t, service, alice, source.ID, photos.SimilarRequest{}); before.Ready || len(before.Assets) != 0 {
		t.Fatalf("before local AI = %+v; want not ready and empty", before)
	}
	index(t, service, worker)

	page := similar(t, service, alice, source.ID, photos.SimilarRequest{})
	want := []string{"phone on darker grey.png", "same colours.png", "blue.png"}
	if got := names(page.Assets); !page.Ready || !slices.Equal(got, want) {
		t.Errorf("similar = %v (ready %v), want %v", got, page.Ready, want)
	}
	paged := names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
		page, err := service.Similar(context.Background(), alice, source.ID, photos.SimilarRequest{Cursor: cursor, Limit: 1})
		return page.Assets, page.Next, err
	}))
	if !slices.Equal(paged, want) {
		t.Errorf("paged %v, want %v", paged, want)
	}
}

func TestSimilarPhotosStayInTheSearchScope(t *testing.T) {
	service, worker := objectSearchService(t, "detector-1", 0.6)
	alicePrivate, _ := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	source := importPhoto(t, service, alice, alicePrivate.ID, "", "red.png", red)
	importPhoto(t, service, alice, alicePrivate.ID, "", "blue.png", blue)
	bobs := importPhoto(t, service, bob, bobPrivate.ID, "", "bob red.png", red)
	importPhoto(t, service, bob, bobPrivate.ID, "", "bob dark red.png", solidPNG(160, 20, 20))
	index(t, service, worker)

	if got := names(similar(t, service, alice, source.ID, photos.SimilarRequest{}).Assets); !slices.Equal(got, []string{"blue.png"}) {
		t.Fatalf("alice's similar = %v; bob's photos must never appear", got)
	}
	if _, err := service.Trash(context.Background(), alice, source.ID); err != nil {
		t.Fatal(err)
	}
	for name, id := range map[string]string{"bob's photo": bobs.ID, "a trashed photo": source.ID} {
		if _, err := service.Similar(context.Background(), alice, id, photos.SimilarRequest{}); !errors.Is(err, photos.ErrNotFound) {
			t.Errorf("Similar(%s) error = %v, want not found", name, err)
		}
	}
}
