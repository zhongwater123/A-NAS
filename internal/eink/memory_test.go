package eink

import (
	"bytes"
	"image"
	"image/color"
	"strings"
	"testing"
	"time"
)

// gradient is a picture from black on the left to white on the right.
func gradient(w, h int) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			picture.SetGray(x, y, color.Gray{Y: uint8(x * 255 / (w - 1))})
		}
	}
	return picture
}

func uniform(w, h int, tone uint8) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, w, h))
	for i := range picture.Pix {
		picture.Pix[i] = tone
	}
	return picture
}

// Dither leaves every pixel black or white, keeps the tones of the photo
// as the share of black, and crops a photo of another shape around its
// middle.
func TestDither(t *testing.T) {
	area := image.Rect(100, 0, 100+Height, Height)
	share := func(picture *image.Gray, r image.Rectangle) float64 {
		return float64(blackIn(picture, r)) / float64(r.Dx()*r.Dy())
	}
	picture := uniform(Width, Height, 0xff)
	Dither(picture, area, gradient(640, 640))
	for y := range Height {
		for x := range Width {
			if v := picture.GrayAt(x, y).Y; v != 0 && v != 0xff {
				t.Fatalf("grey %d at %d,%d", v, x, y)
			}
		}
	}
	third := area.Dx() / 3
	left, middle, right := share(picture, image.Rect(area.Min.X, 0, area.Min.X+third, Height)),
		share(picture, image.Rect(area.Min.X+third, 0, area.Max.X-third, Height)),
		share(picture, image.Rect(area.Max.X-third, 0, area.Max.X, Height))
	if left < 0.75 || middle < 0.35 || middle > 0.65 || right > 0.25 {
		t.Errorf("black from left to right: %.2f, %.2f, %.2f", left, middle, right)
	}
	if blackIn(picture, image.Rect(0, 0, area.Min.X, Height)) != 0 || blackIn(picture, image.Rect(area.Max.X, 0, Width, Height)) != 0 {
		t.Error("the photo runs outside its area")
	}
	// A flat grey comes out as dots, half black.
	grey := uniform(Width, Height, 0xff)
	Dither(grey, area, uniform(200, 200, 0x80))
	if s := share(grey, area); s < 0.4 || s > 0.6 {
		t.Errorf("a flat grey is %.2f black", s)
	}
	// A wide photo, black at its far left and right, white in the middle:
	// the middle is what fills a square.
	wide := uniform(1200, 400, 0xff)
	for y := range 400 {
		for x := range 300 {
			wide.SetGray(x, y, color.Gray{})
			wide.SetGray(1199-x, y, color.Gray{})
		}
	}
	cropped := uniform(Width, Height, 0xff)
	Dither(cropped, area, wide)
	if n := blackIn(cropped, area); n != 0 {
		t.Errorf("the crop kept %d black pixels from the edges", n)
	}
}

func TestMemoryPicture(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 10, 8, 15, 5, 0, 0, time.Local)
	page := MemoryPage{Title: "海澄的三天", Why: "两年前的今天，你们在海澄", Photos: "12 张照片", Cover: gradient(512, 384)}
	picture := f.Memory(page, "", now)
	photo := image.Rect(0, 0, memoryPhoto, Height)
	if s := float64(blackIn(picture, photo)) / float64(photo.Dx()*photo.Dy()); s < 0.3 || s > 0.7 {
		t.Errorf("the cover is %.2f black", s)
	}
	// The label, the title, why and the count are written in the column.
	for _, area := range []image.Rectangle{
		image.Rect(memoryLeft, memoryLabelY-30, Width-margin, memoryLabelY),
		image.Rect(memoryLeft, memoryTitleTop, Width-margin, memoryTitleTop+70),
		image.Rect(memoryLeft, memoryPhotosY-26, Width-margin, memoryPhotosY+4),
	} {
		if blackIn(picture, area) == 0 {
			t.Errorf("nothing written in %v", area)
		}
	}
	if bytes.Equal(Pack(picture), Pack(f.Memory(page, "", now.Add(time.Minute)))) {
		t.Error("the time of the update is not on the picture")
	}
	// Pack keeps the dots as they are.
	packed := Pack(picture)
	for _, p := range []image.Point{{10, 10}, {200, 240}, {470, 470}} {
		i := p.Y*Width + p.X
		if white := packed[i/8]&(0x80>>(i%8)) != 0; white != (picture.GrayAt(p.X, p.Y).Y == 0xff) {
			t.Errorf("Pack changed the dot at %v", p)
		}
	}
	// Without a cover the left stays white; the words stand alone.
	bare := page
	bare.Cover = nil
	if n := blackIn(f.Memory(bare, "", now), photo); n != 0 {
		t.Errorf("no cover, yet %d black pixels on its side", n)
	}
	// Long words end in “…” before the right edge, and stay in their lines.
	long := page
	long.Title = strings.Repeat("一二三四五六七八九十", 6)
	long.Why = strings.Repeat("十九八七六五四三二一", 8)
	drawn := f.Memory(long, "", now)
	if n := blackIn(drawn, image.Rect(Width-margin+1, 0, Width, footerY-40)); n != 0 {
		t.Errorf("long words run off the right edge: %d black pixels", n)
	}
	shown := f.ShownMemory(long)
	if !strings.HasSuffix(shown.Title, "…") || !strings.HasSuffix(shown.Why, "…") || shown.Cover == nil {
		t.Errorf("the words as shown: %q, %q", shown.Title, shown.Why)
	}
	if blackIn(drawn, image.Rect(memoryLeft, 340, Width-margin, memoryPhotosY-26)) != 0 {
		t.Error("long words run into the count of photos")
	}
	if got := f.ShownMemory(page); got.Title != page.Title || got.Why != page.Why {
		t.Errorf("short words cut: %q, %q", got.Title, got.Why)
	}
	// A notice goes over the cover at the bottom left.
	tag := image.Rect(margin, footerY-28, margin+120, footerY+6)
	if black, all := blackIn(f.Memory(bare, "NAS 需要管理员看一下", now), tag), tag.Dx()*tag.Dy(); black < all/2 {
		t.Errorf("the notice has %d of %d pixels black", black, all)
	}
}
