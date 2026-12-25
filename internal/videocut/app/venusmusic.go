package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus film's song (docs/architecture/venus-generate.md, 决策 2): the
// job's venus-song step reads the project's song as it is now, not as the
// job's snapshot took it, since the server may replace an imported song
// found unusable after generating started (#719); and GET .../song draws
// the empty parts of 生成中 from the same parts and slots.

// venusMusicVersion is the version of how venus-song cuts the parts and
// slots; a new one redoes the step and the planning after it.
const venusMusicVersion = "venus-music/v5-lengths"

// venusSongResult is what the venus-song step keeps: the song it read, the
// length the film is cut to and its music, with the slots cut for the
// starred videos (WithStarSlots), and the music of every length the song
// has, without them: a film whose pictures are too few for its length takes
// a shorter one of these (domain.VenusFit). Length and Lengths are empty in
// a film made before there were three.
type venusSongResult struct {
	Song    domain.VenusSong          `json:"song"`
	Length  domain.VenusLength        `json:"length,omitempty"`
	Music   domain.VenusMusic         `json:"music"`
	Lengths []domain.VenusLengthMusic `json:"lengths,omitempty"`
}

// venusSong is owner's project id's song as it is now, with its structure:
// ErrNoSong without one, ErrSongAnalyzing while an imported one is
// analysed, ErrVenusSongUnusable when it cannot be used (an imported song
// with no catalog to replace it, a song of the catalog no longer in it).
func (s *Store) venusSong(ctx context.Context, owner, id string) (domain.VenusSong, videocutcompute.Structure, error) {
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusSong{}, videocutcompute.Structure{}, err
	}
	return s.venusProjectSong(ctx, project)
}

func (s *Store) venusProjectSong(ctx context.Context, project *venusProject) (domain.VenusSong, videocutcompute.Structure, error) {
	song := project.settings.Song
	switch {
	case song == nil:
		return domain.VenusSong{}, videocutcompute.Structure{}, domain.ErrNoSong
	case song.Status == domain.VenusSongAnalysing:
		return *song, videocutcompute.Structure{}, domain.ErrSongAnalyzing
	case song.Source == domain.VenusSongImported && song.Status == domain.VenusSongUnusable && s.catalog != nil &&
		project.in(venusSongReplaceable...) == nil:
		// The server puts the song chosen before in its place (#719): the
		// step waits for that rather than failing.
		return *song, videocutcompute.Structure{}, domain.ErrSongAnalyzing
	case song.Status != domain.VenusSongReady:
		return *song, videocutcompute.Structure{}, domain.ErrVenusSongUnusable
	case song.Source == domain.VenusSongBuiltin:
		found, ok := s.catalog.Song(song.ID)
		if !ok {
			return *song, videocutcompute.Structure{}, domain.ErrVenusSongUnusable
		}
		return *song, found.Structure, nil
	}
	row, err := s.song(ctx, s.db, song.ID)
	if errors.Is(err, domain.ErrNoSong) {
		return *song, videocutcompute.Structure{}, domain.ErrVenusSongUnusable
	}
	if err != nil {
		return *song, videocutcompute.Structure{}, err
	}
	if row.analysis.Structure == nil {
		return *song, videocutcompute.Structure{}, domain.ErrSongAnalyzing
	}
	return *song, *row.analysis.Structure, nil
}

// venusSongStepError is what the venus-song step makes of the song's
// state: an imported song still analysed is waited for (PRD 3.4), without
// counting; one that cannot be used fails the project as service_down
// (决策 2, 歌仍不可用).
func venusSongStepError(err error) error {
	switch {
	case errors.Is(err, domain.ErrSongAnalyzing):
		return &stepWait{reason: WaitAnalysis, delay: waitPoll}
	case errors.Is(err, domain.ErrNoSong), errors.Is(err, domain.ErrVenusSongUnusable):
		return failVenusAs(VenusStepGenerate, VenusServiceDown, "成片的歌不可用：%v", err)
	}
	return err
}

func venusStarCount(run *jobRun) int {
	if run.settings.Venus == nil {
		return 0
	}
	return len(run.settings.Venus.Starred)
}

// venusJobLength is the length run's film was asked for. A job from before
// there were three takes the one its project reads as (settleLength).
func (s *Store) venusJobLength(ctx context.Context, run *jobRun) (domain.VenusLength, error) {
	if run.settings.Venus != nil && run.settings.Venus.Length != "" {
		return run.settings.Venus.Length, nil
	}
	project, err := s.liveVenus(ctx, s.db, run.owner, run.venusProjectID)
	if err != nil {
		return "", err
	}
	return project.settings.Length, nil
}

// venusSongKey is the venus-song step's key: the song's source, id and
// structure as read now, so that a song replaced or analysed again redoes
// the step and the planning after it, and the length asked for.
func (s *Store) venusSongKey(ctx context.Context, run *jobRun) (string, error) {
	song, structure, err := s.venusSong(ctx, run.owner, run.venusProjectID)
	if err != nil {
		return "", venusSongStepError(err)
	}
	length, err := s.venusJobLength(ctx, run)
	if err != nil {
		return "", err
	}
	run.venusStructure = &structure
	return digest(song.Source, song.ID, digestJSON(structure), string(length), digestJSON(venusStarCount(run)), venusMusicVersion), nil
}

// venusSongStep cuts the film's parts and slots from the song its key read.
func (s *Store) venusSongStep(ctx context.Context, run *jobRun) (any, error) {
	song, structure, err := s.venusSong(ctx, run.owner, run.venusProjectID)
	if err != nil {
		return nil, venusSongStepError(err)
	}
	if run.venusStructure == nil || digestJSON(structure) != digestJSON(*run.venusStructure) {
		return nil, errors.New("the song changed while its parts were being cut")
	}
	length, err := s.venusJobLength(ctx, run)
	if err != nil {
		return nil, err
	}
	lengths := domain.VenusLengths(structure)
	chosen, ok := domain.VenusLengthFor(lengths, length)
	if !ok {
		return nil, failVenusAs(VenusStepGenerate, VenusServiceDown, "成片的歌找不到可剪的段落")
	}
	return venusSongResult{Song: song, Length: chosen.Length, Music: chosen.Music.WithStarSlots(venusStarCount(run)), Lengths: lengths}, nil
}

// venusSongDone is what jobID's venus-song step kept, read from q, the
// database or a transaction in it.
func venusSongDone(ctx context.Context, q interface {
	DoneStepResult(ctx context.Context, jobID, name string) (string, error)
}, jobID string) (venusSongResult, error) {
	kept, err := q.DoneStepResult(ctx, jobID, StepVenusSong)
	if err != nil {
		return venusSongResult{}, fmt.Errorf("the job has no song yet: %w", err)
	}
	var song venusSongResult
	return song, json.Unmarshal([]byte(kept), &song)
}

// venusPlanMusic is a Venus film's music as the planning reads it.
func venusPlanMusic(song venusSongResult) json.RawMessage {
	return domain.VenusPlanMusic(song.Song.Title, song.Music)
}

// venusBriefRequest is request for a job of settings: a Venus job's says so
// (决策 3); any other's is left as it is. Starred videos are not named to
// the planning: the fill puts them in.
func venusBriefRequest(request videocutcompute.PlanBriefRequest, settings domain.JobSettings) videocutcompute.PlanBriefRequest {
	request.Venus = settings.Venus != nil
	return request
}

// VenusSongStructure is owner's project id's film parts and slots as its
// song makes them (GET .../song): ErrNoSong without a song, ErrSongNotReady
// while it is analysed or when it cannot be used. A part's label is 段落 N
// until the timeline names it.
func (s *Store) VenusSongStructure(ctx context.Context, owner, id string) (domain.VenusSongStructure, error) {
	if id == VenusSampleID {
		return domain.VenusSongStructure{}, domain.ErrNoSong
	}
	// Once the timeline exists, use the exact span and slots its job kept.
	// Recomputing them on an upgrade would move an older film's soundtrack.
	p, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusSongStructure{}, err
	}
	if p.made() {
		jobID, _, err := s.db.LatestVenusJob(ctx, id)
		if err != nil {
			return domain.VenusSongStructure{}, err
		}
		kept, err := venusSongDone(ctx, s.db, jobID)
		if err != nil {
			return domain.VenusSongStructure{}, err
		}
		return domain.VenusStructureOf(kept.Song, kept.Music), nil
	}
	song, structure, err := s.venusProjectSong(ctx, p)
	switch {
	case errors.Is(err, domain.ErrSongAnalyzing), errors.Is(err, domain.ErrVenusSongUnusable):
		return domain.VenusSongStructure{}, fmt.Errorf("%w: %w", domain.ErrSongNotReady, err)
	case err != nil:
		return domain.VenusSongStructure{}, err
	}
	chosen, ok := domain.VenusLengthFor(domain.VenusLengths(structure), p.settings.Length)
	if !ok {
		return domain.VenusSongStructure{}, domain.ErrSongNotReady
	}
	stars := 0
	for _, file := range p.files {
		if file.Starred {
			stars++
		}
	}
	return domain.VenusStructureOf(song, chosen.Music.WithStarSlots(stars)), nil
}
