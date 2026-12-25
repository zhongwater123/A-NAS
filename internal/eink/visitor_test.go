package eink

import (
	"image"
	"strings"
	"testing"
	"time"

	"rsc.io/qr"
)

// The visitor page carries the QR code module for module, at a whole number
// of pixels each, inside the picture, with its quiet zone white; the words
// stand to its right and a notice changes the picture.
func TestVisitorPicture(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 12, 11, 15, 0, 0, 0, time.Local)
	page := VisitorPage{SSID: "家里的访客网络", Password: "fixture-password",
		QR: "WIFI:T:WPA;S:家里的访客网络;P:fixture-password;;", Until: "19:00"}
	picture := f.Visitor(page, "", now)
	if picture.Bounds() != image.Rect(0, 0, Width, Height) {
		t.Fatalf("bounds %v", picture.Bounds())
	}
	code, err := qr.Encode(page.QR, qr.M)
	if err != nil {
		t.Fatal(err)
	}
	modules := code.Size + 2*visitorQuiet
	scale := visitorQRBox / modules
	if scale < 8 {
		t.Fatalf("modules of %d pixels are too small for a phone across a hall", scale)
	}
	x0, y0 := margin-visitorQuiet*scale/2, (Height-modules*scale)/2
	if x0 < 0 || y0 < 0 || x0+modules*scale > Width || y0+modules*scale > Height {
		t.Fatalf("the code runs off the picture: %d,%d at %d×%d", x0, y0, modules, scale)
	}
	for y := -visitorQuiet; y < code.Size+visitorQuiet; y++ {
		for x := -visitorQuiet; x < code.Size+visitorQuiet; x++ {
			px, py := x0+(x+visitorQuiet)*scale+scale/2, y0+(y+visitorQuiet)*scale+scale/2
			if dark := picture.GrayAt(px, py).Y < 0x80; dark != code.Black(x, y) {
				t.Fatalf("module %d,%d: dark %v, want %v", x, y, dark, code.Black(x, y))
			}
		}
	}
	words := image.Rect(x0+modules*scale, 0, Width, Height)
	if blackIn(picture, words) == 0 {
		t.Fatal("no words beside the code")
	}
	if blackIn(f.Visitor(page, "NAS 需要管理员看一下", now), words) <= blackIn(picture, words) {
		t.Fatal("the notice draws nothing")
	}
	// The longest Wi-Fi the settings take, every character escaped: the code
	// is at its densest, and still drawn whole at 6 pixels a module.
	longest := page
	longest.SSID, longest.Password = strings.Repeat(";", 32), strings.Repeat(";", 63)
	longest.QR = "WIFI:T:WPA;S:" + strings.Repeat(`\;`, 32) + ";P:" + strings.Repeat(`\;`, 63) + ";;"
	dense, err := qr.Encode(longest.QR, qr.M)
	if err != nil {
		t.Fatal(err)
	}
	if scale := visitorQRBox / (dense.Size + 2*visitorQuiet); scale != 6 {
		t.Fatalf("the longest Wi-Fi draws modules of %d pixels, the spec says 6", scale)
	}
	if blackIn(f.Visitor(longest, "", now), image.Rect(0, 0, Width/2, Height)) == 0 {
		t.Fatal("the longest Wi-Fi draws no code")
	}
	open := page
	open.Password, open.QR = "", "WIFI:T:nopass;S:家里的访客网络;;"
	if blackIn(f.Visitor(open, "", now), words) == blackIn(picture, words) {
		t.Fatal("an open network reads the same as one with a password")
	}
}
