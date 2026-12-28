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

func TestDownloadIfRangeUsesTheOpenFileModificationTime(t *testing.T) {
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
	before, err := os.Stat(path)
	if err != nil {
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
	oldDate := first.Header().Get("Last-Modified")
	if first.Code != http.StatusPartialContent || first.Body.String() != original[:4] ||
		first.Header().Get("Content-Range") != "bytes 0-3/10" || oldDate != before.ModTime().UTC().Format(http.TimeFormat) {
		t.Fatalf("first part = HTTP %d, header %v, body %q", first.Code, first.Header(), first.Body.String())
	}
	same := get("bytes=4-5", oldDate)
	if same.Code != http.StatusPartialContent || same.Body.String() != original[4:6] ||
		same.Header().Get("Content-Range") != "bytes 4-5/10" {
		t.Fatalf("unchanged continuation = HTTP %d, header %v, body %q", same.Code, same.Header(), same.Body.String())
	}

	// An editor can change the contents without replacing the inode or
	// changing its length. No directory listing refreshes the catalog.
	if err := os.WriteFile(path, []byte(updated), 0o600); err != nil {
		t.Fatal(err)
	}
	// HTTP dates cannot distinguish two different mtimes within a second.
	changed := before.ModTime().Truncate(time.Second)
	if changed.Equal(before.ModTime()) {
		changed = changed.Add(500 * time.Millisecond)
	}
	if err := os.Chtimes(path, changed, changed); err != nil {
		t.Fatal(err)
	}
	if got := get("bytes=4-", oldDate); got.Code != http.StatusOK || got.Body.String() != updated {
		t.Errorf("stale same-second continuation = %d %q, want full new content", got.Code, got.Body.String())
	}
	mtime := before.ModTime().Truncate(time.Second).Add(2 * time.Second)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	newDate := after.ModTime().UTC().Format(http.TimeFormat)
	if !os.SameFile(before, after) || before.Size() != after.Size() || oldDate == newDate {
		t.Fatal("fixture must change only the content and observable modification time, not the inode or size")
	}
	catalogued, _, err := f.files.Lookup(f.ctx, f.alice, entry.ID)
	if err != nil || catalogued.ModifiedAt.UTC().Format(http.TimeFormat) != oldDate {
		t.Fatalf("test needs the old catalog date, got %v, err %v", catalogued.ModifiedAt, err)
	}

	restarted := get("bytes=6-", oldDate)
	if restarted.Code != http.StatusOK || restarted.Header().Get("Content-Range") != "" ||
		restarted.Header().Get("Last-Modified") != newDate || restarted.Body.String() != updated {
		t.Fatalf("stale-date continuation must start over: got HTTP %d, header %v, body %q, want HTTP 200 and %q",
			restarted.Code, restarted.Header(), restarted.Body.String(), updated)
	}
	if state := f.state(t, f.alice, download.ID); state.State != StateCompleted ||
		state.TransferredBytes != int64(len(updated)) {
		t.Fatalf("after the full new download: %+v", state)
	}
	current := get("bytes=6-", newDate)
	if current.Code != http.StatusPartialContent || current.Header().Get("Content-Range") != "bytes 6-9/10" ||
		current.Body.String() != updated[6:] {
		t.Fatalf("current-date continuation = HTTP %d, header %v, body %q", current.Code, current.Header(), current.Body.String())
	}

	// A restored file can go back to an earlier HTTP date. Even a second
	// request must not accept the original version's date then.
	if err := os.Chtimes(path, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if got := get("bytes=4-", oldDate); got.Code != http.StatusOK || got.Body.String() != updated {
			t.Fatalf("reused date: HTTP %d %q", got.Code, got.Body.String())
		}
	}
}
