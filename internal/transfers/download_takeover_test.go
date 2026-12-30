package transfers

import (
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// onePart is how much of a file one write sends.
const onePart = 32 << 10

// fetching sends a download over a connection, and tells how that ended.
func (f *fixture) fetching(c *connection, id string) (ended <-chan error) {
	result := make(chan error, 1)
	go func() {
		_, err := f.fetch(c, id, nil)
		result <- err
	}()
	synctest.Wait()
	return result
}

// A computer that loses its network leaves a connection that looks open. Its
// browser resumes on a new one, which takes over once the old one stalled. A
// download manager that asks for a later part is refused, as is a position
// that the write under way did not reach
// (docs/investigations/2026-12-25-download-resume-during-write.md).
func TestAResumedDownloadTakesOverAStalledConnection(t *testing.T) {
	content := strings.Repeat("0123456789", 10_000)
	for name, test := range map[string]struct {
		takes, start int
		after        time.Duration
		err          error
		state        State // of the download then
	}{
		"where the browser is":         {onePart + 1024, onePart + 1024, stalledAfter, nil, StateCompleted},
		"within the first write":       {1024, 1024, stalledAfter, nil, StateCompleted},
		"again from the start":         {onePart + 1024, 0, stalledAfter, nil, StateCompleted},
		"beyond what the browser took": {onePart + 1024, onePart + 1025, stalledAfter, ErrState, StateInterrupted},
		"a later part":                 {onePart + 1024, 2*onePart + 1, 0, ErrState, StateRunning},
	} {
		inBubble(t, name, func(t *testing.T, f *fixture) {
			download := f.download(t, f.put(t, "", "movie.mkv", content).ID)
			first, second := connect(test.takes), connect(math.MaxInt)
			defer first.end()
			ended := f.fetching(first, download.ID)
			begun := time.Now()
			wantError(t, "resuming", errorOf(f.fetch(second, download.ID, from(strconv.Itoa(test.start)+"-"))), test.err)
			if waited := time.Since(begun); waited < test.after || waited > test.after+stalledAfter/5 {
				t.Fatalf("answered after %s, want %s", waited, test.after)
			}
			synctest.Wait()
			f.wantListed(t, download.ID, test.state, "")
			if test.state == StateInterrupted {
				// Nothing sends it any more, so its browser can resume it.
				test.start, second = test.takes, f.fetched(t, download.ID, from(strconv.Itoa(test.takes)+"-"))
			}
			if test.state != StateRunning && first.Body.String()[:test.start]+second.Body.String() != content {
				t.Fatal("the two connections do not make up the file")
			}
			first.end()
			if err := <-ended; test.after > 0 && !errors.Is(err, ErrInterrupted) {
				t.Fatalf("the stalled connection = %v, want ErrInterrupted", err)
			}
		})
	}
}

func TestASlowDownloadIsNotTakenOver(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		content := strings.Repeat("0123456789", 50_000)
		download := f.download(t, f.put(t, "", "movie.mkv", content).ID)
		slow := connect(math.MaxInt)
		slow.pace = stalledAfter - time.Millisecond
		ended := f.fetching(slow, download.ID)
		if started, err := f.fetch(connect(math.MaxInt), download.ID, nil); started || !errors.Is(err, ErrState) {
			t.Fatalf("a second connection = %t, %v", started, err)
		}
		if err := <-ended; err != nil || slow.Body.String() != content {
			t.Fatalf("the slow download = %v, %d bytes", err, slow.Body.Len())
		}
	})
}

// Canceling a download cuts its connection and turns away the request that
// waits to take it over. No later request sends it again.
func TestACanceledDownloadIsNotSent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		entry := f.put(t, "", "movie.mkv", strings.Repeat("x", 2*onePart))
		sending, pending := f.download(t, entry.ID), f.download(t, entry.ID)
		stalled := f.fetching(connect(onePart+4), sending.ID)
		sending.TransferredBytes = onePart
		waiting := f.fetching(connect(math.MaxInt), sending.ID)
		wantError(t, "Pause() of a download", errorOf(f.service.Pause(t.Context(), f.alice, sending.ID)), ErrState)
		for _, want := range []*Transfer{&sending, &pending} {
			got, err := f.service.Cancel(t.Context(), f.alice, want.ID)
			if err != nil {
				t.Fatal(err)
			}
			want.State, want.UpdatedAt, want.FinishedAt = StateCanceled, time.Now(), new(time.Now())
			wantSame(t, got, *want)
		}
		wantError(t, "the canceled connection", <-stalled, ErrCanceled)
		wantError(t, "the request that waited", <-waiting, ErrState)
		time.Sleep(time.Second)
		for _, want := range []Transfer{sending, pending} {
			if started, err := f.fetch(connect(math.MaxInt), want.ID, nil); started || !errors.Is(err, ErrState) {
				t.Fatalf("fetching a canceled download = %t, %v", started, err)
			}
			f.wantStored(t, want)
			f.wantListed(t, want.ID, StateCanceled, "")
		}
	})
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
