package eink

import (
	"bytes"
	"embed"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/font/sfnt"
	"golang.org/x/image/math/fixed"
)

// The picture a screen draws (docs/specs/eink-screens.md, “设备与接口”):
// 800×480, one bit a pixel. The offline bar covers the bottom left, where
// the board's footer is, and leaves the companion's column alone.
const (
	Width      = 800
	Height     = 480
	BarWidth   = 592
	BarHeight  = 80
	PictureLen = Width * Height / 8
	BarLen     = BarWidth * BarHeight / 8
)

// FontDir is where Debian's fonts-noto-cjk keeps Noto Sans CJK, which the
// a-nas-host package depends on; the screens draw with its Simplified Chinese
// face. Nothing of the font is in the repository.
const FontDir = "/usr/share/fonts/opentype/noto"

// Row is one line of the board: what to do and how long is left.
type Row struct {
	Text   string
	When   string
	Urgent bool
}

// Fonts draws pictures for screens.
type Fonts struct {
	regular, bold *sfnt.Font
}

// LoadFonts reads Noto Sans CJK from dir and picks its Simplified Chinese
// face in both weights.
func LoadFonts(dir string) (*Fonts, error) {
	regular, err := cjkFace(filepath.Join(dir, "NotoSansCJK-Regular.ttc"))
	if err != nil {
		return nil, err
	}
	bold, err := cjkFace(filepath.Join(dir, "NotoSansCJK-Bold.ttc"))
	if err != nil {
		return nil, err
	}
	return &Fonts{regular: regular, bold: bold}, nil
}

func cjkFace(path string) (*sfnt.Font, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("e-ink font: %w", err)
	}
	collection, err := sfnt.ParseCollection(data)
	if err != nil {
		return nil, fmt.Errorf("e-ink font %s: %w", path, err)
	}
	var buffer sfnt.Buffer
	for i := range collection.NumFonts() {
		face, err := collection.Font(i)
		if err != nil {
			return nil, fmt.Errorf("e-ink font %s: %w", path, err)
		}
		if name, err := face.Name(&buffer, sfnt.NameIDFamily); err == nil && strings.HasSuffix(name, " SC") {
			return face, nil
		}
	}
	return nil, errors.New("e-ink font " + path + " has no Simplified Chinese face")
}

func (f *Fonts) face(bold bool, size float64) font.Face {
	source := f.regular
	if bold {
		source = f.bold
	}
	face, err := opentype.NewFace(source, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingNone})
	if err != nil {
		panic(err) // only for a size the code gives wrongly
	}
	return face
}

func width(face font.Face, text string) int { return font.MeasureString(face, text).Ceil() }

// text draws s with its baseline at y.
func text(dst draw.Image, face font.Face, ink color.Gray, x, y int, s string) {
	(&font.Drawer{Dst: dst, Src: image.NewUniform(ink), Face: face, Dot: fixed.P(x, y)}).DrawString(s)
}

// fit is the largest size from start down to low at which s fits in room.
func (f *Fonts) fit(bold bool, start, low float64, s string, room int) font.Face {
	for size := start; ; size -= 2 {
		face := f.face(bold, size)
		if size <= low || width(face, s) <= room {
			return face
		}
	}
}

// fitLine is fit, with s cut short and ended with “…” when it is still too
// wide at low, so that it never runs into what stands beside it.
func (f *Fonts) fitLine(bold bool, start, low float64, s string, room int) (font.Face, string) {
	face := f.fit(bold, start, low, s, room)
	if width(face, s) <= room {
		return face, s
	}
	runes := []rune(s)
	for n := len(runes) - 1; n > 0; n-- {
		if cut := string(runes[:n]) + "…"; width(face, cut) <= room {
			return face, cut
		}
	}
	return face, "…"
}

var (
	white = color.Gray{Y: 0xff}
	black = color.Gray{Y: 0}
)

// Board layout: the left column holds the rows and the footer, the right
// column is the companion's.
const (
	margin    = 32
	leftWidth = BarWidth
	rowTop    = 40
	rowHeight = 112
	footerY   = 448
)

// The companion's poses in the right column (internal/eink/pet/CREDITS.md):
// asleep, waiting, buried under leaves. Black is 0, white 255.
//
//go:embed pet/*.png
var petFiles embed.FS

const (
	petColumn = Width - margin - leftWidth // 176
	petBottom = Height - 8
)

// pet is the picture of a pose, or nil for one without a picture.
func pet(pose string) image.Image {
	data, err := petFiles.ReadFile("pet/" + pose + ".png")
	if err != nil {
		return nil
	}
	picture, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		panic(err) // the embedded pictures are the repository's own
	}
	return picture
}

// drawPet puts the pose bottom centre in the right column, and zz over the
// sleeping one, which the picture leaves out.
func (f *Fonts) drawPet(picture *image.Gray, pose string) {
	art := pet(pose)
	if art == nil {
		return
	}
	bounds := art.Bounds()
	x0 := leftWidth + (petColumn-bounds.Dx())/2
	y0 := petBottom - bounds.Dy()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if gray := color.GrayModel.Convert(art.At(x, y)).(color.Gray); gray.Y < 0x80 {
				picture.SetGray(x0+x-bounds.Min.X, y0+y-bounds.Min.Y, black)
			}
		}
	}
	if pose == "sleep" {
		text(picture, f.face(true, 22), black, x0+bounds.Dx()-40, y0-8, "z")
		text(picture, f.face(true, 30), black, x0+bounds.Dx()-20, y0-30, "z")
	}
}

// Board draws a board of to-dos: up to three rows, the most pressing first,
// urgent ones white on black; the rest counted at the bottom with the time
// of the update; empty when nothing is listed; the companion in its pose
// in the right column. A notice takes the place of the count.
func (f *Fonts) Board(rows []Row, more int, empty, pose, notice string, now time.Time) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, Width, Height))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(white), image.Point{}, draw.Src)
	if len(rows) == 0 {
		face := f.face(true, 56)
		text(picture, face, black, (leftWidth-width(face, empty))/2, 230, empty)
	}
	for i, row := range rows {
		top := rowTop + i*rowHeight
		ink := black
		if row.Urgent {
			draw.Draw(picture, image.Rect(margin-12, top, leftWidth-12, top+rowHeight-16), image.NewUniform(black), image.Point{}, draw.Src)
			ink = white
		}
		when := f.face(true, 40)
		whenWidth := width(when, row.When)
		title, words := f.rowTitle(row)
		baseline := top + rowHeight/2 + 12
		text(picture, title, ink, margin, baseline, words)
		text(picture, when, ink, leftWidth-margin-whenWidth, baseline, row.When)
		if i < len(rows)-1 && !row.Urgent && !rows[i+1].Urgent {
			for x := margin; x < leftWidth-margin; x += 8 {
				draw.Draw(picture, image.Rect(x, top+rowHeight-8, x+3, top+rowHeight-6), image.NewUniform(black), image.Point{}, draw.Src)
			}
		}
	}
	small := f.face(false, 28)
	switch {
	case notice != "":
		f.drawNotice(picture, notice)
	case more > 0:
		text(picture, small, black, margin, footerY, "另有 "+strconv.Itoa(more)+" 件")
	}
	updated := "更新 " + now.Format("15:04")
	text(picture, small, black, leftWidth-margin-width(small, updated), footerY, updated)
	f.drawPet(picture, pose)
	return picture
}

// rowTitle is a row's title as Board draws it, beside how long is left.
func (f *Fonts) rowTitle(row Row) (font.Face, string) {
	return f.fitLine(true, 56, 32, row.Text, leftWidth-margin*2-width(f.face(true, 40), row.When)-24)
}

// ShownRows are rows as Board draws them: each title cut short where the
// picture cuts it, so that words past the “…” are not what a screen shows.
func (f *Fonts) ShownRows(rows []Row) []Row {
	shown := slices.Clone(rows)
	for i := range shown {
		_, shown[i].Text = f.rowTitle(shown[i])
	}
	return shown
}

// MorningPage is what the morning page says (family.MorningPage).
type MorningPage struct {
	Date, Weekday, Term string
	Lines               []string
	Urgent              bool
	Yesterday           string
}

// Morning page layout: the date over a rule, the lines of today, a dotted
// rule, the yesterday line, and the footer.
const (
	morningRule      = 80
	morningLineTop   = 96
	morningLinePitch = 64
	morningYesterday = 340
)

// Morning draws the morning page: the date and weekday, the solar term in a
// black tag; what is on today, the first line white on black when urgent;
// what happened yesterday; when the board comes back and the time of the
// update at the bottom; the companion in its pose. A notice takes the place
// of when the board comes back.
func (f *Fonts) Morning(page MorningPage, until, pose, notice string, now time.Time) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, Width, Height))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(white), image.Point{}, draw.Src)
	right := leftWidth - margin
	date := f.face(true, 44)
	text(picture, date, black, margin, 60, page.Date)
	text(picture, f.face(false, 28), black, margin+width(date, page.Date)+14, 60, page.Weekday)
	if page.Term != "" {
		tag := f.face(true, 28)
		x0 := right - width(tag, page.Term) - 24
		draw.Draw(picture, image.Rect(x0, 22, right, 68), image.NewUniform(black), image.Point{}, draw.Src)
		text(picture, tag, white, x0+12, 56, page.Term)
	}
	draw.Draw(picture, image.Rect(margin, morningRule, right, morningRule+3), image.NewUniform(black), image.Point{}, draw.Src)
	for i, line := range page.Lines {
		top := morningLineTop + i*morningLinePitch
		ink := black
		if i == 0 && page.Urgent {
			draw.Draw(picture, image.Rect(margin-12, top, right+20, top+morningLinePitch-8), image.NewUniform(black), image.Point{}, draw.Src)
			ink = white
		}
		face, words := f.morningLine(line)
		text(picture, face, ink, margin, top+44, words)
	}
	for x := margin; x < right; x += 8 {
		draw.Draw(picture, image.Rect(x, morningYesterday-48, x+3, morningYesterday-46), image.NewUniform(black), image.Point{}, draw.Src)
	}
	label := f.face(true, 30)
	text(picture, label, black, margin, morningYesterday, morningYesterdayLabel)
	yesterday, words := f.morningYesterdayLine(page.Yesterday)
	text(picture, yesterday, black, morningYesterdayStart(label), morningYesterday, words)
	small := f.face(false, 24)
	if notice != "" {
		f.drawNotice(picture, notice)
	} else {
		text(picture, small, black, margin, footerY, until)
	}
	updated := "更新 " + now.Format("15:04")
	text(picture, small, black, right-width(small, updated), footerY, updated)
	f.drawPet(picture, pose)
	return picture
}

// morningYesterdayLabel heads the yesterday line, which starts after it.
const morningYesterdayLabel = "昨天"

func morningYesterdayStart(label font.Face) int {
	return margin + width(label, morningYesterdayLabel) + 14
}

// morningLine is a line of today as Morning draws it.
func (f *Fonts) morningLine(line string) (font.Face, string) {
	return f.fitLine(true, 40, 28, line, leftWidth-margin*2)
}

// morningYesterdayLine is the yesterday line as Morning draws it.
func (f *Fonts) morningYesterdayLine(s string) (font.Face, string) {
	return f.fitLine(false, 30, 22, s, leftWidth-margin-morningYesterdayStart(f.face(true, 30)))
}

// ShownMorning is page as Morning draws it, its lines cut short where the
// picture cuts them.
func (f *Fonts) ShownMorning(page MorningPage) MorningPage {
	page.Lines = slices.Clone(page.Lines)
	for i, line := range page.Lines {
		_, page.Lines[i] = f.morningLine(line)
	}
	_, page.Yesterday = f.morningYesterdayLine(page.Yesterday)
	return page
}

// drawNotice puts something someone should look at, such as 需要管理员看一下,
// in a black tag at the bottom left, where the offline bar would go.
func (f *Fonts) drawNotice(picture *image.Gray, notice string) {
	face, words := f.fitLine(true, 28, 20, notice, leftWidth-margin*2-160)
	x1 := margin + width(face, words) + 24
	draw.Draw(picture, image.Rect(margin-12, footerY-34, x1, footerY+12), image.NewUniform(black), image.Point{}, draw.Src)
	text(picture, face, white, margin, footerY, words)
}

// BabyPage is what a baby screen says (family.BabyPage).
type BabyPage struct {
	Name, Age, Next, Moment string
	Today                   bool
}

// Baby page layout: the name over a rule, the age, the next milestone and
// a moment, across the whole width: the baby page has no companion.
const (
	babyRule   = 124
	babyAge    = 214
	babyNext   = 252
	babyMoment = 392
)

// Baby draws a baby's page: the name, a rule, the age large, the next
// milestone (white on black when it is today), a moment from this day in
// the past, and the time of the update at the bottom right. A notice goes
// at the bottom left.
func (f *Fonts) Baby(page BabyPage, notice string, now time.Time) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, Width, Height))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(white), image.Point{}, draw.Src)
	right := Width - margin
	line := func(style lineStyle, s string, ink color.Gray, y int) {
		face, words := f.babyLine(style, s)
		text(picture, face, ink, margin, y, words)
	}
	if page.Name != "" {
		line(babyNameStyle, page.Name, black, 96)
		draw.Draw(picture, image.Rect(margin, babyRule, right, babyRule+3), image.NewUniform(black), image.Point{}, draw.Src)
	}
	line(babyAgeStyle, page.Age, black, babyAge)
	if page.Next != "" {
		ink := black
		if page.Today {
			draw.Draw(picture, image.Rect(margin-12, babyNext, right+12, babyNext+76), image.NewUniform(black), image.Point{}, draw.Src)
			ink = white
		}
		line(babyNextStyle, page.Next, ink, babyNext+54)
	}
	if page.Moment != "" {
		line(babyMomentStyle, page.Moment, black, babyMoment)
	}
	if notice != "" {
		f.drawNotice(picture, notice)
	}
	small := f.face(false, 24)
	updated := "更新 " + now.Format("15:04")
	text(picture, small, black, right-width(small, updated), footerY, updated)
	return picture
}

// lineStyle is how a line across the page is set: bold or not, the size it
// starts at and the smallest it shrinks to before its words are cut short.
type lineStyle struct {
	bold       bool
	start, low float64
}

var (
	babyNameStyle   = lineStyle{bold: true, start: 64, low: 40}
	babyAgeStyle    = lineStyle{bold: true, start: 56, low: 32}
	babyNextStyle   = lineStyle{bold: true, start: 44, low: 28}
	babyMomentStyle = lineStyle{bold: false, start: 34, low: 22}
)

// babyLine is a line of the baby page as Baby draws it, across the width.
func (f *Fonts) babyLine(style lineStyle, s string) (font.Face, string) {
	return f.fitLine(style.bold, style.start, style.low, s, Width-margin*2)
}

// ShownBaby is page as Baby draws it, its lines cut short where the picture
// cuts them.
func (f *Fonts) ShownBaby(page BabyPage) BabyPage {
	_, page.Name = f.babyLine(babyNameStyle, page.Name)
	_, page.Age = f.babyLine(babyAgeStyle, page.Age)
	_, page.Next = f.babyLine(babyNextStyle, page.Next)
	_, page.Moment = f.babyLine(babyMomentStyle, page.Moment)
	return page
}

// Bar draws the offline bar: white on black, 停止更新 · 画面停在 M月D日 HH:MM,
// the time being when the screen last heard from the NAS.
func (f *Fonts) Bar(now time.Time) *image.Gray {
	bar := image.NewGray(image.Rect(0, 0, BarWidth, BarHeight))
	draw.Draw(bar, bar.Bounds(), image.NewUniform(black), image.Point{}, draw.Src)
	words := fmt.Sprintf("停止更新 · 画面停在 %d月%d日 %s", int(now.Month()), now.Day(), now.Format("15:04"))
	face := f.fit(true, 32, 20, words, BarWidth-margin*2)
	text(bar, face, white, margin, BarHeight/2+11, words)
	return bar
}

// Pack turns a picture into the bytes a screen draws: rows top to bottom,
// pixels left to right, the high bit first, 1 white and 0 black. Grey that
// the font's edges leave is white from half way up.
func Pack(picture *image.Gray) []byte {
	bounds := picture.Bounds()
	out := make([]byte, bounds.Dx()*bounds.Dy()/8)
	for y := range bounds.Dy() {
		for x := range bounds.Dx() {
			if picture.GrayAt(bounds.Min.X+x, bounds.Min.Y+y).Y >= 0x80 {
				i := y*bounds.Dx() + x
				out[i/8] |= 0x80 >> (i % 8)
			}
		}
	}
	return out
}
