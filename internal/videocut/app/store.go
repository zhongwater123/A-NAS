// Package app keeps VideoCut's records (剪辑中心, ADR 0038):
// projects, plans, timelines and jobs, in videocut.db on the VideoCut store.
// The videos, their analysis and the films stay in the photo library.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	lru "github.com/hashicorp/golang-lru/v2"
	"golang.org/x/sync/semaphore"

	"github.com/zhongwater123/A-NAS/internal/capacity"
	"github.com/zhongwater123/A-NAS/internal/keylock"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Store is VideoCut's database. Every record names the member it
// belongs to, and every read is for one member.
type Store struct {
	uploadProgress venusUploadProgressBook
	db             *db.DB
	root           string
	grants         Grants
	media          Media
	music          MusicAnalyzer
	compute        MusicComputer
	now            func() time.Time
	logger         *slog.Logger
	// songs serialises the song copies: a copy arriving and the copies
	// no row names any more being removed.
	songs sync.Mutex
	// playbacks makes each song's copy to play once at a time, by its path,
	// and playbackTurns at most playbacksAtOnce of them; maxPlayback is the
	// longest there is, in seconds (venusplayback.go).
	playbacks     keylock.Map[string]
	playbackTurns *semaphore.Weighted
	maxPlayback   int
	// wake tells AnalyzeSongs a song arrived.
	wake chan struct{}
	// filmRender names how this release renders films (venusFilmRenderOf).
	filmRender string
	// eventsFull is the member and work pairs whose events are past
	// maxVenusEventsKept and logged so (venusevents.go).
	eventsFull sync.Map
	// What jobs work with: the compute Worker's VideoCut operations, the
	// FFmpeg worker's editing, the planner, and the songs (the store's
	// own, Chosen, Excerpt and Audio, unless a test sets another).
	jobCompute Compute
	editing    Editing
	planner    Planner
	jobMusic   Music
	// search finds windows by text for editing (#596); without it searching
	// and shuffling are not available.
	search WindowSearch
	// assistant is the film page assistant's table of tools (#887), and
	// assistantModel the model that stands in for the member's Hermes
	// until anas-api drives it (12e); without one a sentence answers
	// assistant_unavailable.
	assistant      *assistantTools
	assistantModel AssistantModel
	// searchDown: the assistant's last search found the photo library's
	// search not available (决策 5, 能不能搜索).
	searchDown atomic.Bool
	// warmth keeps the search ready while a film page is shown
	// (venussearchwarm.go).
	warmth searchWarmth
	// freeMemory is Options.FreeMemory.
	freeMemory func() (uint64, error)
	// thumbnails holds a place for each thumbnail being taken.
	thumbnails chan struct{}
	// proxies are the videos' preview proxies (venusmedia.go).
	proxies Proxies
	// jobWake tells RunJobs a job is due; running holds the running job's
	// cancel.
	jobWake chan struct{}
	// exportWake tells RunVenusExports an export was asked for (#886).
	exportWake chan struct{}
	// proxyWake tells RunVenusProxies a proxy may be due (#935);
	// proxyMaker makes them, nil while no FFmpeg Worker does.
	proxyWake  chan struct{}
	proxyMaker ProxyMaker
	// place is the background place a Venus export and a proxy take in
	// turn; wants when the film page last moved proxies ahead (#936).
	place   *backgroundPlace
	wants   proxyWants
	runMu   sync.Mutex
	running map[string]context.CancelCauseFunc
	// owed are the ends of runs still to be recorded; only the scheduler
	// uses it.
	owed []ending
	// words are the descriptions of footage a search or a question read
	// (footagewords.go).
	words *lru.Cache[footageKey, map[int]json.RawMessage]
	// means are the footage's mean vectors by beat, and tagging the tags being
	// made (venustags.go).
	means   *lru.Cache[meansKey, map[string][]float32]
	tagging *venusTagging
	// beat is how often a running job's lease is renewed (heartbeat).
	beat time.Duration
	// admits is capacity.Admits, which tests replace.
	admits func(path string, incoming int64) (bool, error)
	// markers are the planning markers, one per member with a job wanting
	// a round; nil leaves none.
	markers Markers
	// catalog is the built-in songs (venussongs.go), nil when none is
	// installed.
	catalog *domain.VenusSongs
	// opened is when the store was opened: rounds that stopped short of
	// planning before it do not hold a job back (retryWait).
	opened time.Time
	// plans is how many films, 方案, a job started now makes to choose
	// from; a job keeps the number it started with (jobs.plans).
	plans int
	// members holds a member's lock while a request or reconciling changes
	// that member's projects and grants.
	members keylock.Map[string]
	// reconciling runs one round of Reconcile at a time. reconciled is set
	// once a round went through; seen are the unfinished batches the last
	// round found, which the next one settles.
	reconciling sync.Mutex
	reconciled  atomic.Bool
	seen        map[string]bool

	// Revocations a request asked for run in the background until Close.
	mu         sync.Mutex
	closed     bool
	base       context.Context
	stop       context.CancelFunc
	background sync.WaitGroup
}

// DefaultPlans is how many 方案 a job makes unless Options says otherwise:
// two films to choose from (docs/specs/videocut-center.md, 两个方案). MaxPlans
// is the most a store can be asked for: the contract names the steps of two
// (api/components/videocut.yaml, VideoCutJobStep).
const (
	DefaultPlans = 2
	MaxPlans     = 2
)

// Options are what a store works with.
type Options struct {
	// Grants reaches the photo library's project grants.
	Grants Grants
	// Media decodes songs (the FFmpeg worker); Music finds their structure
	// (the music analysis Worker); Compute picks their excerpts (the
	// compute Worker). Without them songs wait.
	Media   Media
	Music   MusicAnalyzer
	Compute MusicComputer
	// JobCompute, Editing and Planner are what jobs work with besides the
	// songs: the compute Worker's VideoCut operations, the FFmpeg worker's
	// editing and the planner. A store without them keeps projects and
	// songs but makes no film.
	JobCompute Compute
	Editing    Editing
	Planner    Planner
	// WindowSearch finds a grant's windows by text, for editing a film
	// (#596); without it editing cannot search. videocut.go gives the
	// grants' own search (WindowSearchOf).
	WindowSearch WindowSearch
	// Proxies stand in for the videos' preview proxies (venusmedia.go);
	// without them the store opens those made in its directory.
	Proxies Proxies
	// ProxyMaker makes the videos' preview proxies (#935): the FFmpeg
	// Worker's proxy operation. Without it none is made, and they wait.
	ProxyMaker ProxyMaker
	// Markers are the planning markers the waker reads
	// (external.PlanMarkers); without them no member's VNAS is asked to
	// plan.
	Markers Markers
	// AssistantModel answers the film page assistant's sentences until
	// anas-api asks the member's Hermes itself (#887, 12e); without it they
	// answer assistant_unavailable.
	AssistantModel AssistantModel
	// FreeMemory is the memory the system could still give out, in bytes
	// (meminfo.Available): the search's text model is loaded ahead only into
	// some of it (venussearchwarm.go). Without it, always.
	FreeMemory func() (uint64, error)
	// Release names the product release the store and its Workers ship in.
	// Each exported film keeps it: a film another release rendered is
	// rendered again on the next export (venusFilmRenderOf, #1088).
	Release string
	// Plans is how many films, 方案, each job started makes: 0 is
	// DefaultPlans, more than MaxPlans is refused.
	Plans  int
	Now    func() time.Time
	Logger *slog.Logger
}

// Open opens, creating when missing, the store's database in root. Commits
// wait until they are on disk: a job that was told it advanced must still
// have advanced after a power cut.
func Open(ctx context.Context, root string, options Options) (*Store, error) {
	if options.Grants == nil {
		return nil, errors.New("the VideoCut store needs the photo library's grants")
	}
	if options.Plans < 0 || options.Plans > MaxPlans {
		return nil, fmt.Errorf("the VideoCut store makes at most %d 方案 a job, not %d", MaxPlans, options.Plans)
	}
	assistant, err := loadAssistantTools()
	if err != nil {
		return nil, err
	}
	database, err := db.Open(ctx, root)
	if err != nil {
		return nil, err
	}
	words, err := lru.New[footageKey, map[int]json.RawMessage](footageWordsVideos)
	if err != nil {
		return nil, errors.Join(err, database.Close())
	}
	means, err := lru.New[meansKey, map[string][]float32](venusMeansVideos)
	if err != nil {
		return nil, errors.Join(err, database.Close())
	}
	store := &Store{db: database, root: root, words: words, means: means, tagging: newVenusTagging(), grants: options.Grants, media: options.Media, music: options.Music, compute: options.Compute,
		assistant: assistant, assistantModel: options.AssistantModel,
		now: options.Now, logger: options.Logger, wake: make(chan struct{}, 1), filmRender: venusFilmRenderOf(options.Release),
		jobCompute: options.JobCompute, editing: options.Editing, planner: options.Planner, search: options.WindowSearch, thumbnails: make(chan struct{}, MaxThumbnails),
		jobWake: make(chan struct{}, 1), exportWake: make(chan struct{}, 1), proxyWake: make(chan struct{}, 1), proxyMaker: options.ProxyMaker,
		place: newBackgroundPlace(), wants: proxyWants{videos: map[string]time.Time{}, projects: map[string]time.Time{}}, running: map[string]context.CancelCauseFunc{}, beat: heartbeat,
		admits: capacity.Admits, markers: options.Markers, plans: options.Plans, proxies: options.Proxies, freeMemory: options.FreeMemory,
		playbackTurns: semaphore.NewWeighted(playbacksAtOnce), maxPlayback: maxPlaybackSeconds}
	if store.plans == 0 {
		store.plans = DefaultPlans
	}
	if store.proxies == nil {
		store.proxies = proxyFiles{db: database, root: root}
	}
	store.jobMusic = store
	// Without a stand-in, the member's VNAS plans, where markers reach it.
	if store.planner == nil && store.markers != nil {
		store.planner = store.VNASPlanner()
	}
	if store.now == nil {
		store.now = time.Now
	}
	store.opened = store.now()
	if store.logger == nil {
		store.logger = slog.Default()
	}
	switch catalog, err := loadCatalog(filepath.Join(root, CatalogDir)); {
	case err != nil:
		store.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
	case catalog == nil:
		store.logger.InfoContext(ctx, "no song catalog is installed", "dir", filepath.Join(root, CatalogDir))
	default:
		store.catalog = catalog
	}
	store.base, store.stop = context.WithCancel(context.Background())
	return store, nil
}

// StartWorkers recovers durable work before accepting requests. Close cancels
// and joins the workers before closing their database.
func (s *Store) StartWorkers(ctx context.Context) error {
	if err := s.RecoverJobs(ctx); err != nil {
		return err
	}
	if err := s.ReclaimSongs(ctx); err != nil {
		return err
	}
	// The Venus exports rendering when the service stopped render again
	// from their first shot (#886).
	if err := s.restartVenusExports(ctx); err != nil {
		return err
	}
	// The proxies being made when it stopped are made again (#935), and
	// those of projects deleted while it stopped go (#936).
	if err := s.tidyProxies(ctx); err != nil {
		return err
	}
	// Copies to play are made again when they are asked for: one that cannot
	// be removed now is no reason not to start.
	if err := s.tidyPlayback(); err != nil {
		s.logger.WarnContext(ctx, "removing unused song copies to play failed", "error", err)
	}
	s.soon(s.AnalyzeSongs)
	s.soon(s.RunJobs)
	s.soon(s.sweepVenusEvery)
	if s.editing != nil {
		s.soon(s.RunVenusExports)
	}
	if s.proxyMaker != nil {
		s.soon(s.RunVenusProxies)
	}
	s.soon(s.sweepAssistantEvery)
	return nil
}

// Close stops the revocations, the song analysis and the job still running,
// which stay queued, and closes the database.
func (s *Store) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.stop()
	s.background.Wait()
	return s.db.Close()
}

// soon runs work in the background unless the store is closing, and says
// whether it does.
func (s *Store) soon(work func(context.Context)) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.background.Go(func() { work(s.base) })
	return true
}
