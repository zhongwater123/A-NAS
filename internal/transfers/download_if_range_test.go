package transfers

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDownloadResumesOnlyTheFileItBeganWith(t *testing.T) {
	f := newFixture(t)
	const (
		original = "abcd123456"
		updated  = "WXYZ987654"
	)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "report.bin", strings.NewReader(original))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.root, entry.Name)
	saved := time.Date(2026, time.December, 28, 10, 0, 0, 0, time.UTC)
	if err := os.Chtimes(path, saved, saved); err != nil {
		t.Fatal(err)
	}
	download, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
	if err != nil {
		t.Fatal(err)
	}

	get := func(byteRange, ifRange string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, download.ContentURL, nil)
		r.Header.Set("Range", byteRange)
		if ifRange != "" {
			r.Header.Set("If-Range", ifRange)
		}
		w := httptest.NewRecorder()
		if started, err := f.service.ServeDownload(w, r, f.alice, download.ID); !started || err != nil {
			t.Fatalf("ServeDownload(%q) = started %t, err %v", byteRange, started, err)
		}
		return w
	}

	first := get("bytes=0-3", "")
	etag := first.Header().Get("ETag")
	if first.Code != http.StatusPartialContent || first.Body.String() != original[:4] {
		t.Fatalf("first part = HTTP %d, header %v, body %q", first.Code, first.Header(), first.Body.String())
	}
	if same := get("bytes=4-5", etag); same.Code != http.StatusPartialContent || same.Body.String() != original[4:6] {
		t.Fatalf("continuation of the unchanged file = %d %q", same.Code, same.Body.String())
	}

	// Saved again within the same second, with the same length, and the
	// folder listed since, so the catalog knows the new time too.
	if err := os.WriteFile(path, []byte(updated), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, saved, saved.Add(500*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.files.List(f.ctx, f.alice, f.shared.ID, ""); err != nil {
		t.Fatal(err)
	}
	for _, validator := range []string{etag, saved.Format(http.TimeFormat)} {
		if got := get("bytes=4-", validator); got.Code != http.StatusOK || got.Body.String() != updated {
			t.Errorf("continuation of the old file with If-Range %q = %d %q, want the whole new file", validator, got.Code, got.Body.String())
		}
	}
	if state := f.state(t, f.alice, download.ID); state.State != StateCompleted || state.TransferredBytes != int64(len(updated)) {
		t.Fatalf("after the whole new file: %+v", state)
	}
	current := get("bytes=4-", get("bytes=0-3", "").Header().Get("ETag"))
	if current.Code != http.StatusPartialContent || current.Header().Get("Content-Range") != "bytes 4-9/10" || current.Body.String() != updated[4:] {
		t.Fatalf("continuation of the new file = HTTP %d, header %v, body %q", current.Code, current.Header(), current.Body.String())
	}
}
