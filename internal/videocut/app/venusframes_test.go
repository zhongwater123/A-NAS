package app

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// Two requests keeping the same instant at once (#963 review): each writes
// a file of its own, the kept frame is one of them whole, and nothing is
// left half written beside it.
func TestFramesKeptAtOnceAreEachWhole(t *testing.T) {
	root := t.TempDir()
	frames := [][]byte{bytes.Repeat([]byte("a"), 1<<16), bytes.Repeat([]byte("b"), 1<<16)}
	var wg sync.WaitGroup
	for range 8 {
		for _, frame := range frames {
			wg.Go(func() {
				if err := keepFrame(root, "project:p", "asset@0.jpg", frame); err != nil {
					t.Error(err)
				}
			})
		}
	}
	wg.Wait()
	kept, err := readKeptFrame(root, "project:p", "asset@0.jpg")
	if err != nil || !bytes.Equal(kept, frames[0]) && !bytes.Equal(kept, frames[1]) {
		t.Fatalf("kept %d bytes, %v", len(kept), err)
	}
	left, err := os.ReadDir(filepath.Join(proxyDir(root, "project:p"), framesDir))
	if err != nil || len(left) != 1 {
		t.Fatalf("left %v, %v", left, err)
	}
}
