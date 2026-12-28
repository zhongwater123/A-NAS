package transfers

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

type replaceOnOpen struct {
	files.FileSystem
	beforeOpen func(string)
}

func (fs *replaceOnOpen) Open(ctx context.Context, path string) (*os.File, error) {
	if fs.beforeOpen != nil {
		fs.beforeOpen(path)
	}
	return fs.FileSystem.Open(ctx, path)
}

func TestDownloadRejectsReplacementBeforeOpen(t *testing.T) {
	for _, archive := range []bool{false, true} {
		name := "file"
		if archive {
			name = "archive"
		}
		t.Run(name, func(t *testing.T) {
			var fs replaceOnOpen
			f := newFixtureWithFileSystem(t, func(volume string) files.FileSystem {
				fs.FileSystem = files.NewRootFileSystem(volume, true)
				return &fs
			})
			folder, err := f.files.CreateDirectory(f.ctx, f.alice, f.shared.ID, "", "batch")
			if err != nil {
				t.Fatal(err)
			}
			entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, folder.ID, "report", strings.NewReader("old"))
			if err != nil {
				t.Fatal(err)
			}
			id := entry.ID
			if archive {
				id = folder.ID
			}
			d, err := f.service.CreateDownload(f.ctx, f.alice, []string{id})
			if err != nil {
				t.Fatal(err)
			}
			fs.beforeOpen = func(path string) {
				before, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				temp := path + ".new"
				if err := os.WriteFile(temp, []byte("new"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(temp, before.ModTime(), before.ModTime()); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(temp, path); err != nil {
					t.Fatal(err)
				}
			}
			w := httptest.NewRecorder()
			started, err := f.service.ServeDownload(w, httptest.NewRequest(http.MethodGet, d.ContentURL, nil), f.alice, d.ID)
			got := f.state(t, f.alice, d.ID)
			if archive {
				if !started || !errors.Is(err, errArchiveChanged) || got.State != StateFailed || got.Error == nil || got.Error.Code != "archive_changed" {
					t.Errorf("changed ZIP member: started=%t state=%s err=%v", started, got.State, err)
				}
				if _, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len())); err == nil {
					t.Error("completed a readable ZIP with the replacement")
				}
			} else if started || !errors.Is(err, files.ErrNotFound) || got.State != StateFailed || w.Body.Len() != 0 {
				t.Errorf("changed file: started=%t state=%s err=%v body=%q", started, got.State, err, w.Body.String())
			}
		})
	}
}

func TestDownloadArchiveNotePreservesSelectedNames(t *testing.T) {
	f := newFixture(t)
	var ids []string
	for _, name := range []string{skippedListName, "missing.txt"} {
		entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", name, strings.NewReader("original"))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, entry.ID)
	}
	folder, err := f.files.CreateDirectory(f.ctx, f.alice, f.shared.ID, "", "未能读取的文件 (1).TXT")
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.service.CreateDownload(f.ctx, f.alice, append(ids, folder.ID))
	if err != nil {
		t.Fatal(err)
	}
	w := &archiveHeaderWriter{ResponseRecorder: httptest.NewRecorder(), afterHeader: func() {
		if err := os.Rename(filepath.Join(f.root, "missing.txt"), filepath.Join(f.root, "moved.txt")); err != nil {
			t.Fatal(err)
		}
	}}
	if _, err := f.service.ServeDownload(w, httptest.NewRequest(http.MethodGet, d.ContentURL, nil), f.alice, d.ID); err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	contents := make(map[string]string)
	for _, member := range z.File {
		name := strings.ToLower(strings.TrimSuffix(member.Name, "/"))
		if _, ok := contents[name]; ok {
			t.Errorf("duplicate ZIP name %q", member.Name)
		}
		r, err := member.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(r)
		if closeErr := r.Close(); err != nil || closeErr != nil {
			t.Fatalf("read %q: %v, close: %v", member.Name, err, closeErr)
		}
		contents[name] = string(b)
	}
	if len(contents) != 3 || contents[skippedListName] != "original" || !strings.Contains(contents["未能读取的文件 (2).txt"], "missing.txt") {
		t.Errorf("archive contents: %v", contents)
	}
}
