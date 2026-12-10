package app_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// proxyMaker stands in for the FFmpeg Worker's proxy operation (#933): it
// answers the original's length, then a stream of data, the fragmented
// proxy FFmpeg made in testdata unless set, cut after cut bytes (all when
// -1), which ends in err once read, io.EOF when nil. ErrProxyUnreadable
// with no cut comes from Proxy itself.
type proxyMaker struct {
	seconds float64
	data    []byte
	cut     int
	err     error
	during  func()
	made    int
	// wait, when set, has the stream say so on wait once it sent its
	// first bytes, and end with ctx.
	wait chan struct{}
}

func newProxyMaker(t *testing.T) *proxyMaker {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "proxy.frag.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	return &proxyMaker{seconds: 2, data: data, cut: -1}
}

func (m *proxyMaker) Proxy(ctx context.Context, _ *os.File) (float64, io.ReadCloser, error) {
	m.made++
	if m.cut < 0 && errors.Is(m.err, app.ErrProxyUnreadable) {
		return 0, nil, m.err
	}
	data := m.data
	if m.cut >= 0 {
		data = data[:m.cut]
	}
	return m.seconds, &proxyStream{ctx: ctx, maker: m, left: data}, nil
}

// proxyStream is what proxyMaker sends.
type proxyStream struct {
	ctx   context.Context
	maker *proxyMaker
	left  []byte
	sent  bool
}

func (s *proxyStream) Read(p []byte) (int, error) {
	if s.sent && s.maker.wait != nil {
		s.maker.wait <- struct{}{}
		<-s.ctx.Done()
		return 0, s.ctx.Err()
	}
	if len(s.left) == 0 {
		if s.maker.during != nil {
			s.maker.during()
		}
		if s.maker.err != nil {
			return 0, s.maker.err
		}
		return 0, io.EOF
	}
	n := copy(p, s.left[:min(len(s.left), 4096)])
	s.left, s.sent = s.left[n:], true
	return n, nil
}

func (s *proxyStream) Close() error { return nil }

// newProxyEnv is uploadEnv whose store makes proxies with a stand-in, and a
// project given its video a.mov.
func newProxyEnv(t *testing.T) (*uploadEnv, *proxyMaker, string) {
	t.Helper()
	e := newUploadEnv(t)
	maker := newProxyMaker(t)
	e.store.SetProxyMaker(maker)
	e.store.SetRoom(true)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	return e, maker, project.ID
}

const proxyVideo = "asset:k1:a.mov"

func (e *uploadEnv) proxyOnce() bool {
	e.t.Helper()
	found, err := e.store.ProxyOnce(e.t.Context())
	if err != nil {
		e.t.Fatal(err)
	}
	return found
}

func (e *uploadEnv) proxyRow(id string) (string, string, int) {
	e.t.Helper()
	state, reason, tries, err := e.store.ProxyRow(e.t.Context(), id, proxyVideo)
	if err != nil {
		e.t.Fatal(err)
	}
	return state, reason, tries
}

// noIncoming checks that making proxies left nothing in .incoming.
func noIncoming(t *testing.T, e *uploadEnv, id string) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(e.store.ProxiesDir(id), ".incoming"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("left in .incoming: %v", entries)
	}
}

// A video given is made into its proxy from the worker's fragments: kept
// as a plain MP4 in its place, ready, listed so and served; nothing is left
// while it was made, and nothing more is due.
func TestAVideoGivenIsMadeIntoItsProxy(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, reason, _ := e.proxyRow(id); state != "ready" || reason != "" {
		t.Fatalf("%s %s", state, reason)
	}
	if maker.made != 1 {
		t.Fatalf("made %d", maker.made)
	}
	made, err := os.ReadFile(e.store.ProxyPath(id, proxyVideo))
	if err != nil {
		t.Fatal(err)
	}
	if moov, mdat := bytes.Index(made, []byte("moov")), bytes.Index(made, []byte("mdat")); moov < 0 || mdat < moov || bytes.Contains(made, []byte("moof")) {
		t.Fatalf("moov at %d, mdat at %d", moov, mdat)
	}
	noIncoming(t, e, id)
	if listed, ok := assetOf(t, e, id, proxyVideo); !ok || listed.Proxy != "ready" {
		t.Fatalf("listed %+v", listed)
	}
	file, err := e.store.VenusProxy(t.Context(), alice, id, proxyVideo, false)
	if err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	if e.proxyOnce() {
		t.Fatal("made again")
	}
}

// The worker failing is tried again 1, then 2 minutes later, and fails the
// proxy as worker_failed the third time; a stream cut short, or one the
// worker says was longer than what came, is such a failure and never ready.
func TestAProxyTheWorkerFailsIsTriedTwiceMore(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	maker.cut, maker.err = 1000, errors.New("the worker stopped")
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 1 {
		t.Fatalf("first: %s %d", state, tries)
	}
	noIncoming(t, e, id)
	if e.proxyOnce() {
		t.Fatal("tried again at once")
	}
	e.clock.advance(time.Minute)
	// All of it came, but the worker's answer does not add up.
	maker.cut, maker.err = -1, errors.New("the stream was cut short")
	if !e.proxyOnce() {
		t.Fatal("not tried again after a minute")
	}
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 2 {
		t.Fatalf("second: %s %d", state, tries)
	}
	if _, err := os.Stat(e.store.ProxyPath(id, proxyVideo)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a short proxy was kept: %v", err)
	}
	e.clock.advance(time.Minute)
	if e.proxyOnce() {
		t.Fatal("tried again before two minutes")
	}
	e.clock.advance(time.Minute)
	maker.err = errors.New("the worker failed again")
	if !e.proxyOnce() {
		t.Fatal("not tried the third time")
	}
	if state, reason, _ := e.proxyRow(id); state != "failed" || reason != "worker_failed" {
		t.Fatalf("third: %s %s", state, reason)
	}
	if _, err := e.store.VenusProxy(t.Context(), alice, id, proxyVideo, false); !errors.Is(err, domain.ErrProxyFailed) {
		t.Fatalf("served: %v", err)
	}
	noIncoming(t, e, id)
}

// An original the worker cannot read, a proxy past its bound and one that
// cannot be rewritten fail as unreadable at once.
func TestAnUnreadableProxyFailsAtOnce(t *testing.T) {
	for name, change := range map[string]func(*proxyMaker){
		"unreadable": func(m *proxyMaker) { m.err = app.ErrProxyUnreadable },
		"no length":  func(m *proxyMaker) { m.seconds = 0 },
		// A broken or crafted file's length: no bound that never fits or
		// overflows (past a day, not a number).
		"not a number":   func(m *proxyMaker) { m.seconds = math.NaN() },
		"endless":        func(m *proxyMaker) { m.seconds = math.Inf(1) },
		"past a day":     func(m *proxyMaker) { m.seconds = 1e9 },
		"overflowing":    func(m *proxyMaker) { m.seconds = 1e13 },
		"past its bound": func(m *proxyMaker) { m.seconds, m.data = 0.01, make([]byte, 3<<20) },
		"no MP4":         func(m *proxyMaker) { m.data = []byte("not an MP4 at all") },
		"nothing":        func(m *proxyMaker) { m.data = nil },
	} {
		t.Run(name, func(t *testing.T) {
			e, maker, id := newProxyEnv(t)
			change(maker)
			if !e.proxyOnce() {
				t.Fatal("nothing was due")
			}
			if state, reason, _ := e.proxyRow(id); state != "failed" || reason != "unreadable" {
				t.Fatalf("%s %s", state, reason)
			}
			noIncoming(t, e, id)
		})
	}
}

// An original in the trash waits 10 minutes, a try not counted, and is made
// once it is back; one gone from the library fails as source_gone.
func TestAProxyWaitsForItsVideoInTheTrashAndFailsForOneGone(t *testing.T) {
	e, _, id := newProxyEnv(t)
	e.lib.trash(proxyVideo)
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 0 {
		t.Fatalf("trashed: %s %d", state, tries)
	}
	e.clock.advance(9 * time.Minute)
	if e.proxyOnce() {
		t.Fatal("looked again too soon")
	}
	e.clock.advance(time.Minute)
	e.lib.set(func() {
		v := e.lib.videos[proxyVideo]
		v.trashed = false
		e.lib.videos[proxyVideo] = v
	})
	if !e.proxyOnce() {
		t.Fatal("not looked again")
	}
	if state, _, _ := e.proxyRow(id); state != "ready" {
		t.Fatalf("restored: %s", state)
	}

	e, _, id = newProxyEnv(t)
	e.lib.set(func() { delete(e.lib.videos, proxyVideo) })
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, reason, _ := e.proxyRow(id); state != "failed" || reason != "source_gone" {
		t.Fatalf("gone: %s %s", state, reason)
	}
}

// A proxy that, at its most, would eat into the room the data volume keeps
// waits ten minutes, uncounted, rather than filling it.
func TestAProxyWaitsForRoomOnTheVolume(t *testing.T) {
	e, _, id := newProxyEnv(t)
	e.store.SetRoom(false)
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 0 {
		t.Fatalf("no room: %s %d", state, tries)
	}
	noIncoming(t, e, id)
	e.clock.advance(9 * time.Minute)
	if e.proxyOnce() {
		t.Fatal("looked again too soon")
	}
	e.clock.advance(time.Minute)
	e.store.SetRoom(true)
	if !e.proxyOnce() {
		t.Fatal("not looked again")
	}
	if state, _, _ := e.proxyRow(id); state != "ready" {
		t.Fatalf("room again: %s", state)
	}
}

// VideoCut's own disk failing, here its room unreadable, is not the
// worker's: the proxy waits ten minutes, uncounted, and never fails as
// worker_failed for it.
func TestAProxyTheStoreCannotKeepWaitsUncounted(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	e.store.SetRoomError(errors.New("statfs failed"))
	for range 4 {
		if !e.proxyOnce() {
			t.Fatal("nothing was due")
		}
		if state, _, tries := e.proxyRow(id); state != "pending" || tries != 0 {
			t.Fatalf("store failing: %s %d", state, tries)
		}
		noIncoming(t, e, id)
		e.clock.advance(9 * time.Minute)
		if e.proxyOnce() {
			t.Fatal("looked again too soon")
		}
		e.clock.advance(time.Minute)
	}
	if maker.made != 4 {
		t.Fatalf("made %d", maker.made)
	}
	e.store.SetRoom(true)
	if !e.proxyOnce() {
		t.Fatal("not looked again")
	}
	if state, _, _ := e.proxyRow(id); state != "ready" {
		t.Fatalf("store back: %s", state)
	}
}

// A project deleted before its proxy took the background place, so that
// deleting it stopped nothing, keeps no directory once the try fails.
func TestAProxyOfAProjectDeletedBeforeItWasTakenLeavesNothing(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	maker.cut, maker.err = 1000, errors.New("the worker stopped")
	maker.during = func() { e.store.Exec(t, "DELETE FROM venus_projects WHERE id = ?", id) }
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if _, err := os.Stat(e.store.ProxiesDir(id)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("left: %v", err)
	}
}

// A project whose grant is gone, as from a Catalog restored without it,
// keeps its proxy pending and asks again only after ten minutes.
func TestAProxyWhoseGrantIsGoneWaits(t *testing.T) {
	e, _, id := newProxyEnv(t)
	e.lib.set(func() {
		for _, g := range e.lib.grants {
			g.revoked = true
		}
	})
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, _, tries := e.proxyRow(id); state != "pending" || tries != 0 {
		t.Fatalf("grant gone: %s %d", state, tries)
	}
	e.clock.advance(9 * time.Minute)
	if e.proxyOnce() {
		t.Fatal("asked again too soon")
	}
}

// A project deleted while its proxy is made keeps no file of it.
func TestAProxyOfAProjectDeletedMeanwhileIsNotKept(t *testing.T) {
	e, maker, id := newProxyEnv(t)
	maker.during = func() {
		if err := e.store.DeleteVenusProject(t.Context(), alice, id); err != nil {
			t.Error(err)
		}
	}
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if _, err := os.Stat(e.store.ProxyPath(id, proxyVideo)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("kept: %v", err)
	}
}

// The service starting removes what proxies being made left; they are
// made again from the start.
func TestStartingRemovesWhatProxiesBeingMadeLeft(t *testing.T) {
	e, _, id := newProxyEnv(t)
	left := filepath.Join(e.store.ProxiesDir(id), ".incoming", proxyVideo+".frag.mp4")
	// A frame half written goes too; a kept one stays (#963 review).
	halfFrame := filepath.Join(e.store.ProxiesDir(id), "frames", ".a@0.jpg1234567")
	keptFrame := filepath.Join(e.store.ProxiesDir(id), "frames", "a@0.jpg")
	for _, file := range []string{left, halfFrame, keptFrame} {
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("half"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.store.TidyProxies(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, gone := range []string{left, halfFrame} {
		if _, err := os.Stat(gone); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("left %s: %v", gone, err)
		}
	}
	if _, err := os.Stat(keptFrame); err != nil {
		t.Fatalf("kept frame: %v", err)
	}
	if !e.proxyOnce() {
		t.Fatal("nothing was due")
	}
	if state, _, _ := e.proxyRow(id); state != "ready" {
		t.Fatalf("%s", state)
	}
}

// Proxies are made in the order their videos were given.
func TestProxiesAreMadeInTheOrderTheirVideosWereGiven(t *testing.T) {
	e, _, id := newProxyEnv(t)
	e.clock.advance(time.Second)
	if _, err := e.give(e.project(alice, id), 1); err != nil {
		t.Fatal(err)
	}
	state := func(video string) string {
		t.Helper()
		state, _, _, err := e.store.ProxyRow(t.Context(), id, video)
		if err != nil {
			t.Fatal(err)
		}
		return state
	}
	if !e.proxyOnce() || state(proxyVideo) != "ready" || state("asset:k1:b.mov") != "pending" {
		t.Fatal("a.mov was not made first")
	}
	if !e.proxyOnce() || state("asset:k1:b.mov") != "ready" {
		t.Fatal("b.mov was not made next")
	}
}
