package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The suggested tags of a Venus work and the pictures most like a shot
// (docs/specs/venus-candidate-tags.md). The tags are made in the background,
// once the footage's windows are there: beside the scoring and the planning,
// which neither wait for them nor fail with them; and when a page opens a
// work without them. What is kept is which beats show what each tag is of.
// How many there are, which are used and their order is worked out as the
// page asks, from the film as it is then.

const (
	// venusTagsTimeout is how long making a work's tags may take: some eleven
	// requests of the photo library, and more where a phrase fills its places.
	venusTagsTimeout = 3 * time.Minute
	// venusMeansWait is how long a shot's candidates wait for the footage's
	// vectors to be read. 200 videos of a minute are read within half a
	// second; what is read stays, so the next shot goes on from there.
	venusMeansWait = 3 * time.Second
	// venusMeansVideos is how many videos' mean vectors are kept in memory:
	// two of the largest projects, some 3 KB a beat.
	venusMeansVideos = 2 * domain.MaxVenusFiles
)

// Tests make these short.
var (
	// venusTagsRest is how long a work whose tags could not be made is left
	// before a page's opening tries again: longer than a page goes on asking.
	venusTagsRest = 30 * time.Second
	// venusTagsSearchWait is how much of a search's time (refineSearchTimeout)
	// a word that names a tag waits for tags being made. The rest is left for
	// searching for it as for any other text.
	venusTagsSearchWait = 5 * time.Second
)

// venusTagsKept are a work's tags as kept.
type venusTagsKept struct {
	Tags map[string][]domain.VenusTagHit `json:"tags"`
	// Left are the videos that could not be searched, for want of windows or
	// as they were in the trash: the tags are made again once one of them can.
	Left []string `json:"left,omitempty"`
}

// venusTagging are the works whose tags are being made, and when making them
// last failed.
type venusTagging struct {
	mu     sync.Mutex
	making map[string]chan struct{} // closed once made, or failed
	failed map[string]time.Time
	// turn lets one work's tags be made at a time: the photo library encodes
	// one text at a time anyway, and a member's own search waits behind it.
	turn chan struct{}
}

func newVenusTagging() *venusTagging {
	return &venusTagging{making: map[string]chan struct{}{}, failed: map[string]time.Time{}, turn: make(chan struct{}, 1)}
}

// venusTagsKey names what a work's tags are made from: the catalog's input,
// which has the analysis in it, and the words. "" while there is no catalog.
func (s *Store) venusTagsKey(ctx context.Context, projectID string) (string, error) {
	jobID, _, err := s.db.LatestVenusJob(ctx, projectID)
	if errors.Is(err, db.ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	key, state, _, err := s.db.StoredStep(ctx, jobID, "catalog")
	if errors.Is(err, db.ErrNotFound) || err == nil && state != "done" {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return digest(key, domain.VenusTagsVersion()), nil
}

// keptTags are project id's tags as made from what it is made from now; false
// when there are none yet, or only of before.
func (s *Store) keptTags(ctx context.Context, id string) (venusTagsKept, bool, error) {
	var kept venusTagsKept
	want, err := s.venusTagsKey(ctx, id)
	if err != nil || want == "" {
		return kept, false, err
	}
	key, encoded, err := s.db.VenusTags(ctx, id)
	if errors.Is(err, db.ErrNotFound) || err == nil && key != want {
		return kept, false, nil
	}
	if err != nil {
		return kept, false, err
	}
	if err := json.Unmarshal([]byte(encoded), &kept); err != nil {
		return kept, false, fmt.Errorf("project %s tags: %w", id, err)
	}
	return kept, true, nil
}

// tagVenus makes owner's project id's tags in the background and gives what
// closes once they are made or failed; nil when they are not made now: this
// store cannot search, or they failed a moment ago (retry says to try all the
// same).
func (s *Store) tagVenus(owner, id string, retry bool) <-chan struct{} {
	if s.search == nil || s.jobCompute == nil || s.grants == nil {
		return nil
	}
	t := s.tagging
	t.mu.Lock()
	defer t.mu.Unlock()
	if made := t.making[id]; made != nil {
		return made
	}
	if at, ok := t.failed[id]; ok && !retry && s.now().Sub(at) < venusTagsRest {
		return nil
	}
	delete(t.failed, id)
	made := make(chan struct{})
	t.making[id] = made
	if !s.soon(func(ctx context.Context) {
		err := s.makeVenusTags(ctx, owner, id)
		t.mu.Lock()
		defer t.mu.Unlock()
		if err != nil && ctx.Err() == nil {
			t.failed[id] = s.now()
			s.logger.WarnContext(ctx, "a Venus project's tags could not be made", "project", id, "error", err)
		}
		delete(t.making, id)
		close(made)
	}) {
		delete(t.making, id)
		return nil
	}
	return made
}

// makeVenusTags searches for every phrase in owner's project id's footage and
// keeps what the tags are of. Its error says at which step it stopped.
func (s *Store) makeVenusTags(ctx context.Context, owner, id string) error {
	t := s.tagging
	select {
	case t.turn <- struct{}{}:
		defer func() { <-t.turn }()
	case <-ctx.Done():
		return ctx.Err()
	}
	ctx, cancel := context.WithTimeout(ctx, venusTagsTimeout)
	defer cancel()
	for {
		key, err := s.makeTagsOnce(ctx, owner, id)
		if err != nil {
			return err
		}
		// The film generated again meanwhile may have read other footage, and
		// found these being made.
		if now, err := s.venusTagsKey(ctx, id); err != nil || now == "" || now == key {
			return err
		}
	}
}

// makeTagsOnce makes the tags of the footage as the latest job read it, and
// says under which key; "" when there is none.
func (s *Store) makeTagsOnce(ctx context.Context, owner, id string) (string, error) {
	began := s.now()
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if errors.Is(err, domain.ErrNotFound) {
		return "", nil // deleted meanwhile
	}
	if err != nil {
		return "", fmt.Errorf("reading the project: %w", err)
	}
	key, err := s.venusTagsKey(ctx, id)
	if err != nil {
		return "", fmt.Errorf("reading the job: %w", err)
	}
	read, err := s.venusGenerated(ctx, project, id)
	if err != nil {
		return "", fmt.Errorf("reading the job: %w", err)
	}
	if key == "" || read == nil || project.row.GrantID == "" {
		return key, nil // no footage was read
	}
	kept, asked, err := s.searchVenusTags(ctx, project.row.GrantID, read)
	if err != nil {
		return "", err
	}
	encoded, err := json.Marshal(kept)
	if err != nil {
		return "", err
	}
	if err := s.db.KeepVenusTags(ctx, id, key, string(encoded), s.now()); err != nil {
		return "", fmt.Errorf("keeping them: %w", err)
	}
	s.logger.InfoContext(ctx, "a Venus project's tags are made", "project", id, "tags", len(kept.Tags), "videosLeft", len(kept.Left),
		"requests", asked, "seconds", s.now().Sub(began).Seconds())
	return key, nil
}

// searchVenusTags finds the tags' pictures in what read holds, and says how
// often it asked the photo library.
func (s *Store) searchVenusTags(ctx context.Context, grant string, read *venusRead) (venusTagsKept, int, error) {
	kept := venusTagsKept{Tags: map[string][]domain.VenusTagHit{}}
	visible, err := s.searchableVideos(ctx, grant, read.videos)
	if err != nil {
		return kept, 0, fmt.Errorf("looking the videos up: %w", err)
	}
	spans := windowSpans{}
	var videos []videoHead
	for _, video := range read.videos {
		if asset, ok := visible[video.AssetID]; !ok || !allDone(asset.Windows) {
			kept.Left = append(kept.Left, video.AssetID)
			continue
		}
		spans.add(video)
		videos = append(videos, video)
	}
	if len(videos) == 0 {
		return kept, 0, nil
	}
	search := tagSearch{store: s, grant: grant, spans: spans}
	found, err := search.all(ctx, domain.VenusTagPhrases(), videos)
	if err != nil {
		return kept, search.asked, err
	}
	kept.Tags = domain.VenusTagHits(domain.VenusSearchInput{In: read.in, Windows: spans.all()}, found)
	return kept, search.asked, nil
}

// tagSearch searches for phrases until it has every window that passes.
type tagSearch struct {
	store *Store
	grant string
	spans windowSpans
	asked int
}

// all are the windows found for each phrase that passes the search's gate, by
// the phrase: all of those that a tag may keep, however many. The photo
// library answers the most alike 200 of them; where they are all taken and
// the last still passes, it is asked again about fewer videos at a time.
func (t *tagSearch) all(ctx context.Context, phrases []string, videos []videoHead) (map[string][]domain.VenusWindowHit, error) {
	hits, err := t.ask(ctx, phrases, videos)
	if err != nil {
		return nil, err
	}
	found := map[string][]domain.VenusWindowHit{}
	peaks := make([]float64, 0, len(phrases))
	var heard []int
	for i := range phrases {
		windows, peak := t.spans.read(hits[i])
		if len(windows) == 0 {
			if !mayHaveMore(hits[i]) {
				continue
			}
			peak = hits[i][0].Score
		}
		heard, peaks = append(heard, i), append(peaks, peak)
	}
	if len(heard) == 0 {
		return found, nil
	}
	passes, err := t.store.jobCompute.PassingPeaks(ctx, peaks)
	if err != nil {
		return nil, fmt.Errorf("telling which phrases pass: %w", err)
	}
	var short []string
	for n, i := range heard {
		switch {
		case !passes[n]:
		case len(videos) > 1 && mayHaveMore(hits[i]):
			short = append(short, phrases[i])
		default:
			found[phrases[i]], _ = t.spans.read(hits[i])
		}
	}
	return found, t.apart(ctx, short, videos, found)
}

// apart adds to found the windows of phrases among videos, two or more, whose
// places were all taken: among either half of them, and halves of those, until
// none is full. A single video that fills them all is kept as answered: it has
// the tag, however many more of its windows do.
func (t *tagSearch) apart(ctx context.Context, phrases []string, videos []videoHead, found map[string][]domain.VenusWindowHit) error {
	if len(phrases) == 0 {
		return nil
	}
	half := halfOfWindows(videos)
	for _, part := range [][]videoHead{videos[:half], videos[half:]} {
		hits, err := t.ask(ctx, phrases, part)
		if err != nil {
			return err
		}
		var short []string
		for i, phrase := range phrases {
			if len(part) > 1 && mayHaveMore(hits[i]) {
				short = append(short, phrase)
				continue
			}
			windows, _ := t.spans.read(hits[i])
			found[phrase] = append(found[phrase], windows...)
		}
		if err := t.apart(ctx, short, part, found); err != nil {
			return err
		}
	}
	return nil
}

func (t *tagSearch) ask(ctx context.Context, phrases []string, videos []videoHead) ([][]photoWindowMatch, error) {
	ids := make([]string, len(videos))
	for i, video := range videos {
		ids[i] = video.AssetID
	}
	t.asked++
	hits, err := t.store.search.SearchWindowsIn(ctx, t.grant, phrases, searchWindows, ids)
	if err != nil {
		return nil, fmt.Errorf("searching the footage: %w", err)
	}
	if len(hits) != len(phrases) {
		return nil, fmt.Errorf("searching the footage: %d lists for %d phrases", len(hits), len(phrases))
	}
	return hits, nil
}

// mayHaveMore reports whether hits, a phrase's as the photo library answered
// them, most alike first, took every place it has and the last of them still
// passes. Windows the film's analysis does not have take places too.
func mayHaveMore(hits []photoWindowMatch) bool {
	return len(hits) >= searchWindows && domain.KeepByPicture(hits[len(hits)-1].Score)
}

// halfOfWindows is where to part videos, two or more, for either side to have
// about as many windows.
func halfOfWindows(videos []videoHead) int {
	total := 0
	for _, video := range videos {
		total += len(video.Windows)
	}
	before := 0
	for i, video := range videos[:len(videos)-1] {
		if before += len(video.Windows); 2*before >= total {
			return i + 1
		}
	}
	return len(videos) - 1
}

// --- what the page asks ---

// venusFootage is a made film's footage as the cut page may offer it now,
// with the scores of its pictures; nil when what generating read is gone.
func (s *Store) venusFootage(ctx context.Context, kept keptTimeline) (*domain.VenusFootage, *venusRead, error) {
	project := kept.project
	if s.grants == nil || project.row.GrantID == "" {
		return nil, nil, nil
	}
	read, err := s.venusGenerated(ctx, project, project.row.ID)
	if err != nil || read == nil {
		return nil, nil, err
	}
	visible, err := s.searchableVideos(ctx, project.row.GrantID, read.videos)
	if err != nil {
		if assetGone(err) || photosapi.GrantErrorCode(err) == photosapi.GrantNotFound {
			return nil, nil, nil
		}
		return nil, nil, domain.GrantError(err)
	}
	footage := &domain.VenusFootage{In: read.in, Film: kept.timeline, Usable: map[string]bool{}}
	for _, video := range read.videos {
		if asset, ok := visible[video.AssetID]; ok && sameSourceDuration(asset.Duration, video.Duration) {
			footage.Usable[video.AssetID] = true
		}
	}
	read.visible = visible
	footage.Scores, footage.Repeats, err = s.venusPictureScores(ctx, project.row.Owner, project.row.ID, read)
	return footage, read, err
}

// venusPictureScores are the scores a model gave the pictures of the film's
// job, every one of them, and those it found to repeat another, by beat; nil
// for a film whose pictures were not scored. Whichever prompt they were asked
// with: these are what the film was made from.
func (s *Store) venusPictureScores(ctx context.Context, owner, projectID string, read *venusRead) (map[string]float64, map[string]bool, error) {
	models, err := s.db.VenusPictureModels(ctx, owner, projectID)
	if err != nil || len(models) == 0 {
		return nil, nil, err
	}
	pictures := picturesOf(read.in, read.videos)
	beats := make(map[string]string, len(pictures))
	for _, picture := range pictures {
		beats[picture.ID] = picture.Beat
	}
	for _, model := range models {
		memory := pictureMemory{s: s, owner: owner, projectID: projectID, jobID: read.job, model: model, anyPrompt: true}
		scores, err := memory.scores(ctx, pictures)
		if err != nil {
			return nil, nil, err
		}
		if scores == nil {
			continue
		}
		groups, _, err := memory.groups(ctx, domain.VenusKept(pictures, scores))
		if err != nil {
			return nil, nil, err
		}
		of := make(map[string]float64, len(scores))
		for id, score := range scores {
			of[beats[id]] = score
		}
		repeats := map[string]bool{}
		for _, group := range groups {
			for _, id := range group[1:] {
				repeats[beats[id]] = true
			}
		}
		return of, repeats, nil
	}
	return nil, nil, nil
}

// VenusTags are the tags to show of owner's project id. Those not made yet,
// or of before, are made now, in the background: Pending says to ask again.
// The sample has none.
func (s *Store) VenusTags(ctx context.Context, owner, id string) (domain.VenusFootageTags, error) {
	none := domain.VenusFootageTags{Items: []domain.VenusFootageTag{}}
	if id == VenusSampleID {
		return none, nil
	}
	film, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
	if err != nil {
		return none, err
	}
	footage, read, err := s.venusFootage(ctx, film)
	if err != nil || footage == nil {
		return none, err
	}
	kept, made, err := s.keptTags(ctx, id)
	if err != nil {
		return none, err
	}
	// They lack a video that was left out and can be searched now.
	lacking := slices.ContainsFunc(kept.Left, func(video string) bool {
		asset, ok := read.visible[video]
		return ok && allDone(asset.Windows)
	})
	if (!made || lacking) && s.tagVenus(owner, id, false) != nil {
		return domain.VenusFootageTags{Pending: true, Items: footage.Tags(nil)}, nil
	}
	// Those kept, which are true of the others, where none can be made now.
	return domain.VenusFootageTags{Items: footage.Tags(kept.Tags)}, nil
}

// VenusTagCandidates are the pictures of tag that slot of owner's project id
// may take, one of each video, all of them.
func (s *Store) VenusTagCandidates(ctx context.Context, owner, id string, slot int, tag string) (domain.VenusCandidatesAnswer, error) {
	answer := domain.VenusCandidatesAnswer{Slot: slot, Items: []domain.VenusCandidate{}}
	if name, ok := domain.VenusTagOf(tag); !ok || name != tag {
		return answer, domain.ErrInvalid
	}
	if id == VenusSampleID {
		return answer, nil
	}
	film, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
	if err != nil {
		return answer, err
	}
	if slot < 1 || slot > len(film.timeline.Shots) {
		return answer, domain.ErrNotFound
	}
	footage, _, err := s.venusFootage(ctx, film)
	if err != nil || footage == nil {
		return answer, err
	}
	kept, _, err := s.keptTags(ctx, id)
	if err != nil {
		return answer, err
	}
	answer.Items = footage.Tagged(slot, tag, kept.Tags)
	return answer, nil
}

// searchTag is a search whose text names tag: the tag's pictures for slot, as
// a click on it shows them. None when the work has none, or its tags are not
// there in time: the text is then searched for as any other.
func (s *Store) searchTag(ctx context.Context, film keptTimeline, slot int, tag string) []domain.VenusCandidate {
	id := film.project.row.ID
	give := func(problem string, err error) []domain.VenusCandidate {
		if ctx.Err() == nil {
			s.logger.WarnContext(ctx, "a tag searched for by name is searched for as a text", "project", id, "tag", tag, "step", problem, "error", err)
		}
		return nil
	}
	var kept venusTagsKept
	if !domain.VenusBestTag(tag) {
		var made bool
		var err error
		if kept, made, err = s.keptTags(ctx, id); err != nil {
			return give("reading the tags", err)
		}
		if !made {
			done := s.tagVenus(film.project.row.Owner, id, false)
			if done == nil {
				return nil
			}
			waiting := time.NewTimer(venusTagsSearchWait)
			defer waiting.Stop()
			select {
			case <-done:
			case <-waiting.C:
				return nil
			case <-ctx.Done():
				return nil
			}
			if kept, _, err = s.keptTags(ctx, id); err != nil {
				return give("reading the tags", err)
			}
		}
	}
	footage, _, err := s.venusFootage(ctx, film)
	if err != nil {
		return give("reading the footage", err)
	}
	if footage == nil {
		return nil
	}
	return footage.Tagged(slot, tag, kept.Tags)
}

// alikeCandidates are the pictures of the work most like those of slot, one
// the film has; false when that cannot be told, for want of the photo
// library's vectors.
func (s *Store) alikeCandidates(ctx context.Context, film keptTimeline, slot int) (domain.VenusCandidatesAnswer, bool, error) {
	none := domain.VenusCandidatesAnswer{}
	footage, read, err := s.venusFootage(ctx, film)
	if err != nil || footage == nil {
		return none, false, err
	}
	reading, cancel := context.WithTimeout(ctx, venusMeansWait)
	defer cancel()
	// The shot's own video first: analysed again since, it has none to compare
	// by, and the others' would be read for nothing each time a shot is chosen.
	own := slices.DeleteFunc(slices.Clone(read.videos), func(video videoHead) bool {
		return video.AssetID != film.timeline.Shots[slot-1].AssetID
	})
	for _, videos := range [][]videoHead{own, read.videos} {
		footage.Means, err = s.venusBeatMeans(reading, read.job, film.project.row.GrantID, read.in, videos)
		if ctx.Err() != nil {
			return none, false, ctx.Err()
		}
		if err != nil {
			// Part of the footage alone would be ranked, the rest after it.
			s.logger.WarnContext(ctx, "a shot's candidates go without window vectors", "project", film.project.row.ID, "error", err)
			return none, false, nil
		}
		if !footage.Comparable(slot) {
			return none, false, nil
		}
	}
	items, ok := footage.Alike(slot)
	return domain.VenusCandidatesAnswer{Slot: slot, Items: items}, ok, nil
}

// --- how alike pictures are ---

// meansKey is a video as a job read it: whose beats they are, and of which
// windows and cards.
type meansKey struct{ job, asset, object, windows, cards string }

// venusBeatMeans are the mean window vectors of in's beats, each video's read
// from the photo library once and kept in memory: it is the library's to keep
// them (ADR 0038). A video gone, or analysed again since, has none.
func (s *Store) venusBeatMeans(ctx context.Context, jobID, grant string, in domain.VenusFillInput, videos []videoHead) (map[string][]float32, error) {
	byVideo := map[string][]domain.VenusBeat{}
	for _, beat := range domain.VenusBeats(in) {
		byVideo[beat.Video] = append(byVideo[beat.Video], beat)
	}
	means := map[string][]float32{}
	for _, video := range videos {
		beats := byVideo[video.AssetID]
		if len(beats) == 0 {
			continue
		}
		key := meansKey{job: jobID, asset: video.AssetID, object: video.ObjectID, windows: video.Identity, cards: video.CardsIdentity}
		of, known := s.means.Get(key)
		if !known {
			of = map[string][]float32{}
			err := s.venusVideoMeans(ctx, grant, video, beats, of)
			if ctx.Err() != nil {
				return means, ctx.Err()
			}
			if err != nil && !assetGone(err) {
				return means, err
			}
			if len(of) > 0 {
				s.means.Add(key, of)
			}
		}
		maps.Copy(means, of)
	}
	return means, nil
}
