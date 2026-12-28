package app

import (
	"context"
	"errors"
	"image"
	"image/draw"
	"math"
	"runtime"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/sync/errgroup"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// How a blurred picture is told (docs/specs/venus-pick-by-pictures.md, 方案
// 3): from the frame alone, taken frameEdge long. FFmpeg's blurdetect, which
// the clips' quality reads, does not part these pictures.
const (
	// blurEdges is the sharpness under which the user called every picture
	// blurred, of 61 they looked at, and none sharp (2026-12-28). They chose
	// 0.095 of a trial's measure; this one reads the same pictures so.
	blurEdges = 0.092
	// blurLight is the mean brightness, of 255, a picture is judged from: the
	// glow after a sunset has no hard edges either.
	blurLight = 90.0
	// edgeShare is the share of the picture its strongest edges are read from.
	edgeShare = 0.03
)

// blurred reports whether a picture's frame is out of focus or smeared.
func blurred(frame image.Image) bool {
	edges, light := sharpness(frame)
	return light >= blurLight && edges < blurEdges
}

// sharpness is how much of its strongest edges a frame loses when it is
// halved and enlarged again, and its mean brightness. Hard edges lose a third
// or more, soft ones next to nothing.
func sharpness(frame image.Image) (edges, light float64) {
	size := frame.Bounds().Size()
	if size.X < 4 || size.Y < 4 {
		return 1, 0
	}
	grey := greyOf(frame)
	half := image.NewGray(image.Rect(0, 0, size.X/2, size.Y/2))
	for y := range half.Rect.Dy() {
		for x := range half.Rect.Dx() {
			at := 2*y*grey.Stride + 2*x
			sum := int(grey.Pix[at]) + int(grey.Pix[at+1]) + int(grey.Pix[at+grey.Stride]) + int(grey.Pix[at+grey.Stride+1])
			half.Pix[y*half.Stride+x] = uint8((sum + 2) / 4)
		}
	}
	// Drawn in colour: the scaler is quick for it alone.
	back := image.NewRGBA(image.Rect(0, 0, half.Rect.Dx()*2, half.Rect.Dy()*2))
	xdraw.CatmullRom.Scale(back, back.Rect, half, half.Rect, draw.Src, nil)
	soft := image.NewGray(back.Rect)
	for i := range soft.Pix {
		soft.Pix[i] = back.Pix[4*i]
	}

	// The slopes squared are whole numbers, so counting them sorts them.
	var steep [2*255*255 + 1]int
	width, height := soft.Rect.Dx(), soft.Rect.Dy()
	total := 0
	for y := range height {
		for x := range width {
			total += int(grey.Pix[y*grey.Stride+x])
			if x > 0 && y > 0 && x < width-1 && y < height-1 {
				steep[slope(grey, x, y)]++
			}
		}
	}
	light = float64(total) / float64(width*height)
	from, left := len(steep)-1, int(float64((width-2)*(height-2))*edgeShare)
	for ; from > 1; from-- {
		if left -= steep[from]; left <= 0 {
			break
		}
	}
	var before, after float64
	for y := 1; y < height-1; y++ {
		for x := 1; x < width-1; x++ {
			if at := slope(grey, x, y); at >= from {
				before += math.Sqrt(float64(at))
				after += math.Sqrt(float64(slope(soft, x, y)))
			}
		}
	}
	if before == 0 {
		return 1, light // nothing in it to be sharp
	}
	return 1 - after/before, light
}

// slope is the square of the brightness's slope at x, y, over two pixels
// each way.
func slope(grey *image.Gray, x, y int) int {
	at := y*grey.Stride + x
	dx := int(grey.Pix[at+1]) - int(grey.Pix[at-1])
	dy := int(grey.Pix[at+grey.Stride]) - int(grey.Pix[at-grey.Stride])
	return dx*dx + dy*dy
}

// greyOf is a frame's brightness, which a JPEG holds as it is.
func greyOf(frame image.Image) *image.Gray {
	size := image.Rectangle{Max: frame.Bounds().Size()}
	if jpeg, ok := frame.(*image.YCbCr); ok {
		return &image.Gray{Pix: jpeg.Y[jpeg.YOffset(jpeg.Rect.Min.X, jpeg.Rect.Min.Y):], Stride: jpeg.YStride, Rect: size}
	}
	grey := image.NewGray(size)
	draw.Draw(grey, size, frame, frame.Bounds().Min, draw.Src)
	return grey
}

// blurredOf are the pictures, of those good by their scores, whose frames
// are blurred: the model looks at them small, nine a sheet, and misses it.
func (s *Store) blurredOf(ctx context.Context, jobID string, pictures []domain.VenusPicture, scores map[string]float64) ([]string, error) {
	good := domain.VenusKept(pictures, scores)
	found := make([]bool, len(good))
	work, ctx := errgroup.WithContext(ctx)
	work.SetLimit(min(runtime.GOMAXPROCS(0), 4))
	for i, picture := range good {
		work.Go(func() error {
			cells, err := s.sheetCells(ctx, jobID, []domain.VenusPicture{picture})
			if errors.Is(err, domain.ErrNotFound) {
				return nil // its video is gone: the job looks at its videos again
			}
			if err != nil {
				return err
			}
			found[i] = cells[0] != nil && blurred(cells[0])
			return nil
		})
	}
	if err := work.Wait(); err != nil {
		return nil, err
	}
	var ids []string
	for i, picture := range good {
		if found[i] {
			ids = append(ids, picture.ID)
		}
	}
	return ids, nil
}
