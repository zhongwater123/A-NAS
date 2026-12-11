package photos_test

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// shadeJPEG is a distinct small JPEG for each shade.
func shadeJPEG(t *testing.T, shade uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for x := range 8 {
		for y := range 6 {
			img.Set(x, y, color.RGBA{R: shade, G: 255 - shade, B: 0x40, A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

// TestTheDailyPassStoresTodaysStories runs the pass without any AI: photos
// taken on this day in past years make an "on this day" story; a screenshot
// and a trashed photo stay out; the pass runs once a day, from 04:00 to noon.
func TestTheDailyPassStoresTodaysStories(t *testing.T) {
	ctx := context.Background()
	clock := clocktest.New(time.Date(2026, 10, 8, 5, 0, 0, 0, time.UTC))
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"),
		photos.Options{Now: clock.Now, Location: time.UTC, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	private, _ := libraries(t, service, alice)
	var taken []photos.Asset
	for i, name := range []string{"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg",
		"IMG_20241008_101500.jpg", "IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg"} {
		taken = append(taken, importPhoto(t, service, alice, private.ID, "", name, shadeJPEG(t, uint8(30*i))))
	}
	screenshot := importPhoto(t, service, alice, private.ID, "", "Screenshot_20241008_100200.jpg", shadeJPEG(t, 250))
	trashed := taken[3]
	if _, err := service.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatal(err)
	}

	// Before 04:00 nothing runs.
	clock.Set(time.Date(2026, 10, 8, 3, 59, 0, 0, time.UTC))
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran != 0 {
		t.Fatalf("at 03:59: %d libraries ran, %v", ran, err)
	}
	clock.Set(time.Date(2026, 10, 8, 5, 0, 0, 0, time.UTC))
	if ran, err := service.RunMemories(ctx, func() bool { return false }); err != nil || ran != 0 {
		t.Fatalf("while the machine is busy: %d libraries ran, %v", ran, err)
	}
	ran, err := service.RunMemories(ctx, nil)
	if err != nil || ran < 1 {
		t.Fatalf("at 05:00: %d libraries ran, %v", ran, err)
	}
	stories, err := service.Stories(ctx, private.ID, "2026-10-08")
	if err != nil {
		t.Fatal(err)
	}
	if len(stories) != 1 || !stories[0].Shown || stories[0].Kind != "on_this_day" {
		t.Fatalf("stories = %+v; want one shown on-this-day story", stories)
	}
	story := stories[0]
	if story.Key != "on_this_day:10-08:2024" && story.Key != "on_this_day:10-08:2023" {
		t.Errorf("story key %q", story.Key)
	}
	if len(story.Picks) < 3 || !slices.Contains(story.Picks, story.Cover) {
		t.Errorf("picks %v, cover %s; want at least 3 with the cover among them", story.Picks, story.Cover)
	}
	for _, out := range []photos.Asset{screenshot, trashed} {
		if slices.Contains(story.Picks, out.ID) {
			t.Errorf("%s is in the story", out.Name)
		}
	}

	// Once a day: a second call finds nothing to do.
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran != 0 {
		t.Fatalf("again: %d libraries ran, %v", ran, err)
	}
	// After noon the next day's pass waits for the day after.
	clock.Set(time.Date(2026, 10, 9, 12, 0, 0, 0, time.UTC))
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran != 0 {
		t.Fatalf("at noon: %d libraries ran, %v", ran, err)
	}
	clock.Set(time.Date(2026, 10, 9, 4, 0, 0, 0, time.UTC))
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran < 1 {
		t.Fatalf("the next day: %d libraries ran, %v", ran, err)
	}
	if stories, err := service.Stories(ctx, private.ID, "2026-10-09"); err != nil || len(stories) != 0 {
		t.Fatalf("the next day's stories = %+v, %v; no photo was taken on 10-09", stories, err)
	}
	if stories, err := service.Stories(ctx, private.ID, "2026-10-08"); err != nil || len(stories) != 1 {
		t.Fatalf("the day before's stories = %+v, %v; the history stays", stories, err)
	}
}
