package transfers

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDownloadRetrySurvivesClearingHistory(t *testing.T) {
	f := newFixture(t)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "retry.txt", strings.NewReader("ready"))
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
	if err != nil {
		t.Fatal(err)
	}
	if w := f.serve(t, f.alice, d.ID, ""); w.Code != http.StatusOK {
		t.Fatal(w.Code)
	}

	// Freeze the retry before the first progress update can reach SQLite.
	w := &blockingWriter{ResponseRecorder: httptest.NewRecorder(), written: make(chan struct{}, 1), release: make(chan struct{})}
	done := make(chan error, 1)
	go func() {
		_, err := f.service.ServeDownload(w, httptest.NewRequest(http.MethodGet, d.ContentURL, nil), f.alice, d.ID)
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("retry ended before its first write: %v", err)
	case <-w.written:
	}
	if err := f.service.ClearFinished(f.ctx, f.alice); err != nil {
		t.Error(err)
	}
	if got, err := f.service.store.get(f.ctx, f.alice.ID, d.ID); err != nil || got.State != StateRunning || got.FinishedAt != nil || got.TransferredBytes != 0 {
		t.Errorf("retry after clearing history: state=%q sent=%d err=%v", got.State, got.TransferredBytes, err)
	}
	if err := f.service.Remove(f.ctx, f.alice, d.ID); !errors.Is(err, ErrState) {
		t.Errorf("remove active retry: %v", err)
	}
	if _, err := f.service.Cancel(f.ctx, f.alice, d.ID); err != nil {
		t.Errorf("cancel active retry: %v", err)
	}
	close(w.release)
	if err := <-done; !errors.Is(err, ErrCanceled) {
		t.Errorf("retry ended with %v", err)
	}
	if got := f.state(t, f.alice, d.ID); got.State != StateCanceled {
		t.Errorf("retry ended in %s", got.State)
	}
}
