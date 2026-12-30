package app_test

import (
	"image"
	"image/color"
	"image/draw"
	"testing"
	"time"

	xdraw "golang.org/x/image/draw"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
)

// blocks is a picture of light and dark blocks, times bright: with hard
// edges, or as out of focus.
func blocks(size image.Rectangle, bright float64, focused bool) *image.RGBA {
	picture := image.NewRGBA(size)
	for y := size.Min.Y; y < size.Max.Y; y++ {
		for x := size.Min.X; x < size.Max.X; x++ {
			level := 90.0
			if (x/37+y/29)%2 == 0 {
				level = 240
			}
			picture.Set(x, y, color.Gray{Y: uint8(level * bright)})
		}
	}
	if focused {
		return picture
	}
	small := image.NewRGBA(image.Rect(0, 0, size.Dx()/12, size.Dy()/12))
	xdraw.ApproxBiLinear.Scale(small, small.Rect, picture, size, draw.Src, nil)
	xdraw.CatmullRom.Scale(picture, size, small, small.Rect, draw.Src, nil)
	return picture
}

func TestABlurredPictureIsToldByItsEdges(t *testing.T) {
	size := image.Rect(0, 0, 960, 540)
	flat := image.NewRGBA(size)
	draw.Draw(flat, size, image.White, image.Point{}, draw.Src)
	for name, c := range map[string]struct {
		picture image.Image
		blurred bool
	}{
		"in focus":     {blocks(size, 1, true), false},
		"out of focus": {blocks(size, 1, false), true},
		"of odd sides": {blocks(image.Rect(0, 0, 541, 959), 1, false), true},
		"after sunset": {blocks(size, 0.4, false), false},
		"nothing seen": {flat, false},
		"of no size":   {image.NewRGBA(image.Rect(0, 0, 2, 2)), false},
	} {
		if got := app.Blurred(c.picture); got != c.blurred {
			edges, light := app.Sharpness(c.picture)
			t.Errorf("%s: blurred %t, sharpness %.3f, brightness %.0f", name, got, edges, light)
		}
	}
}

// A blurred picture the model scored well has 5 at most, and is not compared
// with those that stay; one it scored low keeps its score.
func TestABlurredPictureDoesNotStay(t *testing.T) {
	e := newPictureEnv(t)
	e.frames.soft = map[float64]bool{3: true, 5: true}
	e.project = e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.round()
	request, _ := e.next(pictureModel)
	if len(request.Pictures) != 4 {
		t.Fatalf("%+v", request)
	}
	// The pictures are at 1, 3, 5 and 8 seconds.
	said := map[string]float64{}
	for i, score := range []float64{7, 9, 3, 8} {
		said[request.Pictures[i].ID] = score
	}
	if status, reasons := e.answer(request.Key, pictureModel, map[string]any{"scores": said}); status != "accepted" {
		t.Fatalf("%s %q", status, reasons)
	}
	compared, _ := e.next(pictureModel)
	if compared.Step != app.StepDedup || len(compared.Kept) != 2 {
		t.Fatalf("%+v", compared)
	}
	for i, want := range []float64{7, 5, 3, 8} {
		if got := compared.Scores[request.Pictures[i].ID]; got != want {
			t.Errorf("picture %d has %g, want %g", i, got, want)
		}
	}
}
