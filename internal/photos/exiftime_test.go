package photos_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/jpeg"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// tiffTag is one EXIF entry: its tag, TIFF type, count and value bytes.
type tiffTag struct {
	id    uint16
	kind  uint16
	count uint32
	value []byte
}

func asciiTag(id uint16, text string) tiffTag {
	return tiffTag{id: id, kind: 2, count: uint32(len(text) + 1), value: []byte(text + "\x00")}
}

// rationalTag records unsigned rationals as numerator, denominator pairs.
func rationalTag(id uint16, parts ...uint32) tiffTag {
	value := make([]byte, 4*len(parts))
	for i, part := range parts {
		binary.LittleEndian.PutUint32(value[4*i:], part)
	}
	return tiffTag{id: id, kind: 5, count: uint32(len(parts) / 2), value: value}
}

// exifTagsJPEG returns a small JPEG whose EXIF holds the given IFD0, Exif IFD
// and GPS IFD entries; an empty directory is left out.
func exifTagsJPEG(t *testing.T, ifd0, exif, gps []tiffTag) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 16, 12)), nil); err != nil {
		t.Fatalf("encode JPEG: %v", err)
	}
	le := binary.LittleEndian
	size := func(entries []tiffTag) uint32 { return uint32(2 + 12*len(entries) + 4) }
	ifd0 = slices.Clone(ifd0)
	exifAt, gpsAt := uint32(0), uint32(0)
	pointer := func(id uint16) tiffTag { return tiffTag{id: id, kind: 4, count: 1, value: make([]byte, 4)} }
	if len(exif) > 0 {
		ifd0 = append(ifd0, pointer(0x8769))
	}
	if len(gps) > 0 {
		ifd0 = append(ifd0, pointer(0x8825))
	}
	next := 8 + size(ifd0)
	if len(exif) > 0 {
		exifAt, next = next, next+size(exif)
	}
	if len(gps) > 0 {
		gpsAt, next = next, next+size(gps)
	}
	for i := range ifd0 {
		switch ifd0[i].id {
		case 0x8769:
			le.PutUint32(ifd0[i].value, exifAt)
		case 0x8825:
			le.PutUint32(ifd0[i].value, gpsAt)
		}
	}
	var tiff, data bytes.Buffer
	write := func(values ...any) {
		for _, value := range values {
			_ = binary.Write(&tiff, le, value)
		}
	}
	directory := func(entries []tiffTag) {
		entries = slices.Clone(entries)
		slices.SortFunc(entries, func(a, b tiffTag) int { return int(a.id) - int(b.id) })
		write(uint16(len(entries)))
		for _, entry := range entries {
			write(entry.id, entry.kind, entry.count)
			if len(entry.value) <= 4 {
				var inline [4]byte
				copy(inline[:], entry.value)
				write(inline)
				continue
			}
			write(next + uint32(data.Len()))
			data.Write(entry.value)
			if data.Len()%2 == 1 {
				data.WriteByte(0)
			}
		}
		write(uint32(0))
	}
	write([]byte("II"), uint16(42), uint32(8))
	directory(ifd0)
	if len(exif) > 0 {
		directory(exif)
	}
	if len(gps) > 0 {
		directory(gps)
	}
	tiff.Write(data.Bytes())

	app1 := append([]byte("Exif\x00\x00"), tiff.Bytes()...)
	var out bytes.Buffer
	out.Write(encoded.Bytes()[:2])
	out.Write([]byte{0xff, 0xe1})
	_ = binary.Write(&out, binary.BigEndian, uint16(len(app1)+2))
	out.Write(app1)
	out.Write(encoded.Bytes()[2:])
	return out.Bytes()
}

func shanghaiService(t *testing.T) *photos.Service {
	t.Helper()
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{
		Now: newClock().Now, DisableCapacityReserve: true, Location: time.FixedZone("CST", 8*3600),
	})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service
}

// A photo without DateTimeOriginal still lands on the day it was taken: an
// editing app that keeps only IFD0's DateTime, a camera that writes only
// DateTimeDigitized, and screenshots and chat pictures named by their time.
func TestImportFallsBackToOtherEXIFTimesAndTheFileName(t *testing.T) {
	service := shanghaiService(t)
	private, _ := libraries(t, service, alice)
	// 2026-05-01 10:00:00 Shanghai time.
	want := time.Date(2026, 5, 1, 2, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		name    string
		content []byte
		want    time.Time
	}{
		{"edited.jpg", exifTagsJPEG(t, []tiffTag{asciiTag(0x0131, "Xingtu iOS 15.5.2"), asciiTag(0x0132, "2026:05:01 10:00:00")}, nil, nil), want},
		{"digitized.jpg", exifTagsJPEG(t, nil, []tiffTag{asciiTag(0x9004, "2026:05:01 10:00:00")}, nil), want},
		{"offset.jpg", exifTagsJPEG(t, nil, []tiffTag{asciiTag(0x9004, "2026:05:01 12:00:00"), asciiTag(0x9012, "+10:00")}, nil), want},
		// DateTimeOriginal wins over the others and over the name.
		{"IMG_20240613_142009.jpg", exifTagsJPEG(t, []tiffTag{asciiTag(0x0132, "2026:06:01 10:00:00")},
			[]tiffTag{asciiTag(0x9003, "2026:05:01 10:00:00"), asciiTag(0x9004, "2026:05:02 10:00:00")}, nil), want},
		{"Screenshot_20260501-100000.png", pngBytes(t, 1), want},
		{"IMG_20260501_100000_185.jpg", exifTagsJPEG(t, []tiffTag{asciiTag(0x010f, "Arashi Vision")}, nil, nil), want},
		{"mmexport1777600800000.png", pngBytes(t, 2), want},
		{"微信图片_20260501100000.png", pngBytes(t, 3), want},
		{"IMG_20261332_250000.png", pngBytes(t, 4), time.Time{}},
		{"IMG_20991231_100000.png", pngBytes(t, 5), time.Time{}},
		{"1000049691.png", pngBytes(t, 6), time.Time{}},
	} {
		asset := importPhoto(t, service, alice, private.ID, "", tc.name, tc.content)
		switch {
		case tc.want.IsZero() && asset.TakenAt != nil:
			t.Errorf("%s: TakenAt = %v, want none", tc.name, asset.TakenAt)
		case !tc.want.IsZero() && (asset.TakenAt == nil || !asset.TakenAt.Equal(tc.want)):
			t.Errorf("%s: TakenAt = %v, want %v", tc.name, asset.TakenAt, tc.want)
		}
	}
}

// Android zeroes every GPS value of a photo it hands a browser. The photo
// says so, the place index gets nothing, and the rest of its EXIF still
// reads; a camera without a fix is not taken for one.
func TestALocationThePhoneRemovedIsMarked(t *testing.T) {
	ctx := context.Background()
	service := shanghaiService(t)
	private, _ := libraries(t, service, alice)
	camera := []tiffTag{asciiTag(0x010f, "Xiaomi"), asciiTag(0x0110, "Xiaomi Civi 4 Pro")}
	taken := []tiffTag{asciiTag(0x9003, "2026:08:06 19:34:55"), asciiTag(0x9011, "+08:00")}
	zeroed := []tiffTag{
		{id: 0x0001, kind: 2, count: 2, value: []byte{0, 0}},
		rationalTag(0x0002, 0, 0, 0, 0, 0, 0),
		{id: 0x0003, kind: 2, count: 2, value: []byte{0, 0}},
		rationalTag(0x0004, 0, 0, 0, 0, 0, 0),
		rationalTag(0x0006, 0, 0),
		{id: 0x001d, kind: 2, count: 11, value: make([]byte, 11)},
	}
	noFix := []tiffTag{
		{id: 0x0000, kind: 1, count: 4, value: []byte{2, 3, 0, 0}},
		asciiTag(0x0001, "S"),
		rationalTag(0x0002, 0, 1, 0, 1, 0, 1),
		asciiTag(0x0003, "W"),
		rationalTag(0x0004, 0, 1, 0, 1, 0, 1),
	}

	removed := importPhoto(t, service, alice, private.ID, "", "1000049691.jpg", exifTagsJPEG(t, camera, taken, zeroed))
	if !removed.LocationRemoved {
		t.Fatalf("zeroed GPS: LocationRemoved = false")
	}
	if want := time.Date(2026, 8, 6, 11, 34, 55, 0, time.UTC); removed.TakenAt == nil || !removed.TakenAt.Equal(want) {
		t.Fatalf("zeroed GPS: TakenAt = %v, want %v", removed.TakenAt, want)
	}
	metadata, err := service.Metadata(ctx, alice, removed.ID)
	if err != nil {
		t.Fatalf("Metadata() error = %v", err)
	}
	if metadata.Location != nil || !strings.Contains(string(metadata.EXIF), "Xiaomi Civi 4 Pro") ||
		!strings.Contains(string(metadata.EXIF), `"exif"`) {
		t.Fatalf("zeroed GPS: metadata = %+v %s, want the camera and capture time without a location", metadata.Location, metadata.EXIF)
	}
	got, err := service.Get(ctx, alice, removed.ID)
	if err != nil || !got.LocationRemoved {
		t.Fatalf("Get() = %+v, %v; want LocationRemoved kept", got, err)
	}

	for name, gps := range map[string][]tiffTag{"no-fix.jpg": noFix, "no-gps.jpg": nil} {
		asset := importPhoto(t, service, alice, private.ID, "", name, exifTagsJPEG(t, camera, taken, gps))
		if asset.LocationRemoved {
			t.Errorf("%s: LocationRemoved = true", name)
		}
	}
	located := importPhoto(t, service, alice, private.ID, "", "located.jpg",
		gpsJPEG(t, [3]uint32{36, 4, 1}, "N", [3]uint32{120, 22, 59}, "E", 1250))
	if located.LocationRemoved {
		t.Errorf("located.jpg: LocationRemoved = true")
	}
}
