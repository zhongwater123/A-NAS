package app

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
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
	kept, err := readKeptFrame(root, "project:p", "asset@0.jpg", time.Now())
	if err != nil || !bytes.Equal(kept, frames[0]) && !bytes.Equal(kept, frames[1]) {
		t.Fatalf("kept %d bytes, %v", len(kept), err)
	}
	left, err := os.ReadDir(filepath.Join(proxyDir(root, "project:p"), framesDir))
	if err != nil || len(left) != 1 {
		t.Fatalf("left %v, %v", left, err)
	}
}

// Kept frames past the budget go, those used least recently first, down to
// three quarters of it (#963 review): a frame read is used.
func TestKeptFramesStayWithinTheirBudget(t *testing.T) {
	root := t.TempDir()
	frame := bytes.Repeat([]byte("f"), 100)
	day := time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	for i := range 10 {
		name := fmt.Sprintf("asset@%d.jpg", i)
		if err := keepFrame(root, "project:p", name, frame); err != nil {
			t.Fatal(err)
		}
		at := day.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(filepath.Join(proxyDir(root, "project:p"), framesDir, name), at, at); err != nil {
			t.Fatal(err)
		}
	}
	// The oldest is read: it is used last now.
	if _, err := readKeptFrame(root, "project:p", "asset@0.jpg", day.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := trimFrames(root, "project:p", 1000); err != nil {
		t.Fatal(err)
	}
	if left := keptNames(t, root); len(left) != 10 {
		t.Fatalf("within the budget, left %v", left)
	}
	if err := trimFrames(root, "project:p", 800); err != nil {
		t.Fatal(err)
	}
	want := []string{"asset@0.jpg", "asset@5.jpg", "asset@6.jpg", "asset@7.jpg", "asset@8.jpg", "asset@9.jpg"}
	if left := keptNames(t, root); fmt.Sprint(left) != fmt.Sprint(want) {
		t.Fatalf("past it, left %v, want %v", left, want)
	}
}

func keptNames(t *testing.T, root string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(proxyDir(root, "project:p"), framesDir))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}
