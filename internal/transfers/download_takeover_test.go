package transfers

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
	finished := make(chan struct{})
	server := httptest.NewServer(httpidle.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started, err := f.service.ServeDownload(w, r, f.alice, download.ID)
		if err == nil {
			close(finished)
			return
		}
		if started {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(http.StatusConflict)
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
	// On a busy machine the server may still be filling the sockets, and a
	// part that ends after the clock was moved counts as moved just then. So
	// time goes on until the request is answered, as it does outside a test.
	f.service.stalledAfter = 2 * time.Second
	answered := make(chan struct{})
	var clock sync.WaitGroup
	clock.Go(func() {
		for {
			select {
			case <-answered:
				return
			case <-time.After(10 * time.Millisecond):
				f.advance(f.service.stalledAfter)
			}
		}
	})
	defer func() {
		close(answered)
		clock.Wait()
	}()
	status := get(received)
	if status != http.StatusPartialContent {
		t.Fatalf("a resume after the connection stalled = %d, want 206", status)
	}
	// Reading Content-Length bytes does not wait for ServeDownload to save the result.
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("resumed download did not finish")
	}
	if got := f.state(t, f.alice, download.ID); got.State != StateCompleted || got.TransferredBytes != size {
		t.Fatalf("resumed download = %#v", got)
	}
}

// A socket can deliver part of a Write and then block. Only the write
// deadline reveals how many bytes actually went out.
type partialResponse struct {
	*httptest.ResponseRecorder
	blocked, release chan struct{}
	once             sync.Once
}

func (w *partialResponse) Write(p []byte) (int, error) {
	n, _ := w.ResponseRecorder.Write(p[:1024])
	close(w.blocked)
	<-w.release
	return n, os.ErrDeadlineExceeded
}

func (w *partialResponse) unblock() {
	w.once.Do(func() { close(w.release) })
}

func (w *partialResponse) SetWriteDeadline(time.Time) error {
	w.unblock()
	return nil
}

func TestResumeWithinABlockedWrite(t *testing.T) {
	f := newFixture(t)
	f.service.stalledAfter = time.Second
	content := strings.Repeat("0123456789", 8192)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "movie.mkv", strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		offset int
		retry  bool
	}{{1024, false}, {1025, false}, {1024, true}, {1025, true}} {
		offset := test.offset
		download, err := f.service.CreateDownload(f.ctx, f.alice, []string{entry.ID})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodGet, "/", nil)
		if test.retry {
			if w := f.serve(t, f.alice, download.ID, ""); w.Code != http.StatusOK {
				t.Fatal(w.Code)
			}
			request.Header.Set("Range", "bytes=0-")
		}
		first := &partialResponse{ResponseRecorder: httptest.NewRecorder(), blocked: make(chan struct{}), release: make(chan struct{})}
		t.Cleanup(first.unblock)
		ended := make(chan error, 1)
		go func() {
			_, err := f.service.ServeDownload(first, request, f.alice, download.ID)
			ended <- err
		}()
		select {
		case <-first.blocked:
		case err := <-ended:
			t.Fatalf("first request ended before writing: %v", err)
		}
		f.advance(time.Minute)
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
		second := httptest.NewRecorder()
		started, err := f.service.ServeDownload(second, req, f.alice, download.ID)
		first.unblock()
		oldErr := <-ended
		if offset > first.Body.Len() {
			if started || !errors.Is(err, ErrState) {
				t.Fatalf("resume past delivered bytes: started %t, err %v", started, err)
			}
			continue
		}
		if !started || err != nil || second.Code != http.StatusPartialContent || !errors.Is(oldErr, ErrInterrupted) {
			t.Fatalf("resume at %d: started %t, err %v, status %d, first %v", offset, started, err, second.Code, oldErr)
		}
		if first.Body.String()+second.Body.String() != content {
			t.Fatal("resuming lost or duplicated bytes")
		}
	}
}

// stuckResponse takes the first part of a download and then holds the next
// one until it is released, as a connection does whose computer left.
type stuckResponse struct {
	*httptest.ResponseRecorder
	stuck, release chan struct{}
	parts          int
}

func (s *stuckResponse) Write(part []byte) (int, error) {
	if s.parts++; s.parts == 2 {
		close(s.stuck)
		<-s.release
	}
	if s.parts > 1 {
		return 0, os.ErrDeadlineExceeded
	}
	return s.ResponseRecorder.Write(part)
}

// stall starts a download whose connection stops taking bytes; ended answers
// how its request ended once release is closed.
func (f *fixture) stall(t *testing.T, entryID string) (download Transfer, release chan struct{}, ended chan error) {
	t.Helper()
	download, err := f.service.CreateDownload(f.ctx, f.alice, []string{entryID})
	if err != nil {
		t.Fatal(err)
	}
	response := &stuckResponse{ResponseRecorder: httptest.NewRecorder(), stuck: make(chan struct{}), release: make(chan struct{})}
	ended = make(chan error, 1)
	go func() {
		_, err := f.service.ServeDownload(response, httptest.NewRequest(http.MethodGet, "/", nil), f.alice, download.ID)
		ended <- err
	}()
	<-response.stuck
	return download, response.release, ended
}

func (f *fixture) resume(id string) error {
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Range", "bytes=1-")
	_, err := f.service.ServeDownload(httptest.NewRecorder(), request, f.alice, id)
	return err
}

// The request that resumes a download gives up before the stalled connection
// has ended. The download is then not left running with nothing sending it.
func TestADownloadWhoseTakeoverGaveUpCanBeResumed(t *testing.T) {
	f := newFixture(t)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "movie.mkv", strings.NewReader(strings.Repeat("x", 256<<10)))
	if err != nil {
		t.Fatal(err)
	}
	f.service.stalledAfter = 10 * time.Millisecond
	download, release, ended := f.stall(t, entry.ID)
	f.advance(time.Minute)
	if err := f.resume(download.ID); !errors.Is(err, ErrState) {
		t.Fatalf("a resume that waited in vain = %v, want ErrState", err)
	}
	close(release)
	if err := <-ended; !errors.Is(err, ErrInterrupted) {
		t.Fatalf("the stalled request = %v, want ErrInterrupted", err)
	}
	if got := f.state(t, f.alice, download.ID); got.State != StateInterrupted {
		t.Fatalf("download nobody sends = %#v, want interrupted", got)
	}
	if err := f.resume(download.ID); err != nil {
		t.Fatal(err)
	}
	if got := f.state(t, f.alice, download.ID); got.State != StateCompleted {
		t.Fatalf("resumed download = %#v", got)
	}
}

// Canceling a download also ends the request that waits to take it over,
// whichever of the two reads the download first.
func TestACanceledDownloadIsNotTakenOver(t *testing.T) {
	f := newFixture(t)
	entry, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "movie.mkv", strings.NewReader(strings.Repeat("x", 256<<10)))
	if err != nil {
		t.Fatal(err)
	}
	f.service.stalledAfter = 100 * time.Millisecond
	for range 20 {
		download, release, ended := f.stall(t, entry.ID)
		f.advance(time.Minute)
		// The resume request and the cancellation wait for the database at once.
		conn, err := f.service.store.db.Conn(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		waiting := f.service.store.db.Stats().WaitCount
		resumed, canceled := make(chan error, 1), make(chan error, 1)
		go func() { resumed <- f.resume(download.ID) }()
		go func() {
			got, err := f.service.Cancel(f.ctx, f.alice, download.ID)
			if err == nil && got.State != StateCanceled {
				err = fmt.Errorf("canceled download = %#v", got)
			}
			canceled <- err
		}()
		for f.service.store.db.Stats().WaitCount < waiting+2 {
			time.Sleep(time.Millisecond)
		}
		if err := conn.Close(); err != nil {
			t.Fatal(err)
		}
		if err := <-canceled; err != nil {
			t.Fatal(err)
		}
		if err := <-resumed; !errors.Is(err, ErrState) {
			t.Fatalf("resuming a canceled download = %v, want ErrState", err)
		}
		close(release)
		if err := <-ended; !errors.Is(err, ErrCanceled) {
			t.Fatalf("the canceled request = %v, want ErrCanceled", err)
		}
		if got := f.state(t, f.alice, download.ID); got.State != StateCanceled {
			t.Fatalf("download = %#v, want canceled", got)
		}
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
