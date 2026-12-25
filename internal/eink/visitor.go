package eink

import (
	"image"
	"image/draw"
	"time"

	"rsc.io/qr"
)

// VisitorPage is what the screens show in visitor mode (family.VisitorPage):
// the guests' Wi-Fi, its password (empty for an open network), the QR code
// that joins it, and when the screens turn back (HH:MM).
type VisitorPage struct {
	SSID, Password, QR, Until string
}

// Visitor page layout: the QR code fills the left, as large as the height
// allows with its quiet zone; the words stand to its right.
const (
	visitorQuiet = 4 // modules of white around the code, as the QR standard asks
	visitorQRBox = 432
)

// openNetwork stands where the password goes when the network has none.
const openNetwork = "不用密码"

// Visitor draws the visitor page: the QR code a phone camera offers to join
// with one tap, the network's name and password large enough to type from
// across the hall, and when the screens turn back at the bottom right. A
// notice goes above that, in the words' column. The page has no companion.
func (f *Fonts) Visitor(page VisitorPage, notice string, now time.Time) *image.Gray {
	picture := image.NewGray(image.Rect(0, 0, Width, Height))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(white), image.Point{}, draw.Src)
	left := margin
	if code, err := qr.Encode(page.QR, qr.M); err == nil {
		modules := code.Size + 2*visitorQuiet
		scale := visitorQRBox / modules
		x0, y0 := margin-visitorQuiet*scale/2, (Height-modules*scale)/2
		for y := range code.Size {
			for x := range code.Size {
				if code.Black(x, y) {
					px, py := x0+(x+visitorQuiet)*scale, y0+(y+visitorQuiet)*scale
					draw.Draw(picture, image.Rect(px, py, px+scale, py+scale), image.NewUniform(black), image.Point{}, draw.Src)
				}
			}
		}
		left = x0 + modules*scale + margin/2
	}
	room := Width - margin - left
	put := func(bold bool, start, low float64, s string, y int) {
		face, words := f.fitLine(bold, start, low, s, room)
		text(picture, face, black, left, y, words)
	}
	put(true, 44, 28, "欢迎来家里", 76)
	put(false, 28, 20, "手机相机扫左边的码", 122)
	put(false, 28, 20, "点一下就能连上 Wi-Fi", 158)
	put(false, 24, 20, "Wi-Fi", 214)
	put(true, 40, 24, page.SSID, 258)
	key := page.Password
	if key == "" {
		key = openNetwork
	}
	put(false, 24, 20, "密码", 300)
	put(true, 40, 24, key, 344)
	small := f.face(false, 24)
	back := page.Until + " 换回平时的画面"
	text(picture, small, black, Width-margin-width(small, back), footerY, back)
	if notice != "" {
		face, words := f.fitLine(true, 24, 18, notice, room-24)
		draw.Draw(picture, image.Rect(left-12, footerY-70, left+width(face, words)+12, footerY-36), image.NewUniform(black), image.Point{}, draw.Src)
		text(picture, face, white, left, footerY-44, words)
	}
	return picture
}
