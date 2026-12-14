package eink

import (
	"image"
	"image/draw"
	"slices"
	"strings"
	"time"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/font"
)

// MemoryPage is what a memories screen says (family.MemoryPage): a memory's
// title, why it is today's and how many photos it has, beside its cover.
// Cover is nil when there is no picture to draw; the words then stand alone.
type MemoryPage struct {
	Title, Why, Photos string
	Cover              image.Image
}

// Memory page layout: the cover fills the left of the screen, a square;
// the words stand in the column to its right: the label over a rule, at
// most two lines of title and three of why, ending above 340 at their
// largest, then the count of photos and the time of the update.
const (
	memoryPhoto     = Height // the cover's width
	memoryLeft      = memoryPhoto + 28
	memoryRoom      = Width - margin - memoryLeft
	memoryLabelY    = 72
	memoryTitleTop  = 112
	memoryWhyGap    = 16
	memoryTitleMax  = 2
	memoryWhyMax    = 3
	memoryPhotosY   = 392
	memoryLineSpace = 1.3
)

var (
	memoryTitleStyle = lineStyle{bold: true, start: 40, low: 30}
	memoryWhyStyle   = lineStyle{bold: false, start: 26, low: 22}
)

// Memory draws a memory's page: the cover, dithered to black and white,
// over the left of the screen; 回忆, the title and why it is today's in the
// column to the right, and the number of photos and the time of the update
// at its bottom. A notice goes at the bottom left, over the cover.
func (f *Fonts) Memory(page MemoryPage, notice string, now time.Time) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, Width, Height))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(white), image.Point{}, draw.Src)
	if page.Cover != nil {
		Dither(picture, image.Rect(0, 0, memoryPhoto, Height), page.Cover)
	}
	label := f.face(false, 26)
	text(picture, label, black, memoryLeft, memoryLabelY, "回忆")
	draw.Draw(picture, image.Rect(memoryLeft, memoryLabelY+18, Width-margin, memoryLabelY+21), image.NewUniform(black), image.Point{}, draw.Src)
	y := memoryTitleTop
	size, lines := f.memoryLines(memoryTitleStyle, page.Title, memoryTitleMax)
	y = f.memoryText(picture, memoryTitleStyle.bold, size, lines, y)
	size, lines = f.memoryLines(memoryWhyStyle, page.Why, memoryWhyMax)
	f.memoryText(picture, memoryWhyStyle.bold, size, lines, y+memoryWhyGap)
	small := f.face(false, 24)
	if page.Photos != "" {
		text(picture, small, black, memoryLeft, memoryPhotosY, page.Photos)
	}
	if notice != "" {
		f.drawNotice(picture, notice)
	}
	updated := "更新 " + now.Format("15:04")
	text(picture, small, black, Width-margin-width(small, updated), footerY, updated)
	return picture
}

// memoryText writes lines at size from top down, a line every
// memoryLineSpace of the size, and says where they end.
func (f *Fonts) memoryText(picture *image.Gray, bold bool, size float64, lines []string, top int) int {
	face, step := f.face(bold, size), int(size*memoryLineSpace)
	for _, line := range lines {
		top += step
		text(picture, face, black, memoryLeft, top-step/4, line)
	}
	return top
}

// memoryLines sets s in the column at the largest size of style at which
// it takes at most most lines, breaking between characters; at the
// smallest size the last line is cut short and ends with “…”.
func (f *Fonts) memoryLines(style lineStyle, s string, most int) (float64, []string) {
	if s == "" {
		return style.start, nil
	}
	for size := style.start; ; size -= 2 {
		face := f.face(style.bold, size)
		lines := wrap(face, s, memoryRoom)
		if len(lines) <= most {
			return size, lines
		}
		if size <= style.low {
			lines = lines[:most]
			last := []rune(lines[most-1])
			for n := len(last); n >= 0; n-- {
				if cut := string(last[:n]) + "…"; n == 0 || width(face, cut) <= memoryRoom {
					lines[most-1] = cut
					break
				}
			}
			return size, lines
		}
	}
}

func joined(lines []string) string { return strings.Join(lines, "") }

// wrap breaks s into lines no wider than room, between characters; a
// line does not start with a space.
func wrap(face font.Face, s string, room int) []string {
	var lines []string
	line := []rune{}
	for _, r := range s {
		if len(line) == 0 && r == ' ' {
			continue
		}
		next := append(slices.Clone(line), r)
		if len(line) > 0 && width(face, string(next)) > room {
			lines = append(lines, string(line))
			line = nil
			if r == ' ' {
				continue
			}
			next = []rune{r}
		}
		line = next
	}
	if len(line) > 0 {
		lines = append(lines, string(line))
	}
	return lines
}

// ShownMemory is page as Memory draws it, its words cut short where the
// picture cuts them.
func (f *Fonts) ShownMemory(page MemoryPage) MemoryPage {
	_, title := f.memoryLines(memoryTitleStyle, page.Title, memoryTitleMax)
	_, why := f.memoryLines(memoryWhyStyle, page.Why, memoryWhyMax)
	page.Title, page.Why = joined(title), joined(why)
	return page
}

// Dither draws src over area of picture in black and white: cropped to
// area's shape around its middle, scaled, its tones stretched so that the
// darkest and lightest hundredth become black and white, and spread to
// single black and white pixels by Floyd–Steinberg error diffusion, a row
// at a time in alternating directions. Pack then keeps every pixel as it is.
func Dither(picture *image.Gray, area image.Rectangle, src image.Image) {
	bounds := src.Bounds()
	if bounds.Empty() || area.Empty() {
		return
	}
	crop := bounds
	if bounds.Dx()*area.Dy() > bounds.Dy()*area.Dx() {
		w := bounds.Dy() * area.Dx() / area.Dy()
		crop.Min.X += (bounds.Dx() - w) / 2
		crop.Max.X = crop.Min.X + w
	} else {
		h := bounds.Dx() * area.Dy() / area.Dx()
		crop.Min.Y += (bounds.Dy() - h) / 2
		crop.Max.Y = crop.Min.Y + h
	}
	gray := image.NewGray(image.Rect(0, 0, area.Dx(), area.Dy()))
	xdraw.CatmullRom.Scale(gray, gray.Bounds(), src, crop, xdraw.Src, nil)

	var histogram [256]int
	for _, v := range gray.Pix {
		histogram[v]++
	}
	low, high := percentile(histogram, len(gray.Pix)/100), percentile(histogram, len(gray.Pix)-len(gray.Pix)/100)
	if high <= low {
		low, high = 0, 255
	}
	w, h := area.Dx(), area.Dy()
	values := make([]float64, w*h)
	for i, v := range gray.Pix {
		values[i] = min(max((float64(v)-float64(low))*255/float64(high-low), 0), 255)
	}
	for y := range h {
		start, end, step := 0, w, 1
		if y%2 == 1 {
			start, end, step = w-1, -1, -1
		}
		for x := start; x != end; x += step {
			i := y*w + x
			out := 0.0
			if values[i] >= 128 {
				out = 255
			}
			e := values[i] - out
			spread := func(dx, dy int, part float64) {
				nx, ny := x+dx*step, y+dy
				if nx >= 0 && nx < w && ny < h {
					values[ny*w+nx] += e * part
				}
			}
			spread(1, 0, 7.0/16)
			spread(-1, 1, 3.0/16)
			spread(0, 1, 5.0/16)
			spread(1, 1, 1.0/16)
			picture.Pix[picture.PixOffset(area.Min.X+x, area.Min.Y+y)] = uint8(out)
		}
	}
}

// percentile is the tone below which count pixels of histogram lie.
func percentile(histogram [256]int, count int) int {
	seen := 0
	for tone, n := range histogram {
		seen += n
		if seen > count {
			return tone
		}
	}
	return 255
}
