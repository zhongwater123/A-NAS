package photos

import (
	"bytes"
	"testing"
)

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
