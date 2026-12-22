package transfers

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/httpidle"
)

// A computer that loses its network leaves a connection that looks open. Its
// browser resumes on a new one, which takes over instead of being refused
// until the old connection times out. A download manager asking for a later
// part is still refused, and so is anyone while bytes move.
func TestAResumedDownloadTakesOverAStalledConnection(t *testing.T) {
	f := newFixture(t)
	// Far more than the sockets between server and client buffer.
	const size = 64 << 20
	path := filepath.Join(f.root, "movie.mkv")
	if _, err := f.files.List(f.ctx, f.alice, f.shared.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0o660); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
	entries, err := f.files.List(f.ctx, f.alice, f.shared.ID, "")
	if err != nil || len(entries) != 1 {
		t.Fatalf("List() = %v, %v", entries, err)
	}
	download, err := f.service.CreateDownload(f.ctx, f.alice, []string{entries[0].ID})
	if err != nil {
		t.Fatal(err)
	}
	// The service's server gives a connection a minute for each write.
	server := httptest.NewServer(httpidle.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started, err := f.service.ServeDownload(w, r, f.alice, download.ID)
		if err != nil && started {
			panic(http.ErrAbortHandler)
		}
		if err != nil {
			w.WriteHeader(http.StatusConflict)
		}
	}), time.Minute))
	t.Cleanup(server.Close)

	stalled, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stalled.Close() })
	if _, err := fmt.Fprint(stalled, "GET / HTTP/1.1\r\nHost: nas\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	first, err := http.ReadResponse(bufio.NewReader(stalled), nil)
	if err != nil {
		t.Fatal(err)
	}
	const received = 1 << 20
	if _, err := io.CopyN(io.Discard, first.Body, received); err != nil {
		t.Fatal(err)
	}
	get := func(offset int64) int {
		t.Helper()
		request, err := http.NewRequestWithContext(f.ctx, http.MethodGet, server.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		if response.StatusCode == http.StatusPartialContent {
			if count, err := io.Copy(io.Discard, response.Body); err != nil || count != size-offset {
				t.Fatalf("resumed at %d: %d bytes, %v", offset, count, err)
			}
		}
		return response.StatusCode
	}
	// The clock stands still, so the first connection has just moved bytes.
	if status := get(received); status != http.StatusConflict {
		t.Fatalf("a resume while bytes move = %d, want 409", status)
	}
	f.advance(time.Minute)
	if status := get(size - 1); status != http.StatusConflict {
		t.Fatalf("a later part beside a download = %d, want 409", status)
	}
	if status := get(received); status != http.StatusPartialContent {
		t.Fatalf("a resume after the connection stalled = %d, want 206", status)
	}
	if got := f.state(t, f.alice, download.ID); got.State != StateCompleted || got.TransferredBytes != size {
		t.Fatalf("resumed download = %#v", got)
	}
}

func TestRangeStart(t *testing.T) {
	for header, want := range map[string]int64{
		"": 0, "bytes=0-": 0, "bytes=42-": 42, "bytes=42-99": 42,
		"bytes=-5": math.MaxInt64, "bytes=0-1,5-9": math.MaxInt64, "bytes=x-": math.MaxInt64, "bytes=7": math.MaxInt64,
	} {
		request := httptest.NewRequest(http.MethodGet, "/", nil)
		request.Header.Set("Range", header)
		if got := rangeStart(request); got != want {
			t.Errorf("rangeStart(%q) = %d, want %d", header, got, want)
		}
	}
}
