package photos

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// xmpPacket is an XMP element that declares Google's namespaces as c, d and i.
func xmpPacket(attributes, content string) []byte {
	return []byte(`<x xmlns:c="http://ns.google.com/photos/1.0/camera/" xmlns:d="http://ns.google.com/photos/1.0/container/"` +
		` xmlns:i="http://ns.google.com/photos/1.0/container/item/" ` + attributes + `>` + content)
}

// A photo that says it carries a motion clip gives the clip's length or is
// refused, so that an import never drops a clip silently; any other is a
// plain photo.
func TestMotionPhotosDeclareTheirClip(t *testing.T) {
	directory := func(mime, length string) string {
		return `<c:MotionPhoto>1</c:MotionPhoto><d:Directory><d:Item i:Semantic="Primary"/><d:Item i:Semantic="GainMap" i:Length="80"/>` +
			`<d:Item i:Semantic="MotionPhoto" i:Mime="` + mime + `" i:Length="` + length + `"/></d:Directory></x>`
	}
	for _, tc := range []struct {
		name            string
		xmp             []byte
		length          int64
		marked, refused bool
	}{
		{name: "older format", xmp: xmpPacket(`c:MicroVideo="1" c:MicroVideoOffset="40"`, "</x>"), length: 40, marked: true},
		{name: "newer format after a gain map", xmp: xmpPacket("", directory("video/mp4", "1234")), length: 1234, marked: true},
		{name: "another namespace", xmp: []byte(`<x xmlns:c="wrong" c:MicroVideo="1" c:MicroVideoOffset="123"/>`)},
		{name: "motion turned off", xmp: xmpPacket(`c:MotionPhoto="0" c:MicroVideo="1" c:MicroVideoOffset="123"`, "</x>")},
		{name: "negative length", xmp: xmpPacket(`c:MicroVideo="1" c:MicroVideoOffset="-1"`, "</x>"), marked: true, refused: true},
		{name: "endless length", xmp: xmpPacket(`c:MicroVideo="1" c:MicroVideoOffset="99999999999999999999"`, "</x>"), marked: true, refused: true},
		{name: "no directory", xmp: xmpPacket(`c:MotionPhoto="1"`, "</x>"), marked: true, refused: true},
		{name: "a clip that is a picture", xmp: xmpPacket("", directory("image/jpeg", "1234")), marked: true, refused: true},
		{name: "broken XML", xmp: xmpPacket(`c:MotionPhoto="1"`, "<broken>"), marked: true, refused: true},
	} {
		length, marked, err := motionLength(tc.xmp)
		if length != tc.length || marked != tc.marked || errors.Is(err, ErrInvalidMotion) != tc.refused {
			t.Errorf("%s: %d bytes, marked %t, %v; want %d, %t, refused %t", tc.name, length, marked, err, tc.length, tc.marked, tc.refused)
		}
	}
}

func FuzzMotionMetadata(f *testing.F) {
	f.Add(xmpPacket(`c:MicroVideo="1" c:MicroVideoOffset="40"`, "</x>"))
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 65535 {
			return
		}
		_, _, _ = motionLength(data)
	})
}

func box(kind string, body ...[]byte) []byte {
	data := bytes.Join(body, nil)
	out := binary.BigEndian.AppendUint32(nil, uint32(8+len(data)))
	return append(append(out, kind...), data...)
}

func dimensions(w, h uint32) []byte {
	return box("ispe", binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(make([]byte, 4), w), h))
}

// primaryGridHEIF is a w×h grid image whose primary item uses property 2, not
// the first tile's 64x64 property, and a quarter turn. Version 1 boxes carry
// 32-bit item IDs and 15-bit property indices.
func primaryGridHEIF(version byte, w, h uint32) []byte {
	pitm := []byte{0, 0, 0, 0, 0, 2}
	ipma := []byte{0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 2, 2, 3}
	if version == 1 {
		pitm = []byte{1, 0, 0, 0, 0, 0, 0, 2}
		ipma = []byte{1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 2, 0x80, 2, 0, 3}
	}
	properties := box("ipco", dimensions(64, 64), dimensions(w, h), box("irot", []byte{1}))
	return append(box("ftyp", []byte("heic\x00\x00\x00\x00heic")),
		box("meta", make([]byte, 4), box("pitm", pitm), box("iprp", properties, box("ipma", ipma)))...)
}

func readHEIFDimensions(t *testing.T, data []byte) (int, int, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "primary.heic")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	return heifDimensions(file)
}

func TestHEIFUsesPrimaryPropertiesAndDisplayRotation(t *testing.T) {
	whole := primaryGridHEIF(0, 4000, 3000)
	for _, tc := range []struct {
		name string
		data []byte
		w, h int
		want error
	}{
		{"version 0", whole, 3000, 4000, nil},
		{"version 1", primaryGridHEIF(1, 4000, 3000), 3000, 4000, nil},
		{"cut off", whole[:len(whole)-1], 0, 0, ErrUnsupportedType},
		{"over the pixel limit", primaryGridHEIF(0, maxImagePixels, 2), 0, 0, ErrTooLarge},
	} {
		if w, h, err := readHEIFDimensions(t, tc.data); w != tc.w || h != tc.h || !errors.Is(err, tc.want) {
			t.Errorf("%s: %dx%d, %v; want %dx%d, %v", tc.name, w, h, err, tc.w, tc.h, tc.want)
		}
	}
}

func FuzzHeifDimensions(f *testing.F) {
	for _, version := range []byte{0, 1} {
		data := primaryGridHEIF(version, 4000, 3000)
		f.Add(data)
		f.Add(data[:len(data)-1])
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		w, h, err := readHEIFDimensions(t, data)
		switch {
		case errors.Is(err, ErrUnsupportedType), errors.Is(err, ErrTooLarge):
		case err != nil:
			t.Fatalf("unexpected error %v", err)
		case w <= 0 || h <= 0 || int64(w)*int64(h) > maxImagePixels:
			t.Fatalf("dimensions %dx%d", w, h)
		}
	})
}

// The photo service decodes what it stored itself: detected boxes and the
// corners of faces, in 65,535ths of the image. Whatever bytes a damaged
// database holds, decoding returns values or an error, never panics, and
// what it accepts encodes back to the same bytes (#223).
func FuzzStoredBoxes(f *testing.F) {
	f.Add(encodeBoxes([]Box{{Class: 62, Score: 0.875, X0: 0.25, Y0: 0.5, X1: 0.75, Y1: 1}, {Class: 365, Score: 0.05, X1: 0.001, Y1: 0.002}}))
	f.Add(encodeBoxes(nil))
	f.Add([]byte{})
	f.Add([]byte{boxesVersion, 1, 2, 3})
	f.Add([]byte{boxesVersion + 1})
	f.Fuzz(func(t *testing.T, data []byte) {
		boxes, err := decodeBoxes(data)
		if err != nil {
			return
		}
		if again := encodeBoxes(boxes); !bytes.Equal(again, data) {
			t.Fatalf("decoded %+v from %x, which encodes to %x", boxes, data, again)
		}
	})
}

func FuzzStoredFractions(f *testing.F) {
	f.Add(encodeFractions([]float32{0, 0.25, 0.5, 1}))
	f.Add([]byte{occurrenceVersion})
	f.Add([]byte{occurrenceVersion + 1, 0xff, 0xff})
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, data []byte) {
		// The count that fits an odd length; even lengths are malformed.
		values, err := decodeFractions(data, (len(data)-1)/2)
		if err != nil {
			return
		}
		if again := encodeFractions(values); !bytes.Equal(again, data) {
			t.Fatalf("decoded %v from %x, which encodes to %x", values, data, again)
		}
	})
}
