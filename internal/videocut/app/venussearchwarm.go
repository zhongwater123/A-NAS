package app

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Keeping the film page's search ready (docs/architecture/venus-assistant.md,
// 搜索预热): the photo library's text encoder and vector index and the compute
// Worker's text model start on demand, which took some twenty seconds on the
// demo machine, longer than a member waits for a search. While a film page is
// shown they are started ahead and kept running, one for all the pages; once
// the last page has gone, the first two stop by themselves.
//
// A project's first search also reads its descriptions from the photo library
// and has the compute Worker turn them into vectors, a second and a half for
// the largest projects, and one project at a time. That too is done when its
// film page is shown, a little at a time, so that a search never waits for
// much of another project's.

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
	// searchWarmDocuments is how many beats' words the compute Worker, which
	// does one thing at a time, is given at once: a fifth of a second of work.
	searchWarmDocuments = 48
)

// searchWarmth is what keeps the search ready: until when, through which
// project's grant, and whether warmSearch runs.
type searchWarmth struct {
	mu      sync.Mutex
	grantID string
	until   time.Time
	running bool
	// films are the projects whose descriptions are to be prepared, in the
	// order their pages asked, and whether prepareFilms runs.
	films     []warmFilm
	preparing bool
}

type warmFilm struct{ owner, id string }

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

// ask has film's descriptions prepared, once however often it is asked for
// meanwhile, and reports whether prepareFilms is to be started for it.
func (w *searchWarmth) ask(film warmFilm) (start bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !slices.Contains(w.films, film) {
		w.films = append(w.films, film)
	}
	start, w.preparing = !w.preparing, true
	return start
}

// film is the next one to prepare; false when none is left, and prepareFilms
// then ends.
func (w *searchWarmth) film() (warmFilm, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.films) == 0 {
		w.preparing = false
		return warmFilm{}, false
	}
	film := w.films[0]
	w.films = w.films[1:]
	return film, true
}

// The photo library's side and the compute Worker's side of the search, which
// can be started ahead (photosapi.Grants, videocutcompute.Client).
type (
	searchPreparer interface {
		PrepareSearch(ctx context.Context, grantID string) error
	}
	retrievalPreparer interface {
		PrepareRetrieval(ctx context.Context, documents []videocutcompute.SearchDocument) error
	}
)

// KeepSearchWarm is owner's film page of project id being shown: it starts
// what the page's search needs, in the background, keeps it running for
// searchWarmFor, and prepares the project's descriptions: again each time, as
// some may have been written since, which costs little for those prepared
// before. The sample is not searched, and neither is a project that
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
	if project.row.GrantID == "" {
		return
	}
	if s.warmth.hold(project.row.GrantID) {
		s.soon(s.warmSearch)
	}
	if s.warmth.ask(warmFilm{owner: owner, id: id}) {
		s.soon(s.prepareFilms)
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
		both.Go(func() { worker = compute.PrepareRetrieval(ctx, nil) })
	}
	both.Wait()
	return errors.Join(library, worker)
}

// prepareFilms prepares the descriptions of the projects asked for, one after
// another. What fails is left to the project's search, and to the page's next
// ask.
func (s *Store) prepareFilms(ctx context.Context) {
	for ctx.Err() == nil {
		film, ok := s.warmth.film()
		if !ok {
			return
		}
		if err := s.prepareFilm(ctx, film); err != nil && ctx.Err() == nil {
			s.logger.InfoContext(ctx, "a film's descriptions were not prepared for its search", "project", film.id, "error", err)
		}
	}
}

// prepareFilm reads film's descriptions as its search would (retrieve), and
// has the compute Worker keep their vectors.
func (s *Store) prepareFilm(ctx context.Context, film warmFilm) error {
	compute, ok := s.jobCompute.(retrievalPreparer)
	if !ok || s.grants == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, searchWarmTimeout)
	defer cancel()
	project, err := s.liveVenus(ctx, s.db, film.owner, film.id)
	if errors.Is(err, domain.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	generated, err := s.venusGenerated(ctx, project, film.id)
	if err != nil || generated == nil || project.row.GrantID == "" {
		return err
	}
	ids := make([]string, len(generated.videos))
	for i, v := range generated.videos {
		ids[i] = v.AssetID
	}
	assets, err := s.lookupAssets(ctx, project.row.GrantID, ids)
	if err != nil {
		return err
	}
	// As in a search, only words of videos still there, and the same, are
	// given to the Worker.
	objects := map[string]string{}
	described := map[string]bool{}
	for _, a := range assets {
		if searchableAsset(a) {
			objects[a.AssetID], described[a.AssetID] = a.ObjectID, allDone(a.Descriptions)
		}
	}
	shown := map[string]bool{}
	for _, v := range generated.videos {
		object, ok := objects[v.AssetID]
		shown[v.AssetID] = ok && (v.ObjectID == "" || v.ObjectID == object)
	}
	cards := s.describedCards(ctx, project.row.GrantID, generated.in, generated.videos, func(v videoHead) bool {
		return shown[v.AssetID] && described[v.AssetID]
	})
	var documents []videocutcompute.SearchDocument
	for _, id := range generated.in.Catalog {
		card, ok := cards[id]
		if !ok || !shown[card.Video] || len(card.Answer) == 0 {
			continue
		}
		about := s.searchWords(ctx, card)
		for n := range card.Times {
			documents = append(documents, about.document(n+1))
		}
	}
	for some := range slices.Chunk(documents, searchWarmDocuments) {
		if err := compute.PrepareRetrieval(ctx, some); err != nil {
			return err
		}
	}
	return ctx.Err()
}
