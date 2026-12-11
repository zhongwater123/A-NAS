package app_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// makeInBackground starts making the proxy due and waits until the worker
// sent its first bytes; done answers once it returned.
func makeInBackground(t *testing.T, e *uploadEnv, maker *proxyMaker) (done chan error) {
	t.Helper()
	maker.wait = make(chan struct{})
	done = make(chan error, 1)
	go func() {
		found, err := e.store.ProxyOnce(t.Context())
		if err == nil && !found {
			err = errors.New("nothing was due")
		}
		done <- err
	}()
	select {
	case <-maker.wait:
	case err := <-done:
		t.Fatalf("returned before the worker sent: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the worker was never asked")
	}
	return done
}

func waitDone(t *testing.T, done chan error) {
	t.Helper()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the proxy being made did not stop")
	}
}

func (e *uploadEnv) next() string {
	e.t.Helper()
	_, asset, err := e.store.NextProxy(e.t.Context())
	if err != nil {
		e.t.Fatal(err)
	}
	return asset
}

// An export takes the background place from the proxy being made, which
// stops, waits uncounted, and is made first once the export ends, before
// one the film page asked for meanwhile; nothing is made while the export
// holds the place (决策 3).
func TestAnExportStopsTheProxyBeingMadeWhichIsMadeFirstAfter(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	if _, err := e.give(e.project(alice, id), 1); err != nil {
		t.Fatal(err)
	}
	done := makeInBackground(t, e, maker)
	release, err := e.store.TakeExportPlace(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	waitDone(t, done)
	maker.wait = nil
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 0 {
		t.Fatalf("yielded: %s %d", state, tries)
	}
	noIncoming(t, e, id)
	if found, err := e.store.ProxyOnce(t.Context()); err != nil || found {
		t.Fatalf("made while the export holds the place: %v %v", found, err)
	}
	// The page asks for b meanwhile: a, which gave its turn, still goes first.
	if _, err := e.store.VenusProxy(t.Context(), alice, id, "asset:k1:b.mov", false); !errors.Is(err, domain.ErrProxyNotReady) {
		t.Fatal(err)
	}
	if next := e.next(); next != proxyVideo {
		t.Fatalf("next %s", next)
	}
	release()
	if !e.proxyOnce() {
		t.Fatal("nothing made once the export ended")
	}
	if state, _, _ := e.proxyRow(id); state != "ready" {
		t.Fatalf("after the export: %s", state)
	}
}

// One proxy is made at a time for the whole store, not one a project: while
// one is made, another of any project, asked for by a second loop, waits
// and the worker is not asked (the FFmpeg Worker sets no bound of its own).
func TestOneProxyIsMadeAtATimeWhateverTheProject(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	// The first project's proxy is still pending after its upload stops.
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	other := e.uploadingAs("k2", "x.mov")
	if _, err := e.give(other, 0); err != nil {
		t.Fatal(err)
	}
	done := makeInBackground(t, e, maker)
	// The other project's video asked for comes first in the queue.
	if _, err := e.store.VenusProxy(t.Context(), alice, other.ID, "asset:k2:x.mov", false); !errors.Is(err, domain.ErrProxyNotReady) {
		t.Fatal(err)
	}
	if next := e.next(); next != "asset:k2:x.mov" {
		t.Fatalf("next %s", next)
	}
	if found, err := e.store.ProxyOnce(t.Context()); err != nil || found {
		t.Fatalf("a second made at once: %v %v", found, err)
	}
	if maker.made != 1 {
		t.Fatalf("the worker was asked %d times", maker.made)
	}
	// The first stops as for an export; the place is free again.
	release, err := e.store.TakeExportPlace(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	waitDone(t, done)
	maker.wait = nil
	release()
	if state, _, _ := e.proxyRow(id); state != "pending" {
		t.Fatalf("the first: %s", state)
	}
}

// The film page asking for a proxy not made yet moves it before its
// project's others, and the project before others asked for earlier; a
// prefetch moves the project alone, behind the shot watched. Each moves at
// most once in 10 seconds, the video and the project apart (决策 4).
func TestTheFilmPageMovesTheProxyItAsksForAhead(t *testing.T) {
	e, _, first := newProxyEnv(t)
	project := e.project(alice, first)
	for file := range 2 {
		if file == 0 {
			continue
		}
		e.clock.advance(time.Second)
		if _, err := e.give(project, file); err != nil {
			t.Fatal(err)
		}
	}
	second := e.uploadingAs("k2", "x.mov", "y.mov")
	if _, err := e.give(second, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := e.give(second, 1); err != nil {
		t.Fatal(err)
	}
	ask := func(id, asset string, prefetch bool) {
		t.Helper()
		if _, err := e.store.VenusProxy(t.Context(), alice, id, asset, prefetch); !errors.Is(err, domain.ErrProxyNotReady) {
			t.Fatalf("%s: %v", asset, err)
		}
	}
	if next := e.next(); next != proxyVideo {
		t.Fatalf("by when given: %s", next)
	}
	// Watching y, prefetching x: y, then x.
	ask(second.ID, "asset:k2:y.mov", false)
	ask(second.ID, "asset:k2:x.mov", true)
	if next := e.next(); next != "asset:k2:y.mov" {
		t.Fatalf("watched: %s", next)
	}
	// Another shot within 10 seconds goes first all the same.
	e.clock.advance(2 * time.Second)
	ask(second.ID, "asset:k2:x.mov", false)
	if next := e.next(); next != "asset:k2:x.mov" {
		t.Fatalf("watched next: %s", next)
	}
	// y again within 10 seconds is not moved again.
	e.clock.advance(2 * time.Second)
	ask(second.ID, "asset:k2:y.mov", false)
	if next := e.next(); next != "asset:k2:x.mov" {
		t.Fatalf("y again: %s", next)
	}
	e.clock.advance(10 * time.Second)
	ask(second.ID, "asset:k2:y.mov", false)
	if next := e.next(); next != "asset:k2:y.mov" {
		t.Fatalf("y after 10 seconds: %s", next)
	}
	// The first project asked for later goes before the second: its
	// prefetch moves it, its first video by when given.
	e.clock.advance(time.Second)
	ask(first, "asset:k1:b.mov", true)
	if next := e.next(); next != proxyVideo {
		t.Fatalf("the later project: %s", next)
	}
}

// The project asked for again, as by a prefetch 10 seconds on, keeps the
// shot watched ahead of the project's others and of the shot prefetched:
// asking for the project never puts it level with them.
func TestTheShotWatchedStaysAheadWhenItsProjectIsAskedForAgain(t *testing.T) {
	e, _, _ := newProxyEnv(t)
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	project := e.uploadingAs("k2", "x.mov", "y.mov", "z.mov")
	for file := range 3 {
		e.clock.advance(time.Second)
		if _, err := e.give(project, file); err != nil {
			t.Fatal(err)
		}
	}
	ask := func(asset string, prefetch bool) {
		t.Helper()
		if _, err := e.store.VenusProxy(t.Context(), alice, project.ID, asset, prefetch); !errors.Is(err, domain.ErrProxyNotReady) {
			t.Fatalf("%s: %v", asset, err)
		}
	}
	ask("asset:k2:x.mov", false)
	e.clock.advance(5 * time.Second)
	// z watched within 10 seconds: the project is not asked for again.
	ask("asset:k2:z.mov", false)
	if next := e.next(); next != "asset:k2:z.mov" {
		t.Fatalf("watched: %s", next)
	}
	// y prefetched once the project may be asked for again.
	e.clock.advance(6 * time.Second)
	ask("asset:k2:y.mov", true)
	if next := e.next(); next != "asset:k2:z.mov" {
		t.Fatalf("after the prefetch: %s", next)
	}
}

// Deleting a project stops its proxy being made and removes its proxies;
// removing an account does so for each of its projects.
func TestDeletingAProjectOrAnAccountRemovesItsProxies(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	done := makeInBackground(t, e, maker)
	if err := e.store.DeleteVenusProject(t.Context(), alice, id); err != nil {
		t.Fatal(err)
	}
	waitDone(t, done)
	if _, err := os.Stat(e.store.ProxiesDir(id)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("left: %v", err)
	}

	e, maker, id = newProxyEnv(t)
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if _, err := os.Stat(e.store.ProxyPath(id, proxyVideo)); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	other := e.uploadingAs("k2", "x.mov")
	if _, err := e.give(other, 0); err != nil {
		t.Fatal(err)
	}
	done = makeInBackground(t, e, maker)
	if err := e.store.RemoveAccount(t.Context(), alice); err != nil {
		t.Fatal(err)
	}
	waitDone(t, done)
	for _, project := range []string{id, other.ID} {
		if _, err := os.Stat(e.store.ProxiesDir(project)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s left: %v", project, err)
		}
	}
}

// Starting, the proxies of projects no longer there go; those of a
// project there stay.
func TestStartingRemovesTheProxiesOfProjectsGone(t *testing.T) {
	e, _, id := newProxyEnv(t)
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	gone := filepath.Join(filepath.Dir(e.store.ProxiesDir(id)), "project:gone")
	if err := os.MkdirAll(gone, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(gone, "asset.mp4"), []byte("mp4"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := e.store.TidyProxies(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(gone); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("gone left: %v", err)
	}
	if _, err := os.Stat(e.store.ProxyPath(id, proxyVideo)); err != nil {
		t.Fatalf("kept: %v", err)
	}
}
