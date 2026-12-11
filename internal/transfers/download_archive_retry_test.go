package transfers

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestArchiveDownloadRetryReportsOnlyFilesSkippedOnThatAttempt(t *testing.T) {
	f := newFixture(t)
	folder, err := f.files.CreateDirectory(f.ctx, f.alice, f.shared.ID, "", "batch")
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"stable.txt": "stable", "first.txt": "one", "second.txt": "two"}
	for name, contents := range files {
		if _, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, folder.ID, name, strings.NewReader(contents)); err != nil {
			t.Fatal(err)
		}
	}
	download, err := f.service.CreateDownload(f.ctx, f.alice, []string{folder.ID})
	if err != nil {
		t.Fatal(err)
	}

	parked := t.TempDir()
	for _, attempt := range []struct {
		name string
		skip []string
	}{
		{"two files missing", []string{"first.txt", "second.txt"}},
		{"one file recovered", []string{"second.txt"}},
		{"all files recovered", nil},
	} {
		t.Run(attempt.name, func(t *testing.T) {
			w := &archiveHeaderWriter{
				ResponseRecorder: httptest.NewRecorder(),
				afterHeader: func() {
					// The archive has already listed the files. Simulate an
					// ordinary temporary open failure without relying on uid.
					for _, name := range attempt.skip {
						original := filepath.Join(f.root, folder.Name, name)
						moved := filepath.Join(parked, name)
						if err := os.Rename(original, moved); err != nil {
							t.Fatal(err)
						}
						t.Cleanup(func() {
							if err := os.Rename(moved, original); err != nil {
								t.Error(err)
							}
						})
					}
					again := httptest.NewRequest(http.MethodGet, download.ContentURL, nil)
					if started, err := f.service.ServeDownload(httptest.NewRecorder(), again, f.alice, download.ID); started || !errors.Is(err, ErrState) {
						t.Fatalf("overlapping GET started=%v, err=%v; want rejected", started, err)
					}
				},
			}
			req := httptest.NewRequest(http.MethodGet, download.ContentURL, nil)
			if started, err := f.service.ServeDownload(w, req, f.alice, download.ID); !started || err != nil || w.Code != http.StatusOK {
				t.Fatalf("archive started=%v HTTP=%d err=%v", started, w.Code, err)
			}
			archive, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
			if err != nil {
				t.Fatal(err)
			}
			contents := make(map[string]string)
			for _, member := range archive.File {
				r, err := member.Open()
				if err != nil {
					t.Fatal(err)
				}
				b, err := io.ReadAll(r)
				if closeErr := r.Close(); err != nil || closeErr != nil {
					t.Fatalf("read %q: %v, close: %v", member.Name, err, closeErr)
				}
				contents[member.Name] = string(b)
			}
			note, hasNote := contents[skippedListName]
			if hasNote != (len(attempt.skip) > 0) {
				t.Fatalf("skip note present = %v, want skipped files %v", hasNote, attempt.skip)
			}
			for name, want := range files {
				entry := folder.Name + "/" + name
				listed, hasFile := contents[entry]
				if slices.Contains(attempt.skip, name) {
					if hasFile || !strings.Contains(note, entry+"\r\n") {
						t.Errorf("%s should only appear in the skip note", entry)
					}
				} else if !hasFile || listed != want || strings.Contains(note, entry+"\r\n") {
					t.Errorf("%s = %q, want %q and no skip entry", entry, listed, want)
				}
			}
			got, err := f.service.store.get(f.ctx, f.alice.ID, download.ID)
			if err != nil || got.ID != download.ID || got.State != StateCompleted || got.Skipped != len(attempt.skip) {
				t.Fatalf("durable receipt: ID=%q state=%q skipped=%d, want same completed ID with skipped=%d (error %v)",
					got.ID, got.State, got.Skipped, len(attempt.skip), err)
			}
		})
	}
}

// archiveHeaderWriter allows the fixture to change which paths can be
// opened after the service takes its list, before it writes file contents.
type archiveHeaderWriter struct {
	*httptest.ResponseRecorder
	afterHeader func()
}

func (w *archiveHeaderWriter) WriteHeader(code int) {
	w.ResponseRecorder.WriteHeader(code)
	w.afterHeader()
}
