package transfers

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

func TestDownloadResumeAfterRelisting(t *testing.T) {
	for _, validator := range []string{"date", "none"} {
		t.Run(validator, func(t *testing.T) {
			f := newFixture(t)
			entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "report.bin", strings.NewReader("abcd123456"))
			if err != nil {
				t.Fatal(err)
			}
			d, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
			if err != nil {
				t.Fatal(err)
			}
			first := f.serve(t, f.alice, d.ID, "bytes=0-3")
			if first.Code != http.StatusPartialContent || first.Body.String() != "abcd" {
				t.Fatalf("first part: HTTP %d %q", first.Code, first.Body.String())
			}
			path := filepath.Join(f.root, entry.Name)
			const updated = "WXYZ987654"
			if err := os.WriteFile(path, []byte(updated), 0o600); err != nil {
				t.Fatal(err)
			}
			changed := entry.ModifiedAt.Truncate(time.Second)
			if changed.Equal(entry.ModifiedAt) {
				changed = changed.Add(500 * time.Millisecond)
			}
			if err := os.Chtimes(path, changed, changed); err != nil {
				t.Fatal(err)
			}
			if _, err := f.files.List(f.ctx, f.alice, f.shared.ID, ""); err != nil {
				t.Fatal(err)
			}
			if current, _, err := f.files.Lookup(f.ctx, f.alice, entry.ID); err != nil || !current.ModifiedAt.Equal(changed) {
				t.Fatalf("listing did not refresh the catalog: %v, %v", current.ModifiedAt, err)
			}
			if err := f.service.Close(); err != nil {
				t.Fatal(err)
			}
			f.open(t)
			r := httptest.NewRequest(http.MethodGet, d.ContentURL, nil)
			r.Header.Set("Range", "bytes=4-")
			if validator == "date" {
				r.Header.Set("If-Range", first.Header().Get("Last-Modified"))
			}
			// The same stale resume may arrive again after the first fallback.
			for range 2 {
				w := httptest.NewRecorder()
				if _, err := f.service.ServeDownload(w, r, f.alice, d.ID); err != nil {
					t.Fatal(err)
				}
				if w.Code != http.StatusOK || w.Body.String() != updated {
					t.Fatalf("resume after relisting: HTTP %d %q, want full new file", w.Code, w.Body.String())
				}
			}
		})
	}
}

func TestDownloadResumeAcrossSchemaRollback(t *testing.T) {
	f := newFixture(t)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "report", strings.NewReader("0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
	if err != nil {
		t.Fatal(err)
	}
	f.serve(t, f.alice, d.ID, "bytes=0-2")
	if err := f.service.Close(); err != nil {
		t.Fatal(err)
	}
	f.open(t)
	if w := f.serve(t, f.alice, d.ID, "bytes=3-4"); w.Code != http.StatusPartialContent || w.Body.String() != "34" {
		t.Fatalf("unchanged after restart: %d %q", w.Code, w.Body.String())
	}
	// Simulate running the pre-version build and then upgrading again.
	old := databaseSchema
	old.Steps = nil
	if err := sqlitedb.Migrate(f.ctx, f.service.store.db, old); err != nil {
		t.Fatal(err)
	}
	if err := f.service.Close(); err != nil {
		t.Fatal(err)
	}
	f.open(t)
	got, err := f.service.store.get(f.ctx, f.alice.ID, d.ID)
	if err != nil || got.TransferredBytes != 5 || got.downloadMtime != "" {
		t.Fatalf("progress after rollback and upgrade: %d, version=%q, err=%v", got.TransferredBytes, got.downloadMtime, err)
	}
	if w := f.serve(t, f.alice, d.ID, "bytes=5-"); w.Code != http.StatusOK || w.Body.String() != "0123456789" {
		t.Fatalf("unversioned resume: %d %q", w.Code, w.Body.String())
	}
}

func TestDownloadRangeErrorDoesNotCountResponseBody(t *testing.T) {
	f := newFixture(t)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "report", strings.NewReader("0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
	if err != nil {
		t.Fatal(err)
	}
	f.serve(t, f.alice, d.ID, "bytes=0-2")
	w := f.serve(t, f.alice, d.ID, "bytes=11-")
	got := f.state(t, f.alice, d.ID)
	if w.Code != http.StatusRequestedRangeNotSatisfiable || got.TransferredBytes != 3 || got.State != StateFailed {
		t.Fatalf("invalid range: HTTP %d, %s %d/10", w.Code, got.State, got.TransferredBytes)
	}
}

func TestDownloadCountsOnlyContiguousFileBytes(t *testing.T) {
	for _, tc := range []struct {
		name, first, next string
		prefix            int64
	}{
		{"suffix", "", "bytes=-1", 0},
		{"gap", "bytes=0-2", "bytes=8-", 3},
		{"overlap", "bytes=0-5", "bytes=1-2", 6},
		{"multipart", "", "bytes=0-0,9-9", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "movie", strings.NewReader("0123456789"))
			if err != nil {
				t.Fatal(err)
			}
			d, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
			if err != nil {
				t.Fatal(err)
			}
			if tc.first != "" {
				f.serve(t, f.alice, d.ID, tc.first)
			}
			if w := f.serve(t, f.alice, d.ID, tc.next); w.Code != http.StatusPartialContent {
				t.Fatalf("range %q: HTTP %d", tc.next, w.Code)
			}
			if got := f.state(t, f.alice, d.ID); got.State != StateInterrupted || got.TransferredBytes != tc.prefix || got.FinishedAt != nil {
				t.Errorf("%s: %s %d/%d, want interrupted at %d", tc.next, got.State, got.TransferredBytes, got.TotalBytes, tc.prefix)
			}
			f.serve(t, f.alice, d.ID, "bytes=0-4")
			f.serve(t, f.alice, d.ID, "bytes=4-")
			if got := f.state(t, f.alice, d.ID); got.State != StateCompleted || got.TransferredBytes != 10 {
				t.Errorf("after filling the gap: %s %d/10", got.State, got.TransferredBytes)
			}
		})
	}
}
