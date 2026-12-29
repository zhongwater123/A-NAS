package app

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photosapi"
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
	// searchWarmTimeout bounds reaching them once, a cold start of some
	// twenty seconds included. It ends before the next one is due, so a
	// Worker busy with something long delays neither the vector index, which
	// is reached first, nor the other side.
	searchWarmTimeout = 25 * time.Second
	// filmPrepareTimeout bounds preparing one project's descriptions.
	filmPrepareTimeout = time.Minute
	// retrievalMemory is what the compute Worker's text model takes, 352 MiB
	// (deploy/models/videocut-jd.json, memoryBytes), rounded up.
	retrievalMemory = 384 << 20
	// retrievalRoomEvery is how often memory is looked at again while there
	// is too little for that model.
	retrievalRoomEvery = 5 * time.Second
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
	// libraryAsked is whether the photo library's side, which frees memory
	// for the search and takes most of it, has had its turn.
	libraryAsked bool
}

type warmFilm struct{ owner, id string }

// hold keeps the search ready for searchWarmFor from now through grantID, and
// reports whether warmSearch is to be started for it.
func (w *searchWarmth) hold(grantID string) (start bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.grantID, w.until = grantID, time.Now().Add(searchWarmFor)
	start, w.running = !w.running, true
	if start {
		w.libraryAsked = false
	}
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

// warmSearch reaches both sides of the search every searchWarmEvery while a
// film page is shown, each on its own: one that is slow or fails holds the
// other back no more than its next turn.
func (s *Store) warmSearch(ctx context.Context) {
	turn := time.NewTicker(searchWarmEvery)
	defer turn.Stop()
	library, worker := warmSide{name: "photo library"}, warmSide{name: "compute worker"}
	for {
		grantID, wanted := s.warmth.next()
		if !wanted {
			return
		}
		var both sync.WaitGroup
		both.Go(func() {
			s.warmSide(ctx, &library, func(ctx context.Context) error { return s.prepareLibrary(ctx, grantID) })
		})
		both.Go(func() {
			s.warmSide(ctx, &worker, func(ctx context.Context) error { return s.prepareRetrieval(ctx, nil) })
		})
		select {
		case <-ctx.Done():
		case <-turn.C:
		}
		// Both have ended by now (searchWarmTimeout).
		both.Wait()
		if ctx.Err() != nil {
			return
		}
	}
}

// warmSide is one side of the search kept ready, and whether it was not
// reached the last time.
type warmSide struct {
	name    string
	failing bool
}

// warmSide reaches one side once. Not reaching it is logged when it begins: a
// search then starts it itself. One that does not answer in time is most
// likely busy, and running.
func (s *Store) warmSide(ctx context.Context, side *warmSide, prepare func(context.Context) error) {
	within, cancel := context.WithTimeout(ctx, searchWarmTimeout)
	defer cancel()
	err := prepare(within)
	if ctx.Err() != nil {
		return
	}
	if err != nil && !side.failing {
		if within.Err() != nil && !errors.Is(err, errNoRetrievalRoom) {
			s.logger.InfoContext(ctx, "the film page's search was not reached in time; it is busy or starting", "side", side.name)
		} else {
			s.logger.WarnContext(ctx, "the film page's search could not be started ahead", "side", side.name, "error", err)
		}
	}
	side.failing = err != nil
}

// prepareLibrary starts the photo library's side and waits until it runs.
func (s *Store) prepareLibrary(ctx context.Context, grantID string) error {
	defer s.warmth.libraryDone()
	grants, ok := s.grants.(searchPreparer)
	if !ok {
		return nil
	}
	return grants.PrepareSearch(ctx, grantID)
}

func (w *searchWarmth) libraryDone() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.libraryAsked = true
}

var errNoRetrievalRoom = errors.New("too little memory to load the search's text model ahead")

// prepareRetrieval has the compute Worker load its text model and keep the
// vectors of documents, once there is memory for it.
func (s *Store) prepareRetrieval(ctx context.Context, documents []videocutcompute.SearchDocument) error {
	compute, ok := s.jobCompute.(retrievalPreparer)
	if !ok {
		return nil
	}
	for !s.retrievalRoom() {
		select {
		case <-ctx.Done():
			return fmt.Errorf("%w: %w", errNoRetrievalRoom, ctx.Err())
		case <-time.After(retrievalRoomEvery):
		}
	}
	return compute.PrepareRetrieval(ctx, documents)
}

// retrievalRoom reports whether the text model may be loaded ahead. Until the
// photo library has had its turn, what its side takes is left free too: the
// two would otherwise both count on the same memory. A Worker that holds the
// model already is not reached either while memory is this short, and loses
// nothing by it: it does not stop when idle.
func (s *Store) retrievalRoom() bool {
	if s.freeMemory == nil {
		return true
	}
	free, err := s.freeMemory()
	if err != nil {
		return true
	}
	need := uint64(photosapi.SearchMemoryFloor + retrievalMemory)
	s.warmth.mu.Lock()
	defer s.warmth.mu.Unlock()
	if !s.warmth.libraryAsked {
		need += photosapi.SearchMemory
	}
	return free >= need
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
	if _, ok := s.jobCompute.(retrievalPreparer); !ok || s.grants == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, filmPrepareTimeout)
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
		if err := s.prepareRetrieval(ctx, some); err != nil {
			return err
		}
	}
	return ctx.Err()
}
