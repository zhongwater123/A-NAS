package photos_test

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"slices"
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
	tag := tiffTag{id: id, kind: 5, count: uint32(len(parts) / 2)}
	for _, part := range parts {
		tag.value = binary.LittleEndian.AppendUint32(tag.value, part)
	}
	return tag
}

// exifTags are the entries of a picture's EXIF: of its first directory and of
// the Exif and GPS directories, which are left out when empty. bigEndian turns
// the entries, as an iPhone writes them, but not the bytes of their values.
type exifTags struct {
	ifd0, exif, gps []tiffTag
	bigEndian       bool
}

// withEXIF puts an APP1 segment with the tags into a JPEG file.
func withEXIF(picture []byte, tags exifTags) []byte {
	order, mark := binary.AppendByteOrder(binary.LittleEndian), "Exif\x00\x00II"
	if tags.bigEndian {
		order, mark = binary.BigEndian, "Exif\x00\x00MM"
	}
	// A directory at an offset, followed by the values too long for its entries.
	directory := func(at int, entries ...tiffTag) []byte {
		slices.SortFunc(entries, func(a, b tiffTag) int { return cmp.Compare(a.id, b.id) })
		out, values := order.AppendUint16(nil, uint16(len(entries))), []byte(nil)
		valuesAt := at + 2 + 12*len(entries) + 4
		for _, entry := range entries {
			out = order.AppendUint16(order.AppendUint16(out, entry.id), entry.kind)
			out = order.AppendUint32(out, entry.count)
			if len(entry.value) <= 4 {
				out = append(append(out, entry.value...), make([]byte, 4-len(entry.value))...)
				continue
			}
			out = order.AppendUint32(out, uint32(valuesAt+len(values)))
			values = append(values, entry.value...)
			values = append(values, make([]byte, len(values)%2)...)
		}
		return append(order.AppendUint32(out, 0), values...)
	}
	first := func(exifAt, gpsAt int) []byte {
		entries := slices.Clone(tags.ifd0)
		if len(tags.exif) > 0 {
			entries = append(entries, tiffTag{0x8769, 4, 1, order.AppendUint32(nil, uint32(exifAt))})
		}
		if len(tags.gps) > 0 {
			entries = append(entries, tiffTag{0x8825, 4, 1, order.AppendUint32(nil, uint32(gpsAt))})
		}
		return directory(8, entries...)
	}
	exifAt := 8 + len(first(0, 0))
	exif := directory(exifAt, tags.exif...)
	gpsAt := exifAt + len(exif)
	header := order.AppendUint32(order.AppendUint16([]byte(mark), 42), 8)
	segment := slices.Concat(header, first(exifAt, gpsAt), exif, directory(gpsAt, tags.gps...))
	return slices.Concat(picture[:2], []byte{0xff, 0xe1}, binary.BigEndian.AppendUint16(nil, uint16(len(segment)+2)), segment, picture[2:])
}

// exifJPEG returns a w×h JPEG, its left half red and its right half blue,
// that records an orientation and when it was taken, with the offset from UTC
// when there is one.
func exifJPEG(t *testing.T, w, h int, orientation uint16, taken, offset string) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for x := range w {
		for y := range h {
			half := color.RGBA{R: 0xff, A: 0xff}
			if x >= w/2 {
				half = color.RGBA{B: 0xff, A: 0xff}
			}
			img.Set(x, y, half)
		}
	}
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatalf("encode JPEG: %v", err)
	}
	exif := []tiffTag{asciiTag(0x9003, taken)}
	if offset != "" {
		exif = append(exif, asciiTag(0x9011, offset))
	}
	return withEXIF(encoded.Bytes(), exifTags{ifd0: []tiffTag{{0x0112, 3, 1, []byte{byte(orientation), 0}}}, exif: exif})
}

// zeroedGPS is the GPS directory of a photo Android hands a browser: every
// value is there and none is left.
func zeroedGPS() []tiffTag {
	return []tiffTag{
		{id: 0x0001, kind: 2, count: 2, value: []byte{0, 0}},
		rationalTag(0x0002, 0, 0, 0, 0, 0, 0),
		{id: 0x0003, kind: 2, count: 2, value: []byte{0, 0}},
		rationalTag(0x0004, 0, 0, 0, 0, 0, 0),
		rationalTag(0x0006, 0, 0),
		{id: 0x001d, kind: 2, count: 11, value: make([]byte, 11)},
	}
}

// A photo lands on the day it was taken, whichever of its times its EXIF
// kept: an editing app leaves only IFD0's DateTime, some cameras write only
// DateTimeDigitized, and screenshots and chat pictures say it in their names.
func TestImportReadsWhenAPhotoWasTaken(t *testing.T) {
	service := openPhotos(t, newCatalogRoot(t), photos.Options{
		Now: newClock().Now, DisableCapacityReserve: true, Location: time.FixedZone("CST", 8*3600),
	})
	private, _ := libraries(t, service, alice)
	picture := func(tags exifTags) []byte { return withEXIF(jpegBytes(t), tags) }
	taken := time.Date(2026, 5, 1, 2, 0, 0, 0, time.UTC) // 10:00 in Shanghai
	const local = "2026:05:01 10:00:00"

	for _, tc := range []struct {
		name    string
		content []byte
		want    time.Time
	}{
		{"local.jpg", exifJPEG(t, 8, 8, 1, local, ""), taken},
		{"travelling.jpg", exifJPEG(t, 8, 8, 1, "2026:05:01 04:00:00", "+02:00"), taken},
		{"edited.jpg", picture(exifTags{ifd0: []tiffTag{asciiTag(0x0131, "Xingtu iOS 15.5.2"), asciiTag(0x0132, local)}}), taken},
		{"digitized.jpg", picture(exifTags{exif: []tiffTag{asciiTag(0x9004, local)}}), taken},
		{"digitized abroad.jpg", picture(exifTags{exif: []tiffTag{asciiTag(0x9004, "2026:05:01 12:00:00"), asciiTag(0x9012, "+10:00")}}), taken},
		{"without its place.jpg", picture(exifTags{exif: []tiffTag{asciiTag(0x9003, local)}, gps: zeroedGPS()}), taken},
		// DateTimeOriginal wins over the others and over the name.
		{"IMG_20240613_142009.jpg", picture(exifTags{ifd0: []tiffTag{asciiTag(0x0132, "2026:06:01 10:00:00")},
			exif: []tiffTag{asciiTag(0x9003, local), asciiTag(0x9004, "2026:05:02 10:00:00")}}), taken},
		{"Screenshot_20260501-100000.png", encodePNG(1), taken},
		{"IMG_20260501_100000_185.jpg", picture(exifTags{ifd0: []tiffTag{asciiTag(0x010f, "Arashi Vision")}}), taken},
		{"mmexport1777600800000.png", encodePNG(1), taken},
		{"微信图片_20260501100000.png", encodePNG(1), taken},
		{"no such day IMG_20260230_100000.png", encodePNG(1), time.Time{}},
		{"not yet IMG_20991231_100000.png", encodePNG(1), time.Time{}},
		{"1000049691.png", encodePNG(1), time.Time{}},
	} {
		var got time.Time
		if asset := importPhoto(t, service, alice, private.ID, "", tc.name, tc.content); asset.TakenAt != nil {
			got = *asset.TakenAt
		}
		if !got.Equal(tc.want) {
			t.Errorf("%s: taken at %v, want %v", tc.name, got, tc.want)
		}
	}
}
