package app

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"
)

// How the proxy queue shares with the rest (#936,
// docs/architecture/venus-preview-proxy.md, 决策 3 and 4): a Venus export
// and a proxy take one background place in turn, an export taking it from
// a proxy, so that Venus asks the FFmpeg Worker for one background request
// at a time; the film page asking for a proxy not made yet moves it, and
// its project, ahead; and deleting a project or an account stops its proxy
// and removes its files.

var (
	// errYieldedToExport cancels the proxy being made when an export needs
	// the background place.
	errYieldedToExport = errors.New("the proxy gave its turn to an export")
	// errProxyProjectGone cancels the proxy being made when its project is
	// deleted.
	errProxyProjectGone = errors.New("the proxy's project was deleted")
)

// wantedEvery bounds how often the film page asking moves a proxy, and a
// project's proxies, ahead (决策 4, 两层各 10 秒节流).
const wantedEvery = 10 * time.Second

// backgroundPlace is the one place a Venus export and a proxy take in turn
// (决策 3). A proxy takes it only while no export holds it or waits for it;
// an export waiting cancels the proxy holding it.
//
// It is one for the store, not one a project: at most one proxy is made at
// a time, whatever projects wait, however many loops ask. The FFmpeg Worker
// has two background places and sets no bound of its own on proxies; this
// queue is what keeps them to one, so that 剪辑 keeps the other (user
// decision of 12-07, in the review of #943).
type backgroundPlace struct {
	mu sync.Mutex
	// held is whether the place is taken; exports how many exports wait.
	held    bool
	exports int
	// project and cancel are the proxy holding it's, "" and nil for none.
	project string
	cancel  context.CancelCauseFunc
	// changed is closed, and made anew, as the place is let go.
	changed chan struct{}
}

func newBackgroundPlace() *backgroundPlace {
	return &backgroundPlace{changed: make(chan struct{})}
}

// takeForExport waits for the place, cancelling the proxy holding it, until
// ctx ends.
func (p *backgroundPlace) takeForExport(ctx context.Context) error {
	p.mu.Lock()
	p.exports++
	for p.held {
		if p.cancel != nil {
			p.cancel(errYieldedToExport)
		}
		changed := p.changed
		p.mu.Unlock()
		select {
		case <-ctx.Done():
			p.mu.Lock()
			p.exports--
			p.mu.Unlock()
			return ctx.Err()
		case <-changed:
		}
		p.mu.Lock()
	}
	p.exports--
	p.held = true
	p.mu.Unlock()
	return nil
}

// takeForProxy takes the place for a proxy of project, which cancel stops,
// unless it is held or an export waits for it.
func (p *backgroundPlace) takeForProxy(project string, cancel context.CancelCauseFunc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.held || p.exports > 0 {
		return false
	}
	p.held, p.project, p.cancel = true, project, cancel
	return true
}

// busy reports whether the place is held or an export waits for it.
func (p *backgroundPlace) busy() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.held || p.exports > 0
}

// takeExportPlace takes the background place for an export, from the proxy
// being made, until ctx ends; release lets it go and wakes the queue, so
// that the proxy that gave its turn is made first.
func (s *Store) takeExportPlace(ctx context.Context) (release func(), err error) {
	if err := s.place.takeForExport(ctx); err != nil {
		return nil, err
	}
	return func() {
		s.place.release()
		s.wakeProxies()
	}, nil
}

// cancelProject stops the proxy holding the place if it is of project.
func (p *backgroundPlace) cancelProject(project string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cancel != nil && p.project == project {
		p.cancel(errProxyProjectGone)
	}
}

// release lets the place go.
func (p *backgroundPlace) release() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.held, p.project, p.cancel = false, "", nil
	close(p.changed)
	p.changed = make(chan struct{})
}

// proxyWants is when the film page last moved a proxy, and a project's
// proxies, ahead.
type proxyWants struct {
	mu       sync.Mutex
	videos   map[string]time.Time
	projects map[string]time.Time
}

// due reports whether key was not moved ahead within wantedEvery of now in
// at, and notes it was now; old notes are forgotten.
func due(at map[string]time.Time, key string, now time.Time) bool {
	if last, ok := at[key]; ok && now.Sub(last) < wantedEvery {
		return false
	}
	if len(at) > 1000 {
		for other, last := range at {
			if now.Sub(last) >= wantedEvery {
				delete(at, other)
			}
		}
	}
	at[key] = now
	return true
}

// wantProxy moves project id's video assetID's proxy, not made yet, ahead
// as the film page asks for it (决策 4): the project's before other
// projects' asked for earlier, and the video before the project's others.
// The two are kept apart (wanted_at, asked_at), so that the project asked
// for again never puts the shot watched level with the rest. prefetch, the
// page fetching the next shot ahead, moves the project alone, so that it
// never comes before the shot being watched. Each is moved at most once in
// wantedEvery.
func (s *Store) wantProxy(ctx context.Context, id, assetID string, prefetch bool) {
	now := s.now()
	s.wants.mu.Lock()
	project := due(s.wants.projects, id, now)
	video := !prefetch && due(s.wants.videos, id+"\x00"+assetID, now)
	s.wants.mu.Unlock()
	if !project && !video {
		return
	}
	var err error
	if project {
		err = s.db.WantVenusProject(ctx, id, now)
	}
	if video && err == nil {
		err = s.db.AskVenusProxy(ctx, id, assetID, now)
	}
	if err != nil {
		s.logger.WarnContext(ctx, "moving a Venus proxy ahead failed", "project", id, "asset", assetID, "error", err)
		return
	}
	s.wakeProxies()
}

// removeProxies stops project id's proxy being made and removes its
// proxies, its row gone with the project.
func (s *Store) removeProxies(id string) {
	s.place.cancelProject(id)
	if err := os.RemoveAll(proxyDir(s.root, id)); err != nil {
		s.logger.Warn("removing a Venus project's proxies failed", "project", id, "error", err)
	}
}
