package eink

import (
	"bytes"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
)

// TestPictureSamples pins how pictures are packed with the samples the
// firmware reads too (testdata/device/README.md): a few black dots at known
// places in a white screen and bar. EINK_WRITE_SAMPLES=1 writes them anew.
func TestPictureSamples(t *testing.T) {
	for _, sample := range []struct {
		name          string
		width, height int
		black         []image.Point
		size          int
	}{
		{"screen-pattern.bin", Width, Height, []image.Point{{0, 0}, {9, 0}, {0, 1}, {Width - 1, Height - 1}}, PictureLen},
		{"bar-pattern.bin", BarWidth, BarHeight, []image.Point{{0, 0}, {8, 1}, {BarWidth - 1, BarHeight - 1}}, BarLen},
	} {
		picture := image.NewGray(image.Rect(0, 0, sample.width, sample.height))
		for i := range picture.Pix {
			picture.Pix[i] = 0xff
		}
		for _, dot := range sample.black {
			picture.SetGray(dot.X, dot.Y, color.Gray{})
		}
		packed := Pack(picture)
		path := filepath.Join("testdata", "device", sample.name)
		if os.Getenv("EINK_WRITE_SAMPLES") != "" {
			if err := os.WriteFile(path, packed, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if len(packed) != sample.size || !bytes.Equal(packed, want) {
			t.Errorf("%s: Pack gives %d bytes that differ from the sample the firmware reads", sample.name, len(packed))
		}
	}
}
