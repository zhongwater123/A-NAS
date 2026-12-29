package app

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Keeping the film page's search ready (docs/architecture/venus-assistant.md,
// 搜索预热): the photo library's text encoder and vector index and the compute
// Worker's text model start on demand, which took some twenty seconds on the
// demo machine, longer than a member waits for a search. While a film page is
// shown they are started ahead and kept running, one for all the pages; once
// the last page has gone, the first two stop by themselves.

const (
	// searchWarmFor is how long one ask from a film page lasts: past the
	// minute after which the page asks again (KEEP_WARM,
	// web/src/videocut/model/assistant.ts).
	searchWarmFor = 90 * time.Second
	// searchWarmEvery is how often they are reached meanwhile: well within
	// the minute the vector index's connection may idle, the shortest of
	// their idle times.
	searchWarmEvery = 30 * time.Second
	// searchWarmTimeout bounds reaching them once, a cold start included.
	searchWarmTimeout = time.Minute
)

// searchWarmth is what keeps the search ready: until when, through which
// project's grant, and whether warmSearch runs.
type searchWarmth struct {
	mu      sync.Mutex
	grantID string
	until   time.Time
	running bool
}

// hold keeps the search ready for searchWarmFor from now through grantID, and
// reports whether warmSearch is to be started for it.
func (w *searchWarmth) hold(grantID string) (start bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.grantID, w.until = grantID, time.Now().Add(searchWarmFor)
	start, w.running = !w.running, true
	return start
}

// next is the grant to reach them through now; false once no page asked for
// searchWarmFor, and warmSearch then ends.
func (w *searchWarmth) next() (string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.running = time.Now().Before(w.until)
	return w.grantID, w.running
}

// The photo library's side and the compute Worker's side of the search, which
// can be started ahead (photosapi.Grants, videocutcompute.Client).
type (
	searchPreparer interface {
		PrepareSearch(ctx context.Context, grantID string) error
	}
	retrievalPreparer interface {
		PrepareRetrieval(ctx context.Context) error
	}
)

// KeepSearchWarm is owner's film page of project id being shown: it starts
// what the page's search needs, in the background, and keeps it running for
// searchWarmFor. The sample is not searched, and neither is a project that
// is not theirs or is gone.
func (s *Store) KeepSearchWarm(ctx context.Context, owner, id string) {
	if id == VenusSampleID || s.search == nil || s.jobCompute == nil {
		return
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		if !errors.Is(err, domain.ErrNotFound) && ctx.Err() == nil {
			s.logger.WarnContext(ctx, "the film page's search is not started ahead", "project", id, "error", err)
		}
		return
	}
	if project.row.GrantID != "" && s.warmth.hold(project.row.GrantID) {
		s.soon(s.warmSearch)
	}
}

// warmSearch reaches what the search needs every searchWarmEvery while a film
// page is shown. A failure is logged when it begins: a search then starts
// them itself.
func (s *Store) warmSearch(ctx context.Context) {
	failing := false
	for {
		grantID, wanted := s.warmth.next()
		if !wanted {
			return
		}
		err := s.prepareSearch(ctx, grantID)
		if ctx.Err() != nil {
			return
		}
		if err != nil && !failing {
			s.logger.WarnContext(ctx, "the film page's search could not be started ahead", "error", err)
		}
		failing = err != nil
		select {
		case <-ctx.Done():
			return
		case <-time.After(searchWarmEvery):
		}
	}
}

// prepareSearch starts both sides at once, as each takes seconds, and waits
// until they run.
func (s *Store) prepareSearch(ctx context.Context, grantID string) error {
	ctx, cancel := context.WithTimeout(ctx, searchWarmTimeout)
	defer cancel()
	var library, worker error
	var both sync.WaitGroup
	if grants, ok := s.grants.(searchPreparer); ok {
		both.Go(func() { library = grants.PrepareSearch(ctx, grantID) })
	}
	if compute, ok := s.jobCompute.(retrievalPreparer); ok {
		both.Go(func() { worker = compute.PrepareRetrieval(ctx) })
	}
	both.Wait()
	return errors.Join(library, worker)
}
