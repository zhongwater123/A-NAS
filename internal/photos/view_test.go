package photos_test

import (
	"bytes"
	"errors"
	"image/jpeg"
	"io"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// What a member's AI assistant hands its model to look at (ADR 0024
// decision 6): the photo upright, at most 1600 pixels on its long edge, and
// nothing of the original's metadata.
func TestAnAssistantLooksAtAPhotoOnlyThroughItsView(t *testing.T) {
	ctx := t.Context()
	service, _, _ := newService(t)
	_, shared := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	assistant := photos.Principal{UserID: alice.UserID, Username: "alice", Assistant: true}
	for _, tc := range []struct {
		name, viewName string
		content        []byte
		width, height  int
	}{
		// Taken sideways: EXIF turns the pixels upright to 1200×2400.
		{"IMG_2031.JPG", "IMG_2031.jpg", exifJPEG(t, 2400, 1200, 6, "2024:08:18 07:30:00", "+08:00"), 800, 1600},
		{"small.png", "small.jpg", encodePNG(7), 4, 3},
	} {
		asset := importPhoto(t, service, bob, shared.ID, "", tc.name, tc.content)
		view, err := service.View(ctx, assistant, asset.ID)
		if err != nil {
			t.Fatalf("View(%s) error = %v", tc.name, err)
		}
		data, err := io.ReadAll(view.Reader)
		_ = view.Reader.Close()
		if err != nil || view.MediaType != "image/jpeg" || view.Name != tc.viewName || int64(len(data)) != view.SizeBytes {
			t.Fatalf("view = %q %q %d bytes, read %d, %v", view.MediaType, view.Name, view.SizeBytes, len(data), err)
		}
		config, err := jpeg.DecodeConfig(bytes.NewReader(data))
		if err != nil || config.Width != tc.width || config.Height != tc.height {
			t.Fatalf("view of %s = %d×%d, %v; want %d×%d", tc.name, config.Width, config.Height, err, tc.width, tc.height)
		}
		if bytes.Contains(data, []byte("Exif")) || bytes.Contains(data, []byte("2024:08:18")) {
			t.Fatalf("the view carries the original's metadata")
		}
	}
	bobs := importPhoto(t, service, bob, bobPrivate.ID, "", "bob.png", encodePNG(8))
	if _, err := service.View(ctx, assistant, bobs.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("View() of bob's photo error = %v, want ErrNotFound", err)
	}
}
