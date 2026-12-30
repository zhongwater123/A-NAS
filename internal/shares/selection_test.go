package shares

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
)

func selectionTree() []Entry {
	return []Entry{
		{ID: "album-copy", Path: "album-copy", IsDir: true},
		{ID: "photo-b", Path: "album/2026/z/photo.jpg", Size: 8},
		{ID: "empty", Path: "album/2026/z/empty", IsDir: true},
		{ID: "other", Path: "album/2026-old/photo.jpg", Size: 1},
		{ID: "year", Path: "album/2026", IsDir: true},
		{ID: "top", Path: "top.txt", Size: 2},
		{ID: "copy", Path: "album-copy/photo.jpg", Size: 3},
		{ID: "photo-a", Path: "album/2026/a/photo.jpg", Size: 4},
		{ID: "z", Path: "album/2026/z", IsDir: true},
		{ID: "other-dir", Path: "album/2026-old", IsDir: true},
		{ID: "a", Path: "album/2026/a", IsDir: true},
		{ID: "album", Path: "album", IsDir: true},
	}
}

func selectionIDs(entries []Entry) []string {
	ids := make([]string, 0, len(entries))
	for _, e := range entries {
		ids = append(ids, e.ID)
	}
	return ids
}

func TestSelectedEntriesMatchOriginalScopeAndPathOrder(t *testing.T) {
	tests := []struct {
		name      string
		ids, want []string
	}{
		{"one root file", []string{"top"}, []string{"top"}},
		{"one nested file", []string{"photo-b"}, []string{"album", "year", "z", "photo-b"}},
		{"empty folder", []string{"empty"}, []string{"album", "year", "z", "empty"}},
		{"nested folder", []string{"year"}, []string{"album", "year", "a", "photo-a", "z", "empty", "photo-b"}},
		{"two distinct files with same name", []string{"photo-b", "photo-a"}, []string{"album", "year", "a", "photo-a", "z", "photo-b"}},
		{"overlapping folders and repeats", []string{"photo-a", "empty", "z", "photo-a", "year", "album-copy", "year"}, []string{"album", "album-copy", "copy", "year", "a", "photo-a", "z", "empty", "photo-b"}},
		{"mixed folder and file", []string{"z", "photo-a"}, []string{"album", "year", "a", "photo-a", "z", "empty", "photo-b"}},
		{"duplicates only", []string{"photo-a", "photo-a"}, []string{"album", "year", "a", "photo-a"}},
		{"empty selection", nil, nil},
		{"unknown", []string{"absent"}, nil},
		{"unknown mixed", []string{"year", "absent", "top"}, nil},
		{"over limit with repeats", slices.Repeat([]string{"top"}, MaxEntries+1), nil},
	}
	random := rand.New(rand.NewPCG(1, 2))
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			entries := selectionTree()
			for range 15 {
				random.Shuffle(len(entries), func(i, j int) { entries[i], entries[j] = entries[j], entries[i] })
				before := slices.Clone(entries)
				result, err := selectedEntries(&record{Share: Share{Entries: entries}}, tc.ids)
				if tc.want == nil {
					if !errors.Is(err, ErrInvalid) || result != nil {
						t.Fatalf("selection = %v, %v; want ErrInvalid and no entries", result, err)
					}
				} else if err != nil || !slices.Equal(selectionIDs(result), tc.want) {
					t.Fatalf("selection = %v, %v; want %v in path order", selectionIDs(result), err, tc.want)
				}
				if !slices.Equal(entries, before) {
					t.Fatal("selection changed the published manifest order or entries")
				}
			}
		})
	}
}

func TestSavePlansExactSelection(t *testing.T) {
	ctx := t.Context()
	s, _ := setup(t, &testBackend{capture: func(_ context.Context, visit func(Entry, io.Reader) error) error {
		for _, e := range selectionTree() {
			if err := visit(e, strings.NewReader(strings.Repeat("x", int(e.Size)))); err != nil {
				return err
			}
		}
		return nil
	}, save: func(_ context.Context, entries []Entry, _ func(string) (io.ReadCloser, error), commit func(string, func() error) error) error {
		for _, e := range entries {
			if err := commit(e.ID, func() error { return nil }); err != nil {
				return err
			}
		}
		return nil
	}})
	share := publish(t, s)
	idByPath := make(map[string]string, len(share.Entries))
	for _, e := range share.Entries {
		idByPath[e.Path] = e.ID
	}
	req := SaveRequest{
		RequestID: "selected", Target: Target{RootID: "synthetic-home"},
		EntryIDs: []string{idByPath["album/2026/z/photo.jpg"], idByPath["album/2026/a"], idByPath["album/2026/a/photo.jpg"]},
	}
	want := []string{
		idByPath["album"], idByPath["album/2026"], idByPath["album/2026/a"],
		idByPath["album/2026/a/photo.jpg"], idByPath["album/2026/z"], idByPath["album/2026/z/photo.jpg"],
	}
	job, err := s.Save(ctx, bob, share.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(job.EntryIDs, want) || job.BytesTotal != 12 {
		t.Fatalf("accepted plan = %v with %d bytes, want %v with 12 bytes", job.EntryIDs, job.BytesTotal, want)
	}
	done := awaitJob(t, s, job.ID, "completed")
	if !slices.Equal(done.CompletedIDs, want) || done.BytesDone != 12 {
		t.Fatalf("completed = %v with %d bytes, want %v with 12 bytes", done.CompletedIDs, done.BytesDone, want)
	}
	replayed, err := s.Save(ctx, bob, share.ID, req)
	if err != nil || replayed.ID != job.ID {
		t.Fatalf("same key = %+v, %v; want existing job %s", replayed, err, job.ID)
	}
}

func BenchmarkSelectedEntries(b *testing.B) {
	for _, tc := range []struct {
		name    string
		n, want int
	}{
		{"allFilesInFolder", 100, 100}, {"allFilesInFolder", 1000, 1000}, {"allFilesInFolder", 6000, 6000},
		{"root", 10000, 10000}, {"manyFolders", 10000, 5001},
		{"oneFlatFile", 100, 1}, {"oneFlatFile", 10000, 1}, {"twoFlatFiles", 100, 2},
		{"oneNestedFile", 10000, 3}, {"oneUnknown", 10000, 0},
	} {
		b.Run(fmt.Sprintf("%s/%d", tc.name, tc.n), func(b *testing.B) {
			entries, ids := selectionBenchmarkFixture(tc.name, tc.n)
			r := record{Share: Share{Entries: entries}}
			b.ReportAllocs()
			for b.Loop() {
				out, err := selectedEntries(&r, ids)
				if tc.name == "oneUnknown" {
					if !errors.Is(err, ErrInvalid) || out != nil {
						b.Fatalf("unknown ID selection: %v, %v", out, err)
					}
				} else if err != nil || len(out) != tc.want {
					b.Fatalf("selection len=%d, want %d: %v", len(out), tc.want, err)
				}
			}
		})
	}
}

func selectionBenchmarkFixture(name string, n int) ([]Entry, []string) {
	entries := make([]Entry, 0, n)
	var ids []string
	add := func(path string, dir, selected bool) {
		e := Entry{ID: fmt.Sprintf("%032x", len(entries)+1), Path: path, IsDir: dir}
		if !dir {
			e.Size = 17
		}
		entries = append(entries, e)
		if selected {
			ids = append(ids, e.ID)
		}
	}
	switch name {
	case "allFilesInFolder":
		add("album", true, false)
		for i := n - 1; i > 0; i-- {
			add(fmt.Sprintf("album/photo-%05d.jpg", i), false, true)
		}
	case "oneFlatFile", "twoFlatFiles":
		for i := range n {
			add(fmt.Sprintf("photo-%05d.jpg", i), false, i == n-1 || (name == "twoFlatFiles" && i == n/2))
		}
	default:
		add("album", true, name == "root")
		for i := 0; len(entries) < n; i++ {
			dir := fmt.Sprintf("album/trip-%04d", i)
			add(dir, true, name == "manyFolders" && i%2 == 0)
			for j := 0; j < 9 && len(entries) < n; j++ {
				add(fmt.Sprintf("%s/photo-%02d.jpg", dir, j), false, name == "oneNestedFile" && len(entries) == n-1)
			}
		}
		if name == "oneUnknown" {
			ids = []string{"ffffffffffffffffffffffffffffffff"}
		}
	}
	return entries, ids
}
