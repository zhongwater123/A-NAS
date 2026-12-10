package filepreview

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func TestDiskCacheBoundsAndRestartCleanup(t *testing.T) {
	for _, limit := range []string{"bytes", "entries"} {
		t.Run(limit, func(t *testing.T) {
			dir := t.TempDir()
			cache, err := openDiskCache(dir)
			if err != nil {
				t.Fatal(err)
			}
			cache.maxBytes, cache.maxEntries = 8, 10
			if limit == "entries" {
				cache.maxBytes, cache.maxEntries = 100, 2
			}
			key := func(i int) string { return fmt.Sprintf("%064x", i) }
			cache.put(key(1), []byte("1111"))
			cache.put(key(2), []byte("2222"))
			// Reading the older of the two makes the other the least recently used.
			if string(cache.get(key(1))) != "1111" {
				t.Fatal("cache miss")
			}
			cache.put(key(3), []byte("3333"))
			if cache.get(key(2)) != nil || cache.bytes != 8 || cache.entries.Len() != 2 {
				t.Fatalf("LRU bounds: bytes=%d entries=%d", cache.bytes, cache.entries.Len())
			}
			// The temporary file of a write a crash cut off.
			interrupted := "." + key(4) + ".preview1234567"
			if err := os.WriteFile(filepath.Join(dir, interrupted), []byte("partial"), 0600); err != nil {
				t.Fatal(err)
			}
			restarted, err := openDiskCache(dir)
			if err != nil {
				t.Fatal(err)
			}
			if restarted.bytes != 8 || restarted.entries.Len() != 2 || string(restarted.get(key(1))) != "1111" {
				t.Fatal("restart did not restore cache")
			}
			if _, err := os.Stat(filepath.Join(dir, interrupted)); !os.IsNotExist(err) {
				t.Fatal("interrupted write remained")
			}
			info, _ := os.Stat(dir)
			if info.Mode().Perm() != 0700 {
				t.Fatalf("directory mode=%v", info.Mode())
			}
		})
	}
}

// A preview stored again replaces the file and counts only the new size.
func TestDiskCacheReplacesAPreviewStoredAgain(t *testing.T) {
	cache, err := openDiskCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	key := fmt.Sprintf("%064x", 1)
	cache.put(key, []byte("first preview"))
	cache.put(key, []byte("second"))
	if string(cache.get(key)) != "second" || cache.bytes != 6 || cache.entries.Len() != 1 {
		t.Fatalf("bytes=%d entries=%d", cache.bytes, cache.entries.Len())
	}
}

// A restart orders the previews by when they were last used, their
// modification time, so the next eviction still takes the stalest.
func TestDiskCacheEvictsTheLeastRecentlyUsedAfterARestart(t *testing.T) {
	dir := t.TempDir()
	cache, err := openDiskCache(dir)
	if err != nil {
		t.Fatal(err)
	}
	key := func(i int) string { return fmt.Sprintf("%064x", i) }
	for i := 1; i <= 3; i++ {
		cache.put(key(i), []byte("data"))
	}
	for i, used := range map[int]int64{1: 300, 2: 200, 3: 100} {
		when := time.Unix(used, 0)
		if err := os.Chtimes(cache.path(key(i)), when, when); err != nil {
			t.Fatal(err)
		}
	}
	restarted, err := openDiskCache(dir)
	if err != nil {
		t.Fatal(err)
	}
	restarted.maxEntries = 3
	restarted.put(key(4), []byte("data"))
	if restarted.get(key(3)) != nil || restarted.get(key(2)) == nil || restarted.get(key(1)) == nil {
		t.Fatal("a restarted cache evicted another preview than the least recently used")
	}
}

func TestReadCachedPreviewRequiresExactLengthAndEOF(t *testing.T) {
	const data = "abc"
	// Several short reads are fine if they deliver the entire preview.
	if got := readCachedPreview(iotest.OneByteReader(strings.NewReader(data)), 3); string(got) != data {
		t.Fatalf("exact read = %q, want %q", got, data)
	}
	for _, tc := range []struct {
		name string
		size int64
		r    io.Reader
	}{
		{"empty file", 3, strings.NewReader("")},
		{"shrank after stat", 3, strings.NewReader("ab")},
		{"grew by one after stat", 3, strings.NewReader("abcd")},
		{"read error instead of EOF", 3, io.MultiReader(strings.NewReader(data), iotest.ErrReader(os.ErrClosed))},
		// Reject invalid indexed sizes before any read or allocation.
		{"empty entry", 0, nil},
		{"over limit", maxPreviewBytes + 1, nil},
	} {
		if got := readCachedPreview(tc.r, tc.size); got != nil {
			t.Errorf("%s: returned %d bytes, want cache miss", tc.name, len(got))
		}
	}
}
