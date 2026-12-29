package app

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// searchSides stands in for the photo library and the compute Worker of the
// search: when each was reached, and through which grant.
type searchSides struct {
	Grants
	mu      sync.Mutex
	started time.Time
	library []time.Duration
	grants  []string
	fail    error
	worker  *searchWorker
}

type searchWorker struct {
	Compute
	sides   *searchSides
	reached []time.Duration
}

func (s *searchSides) PrepareSearch(_ context.Context, grantID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.library, s.grants = append(s.library, time.Since(s.started)), append(s.grants, grantID)
	return s.fail
}

func (w *searchWorker) PrepareRetrieval(context.Context, []videocutcompute.SearchDocument) error {
	w.sides.mu.Lock()
	defer w.sides.mu.Unlock()
	w.reached = append(w.reached, time.Since(w.sides.started))
	return nil
}

// warmStore is a store with nothing but the search's two sides, whose clock
// is the bubble's.
func warmStore(t *testing.T, logged *strings.Builder) (*Store, *searchSides) {
	t.Helper()
	sides := &searchSides{started: time.Now()}
	sides.worker = &searchWorker{sides: sides}
	s := &Store{grants: sides, jobCompute: sides.worker, logger: slog.New(slog.NewTextHandler(logged, nil))}
	s.base, s.stop = context.WithCancel(t.Context())
	return s, sides
}

// shown is a film page of grantID asking, as KeepSearchWarm does.
func shown(s *Store, grantID string) {
	if s.warmth.hold(grantID) {
		s.soon(s.warmSearch)
	}
}

const second = time.Second

// Both sides start at once, are reached every half minute while a page asks
// once a minute, and are left alone a minute and a half after the last ask.
func TestTheSearchIsKeptReadyWhileAFilmPageIsShown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var logged strings.Builder
		s, sides := warmStore(t, &logged)
		shown(s, "grant:1")
		time.Sleep(60 * second)
		// Another member's page: still one round for both, now through its grant.
		shown(s, "grant:2")
		time.Sleep(10 * time.Minute)
		s.background.Wait()
		want := []time.Duration{0, 30 * second, 60 * second, 90 * second, 120 * second}
		if !slices.Equal(sides.library, want) || !slices.Equal(sides.worker.reached, want) {
			t.Fatalf("reached the library at %v and the Worker at %v, want %v", sides.library, sides.worker.reached, want)
		}
		if sides.grants[0] != "grant:1" || sides.grants[4] != "grant:2" {
			t.Fatalf("grants %v", sides.grants)
		}
		// A page shown again later starts it again.
		shown(s, "grant:1")
		synctest.Wait()
		if len(sides.library) != 6 {
			t.Fatalf("shown again: reached %d times", len(sides.library))
		}
		s.stop()
		s.background.Wait()
		if logged.Len() != 0 {
			t.Fatalf("logged %s", logged.String())
		}
	})
}

// One side failing does not keep the other from starting, and is logged once
// for as long as it lasts.
func TestASearchNotStartedAheadIsLoggedOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var logged strings.Builder
		s, sides := warmStore(t, &logged)
		sides.fail = errors.New("too little memory")
		shown(s, "grant:1")
		s.background.Wait()
		if len(sides.library) != 3 || len(sides.worker.reached) != 3 {
			t.Fatalf("reached %d and %d times, want 3", len(sides.library), len(sides.worker.reached))
		}
		if n := strings.Count(logged.String(), "too little memory"); n != 1 {
			t.Fatalf("logged %d times: %s", n, logged.String())
		}
	})
}

// Pages asking while films are prepared start no second round, and a project
// waiting its turn waits once.
func TestFilmsArePreparedOneAfterAnother(t *testing.T) {
	var w searchWarmth
	a, b := warmFilm{"user:alice", "venus:A"}, warmFilm{"user:bob", "venus:B"}
	if !w.ask(a) || w.ask(b) || w.ask(a) {
		t.Fatal("one round is started, by the first to ask")
	}
	for _, want := range []warmFilm{a, b} {
		if got, ok := w.film(); !ok || got != want {
			t.Fatalf("next %v %v, want %v", got, ok, want)
		}
	}
	if got, ok := w.film(); ok {
		t.Fatalf("left over: %v", got)
	}
	if !w.ask(a) {
		t.Fatal("asked again after the round ended, none is started")
	}
}
