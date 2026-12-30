package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Editing a Venus film on the cut page (#884, docs/architecture/venus-cut.md
// 9b): the slots' candidates, the edits, and bounded undo and redo, all
// on the timeline's revision (M6-5, 12-04 决定第 1 条). The rules are
// domain's (venusedit.go); here they are read and kept. An edit, undo or redo
// is kept only on the revision it was made on, in the member's lock; it takes
// an exported project back to ready, its film no longer the timeline's,
// nor offered to download (M9-1).

// VenusCandidates are slot's candidates in owner's project id, at most six
// (M7-1). The sample's are kept with its timeline as installed (#852 G7).
func (s *Store) VenusCandidates(ctx context.Context, owner, id string, slot int, distinctAssets bool) (domain.VenusCandidatesAnswer, error) {
	if id == VenusSampleID {
		return s.sampleCandidates(slot, distinctAssets)
	}
	kept, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
	if err != nil {
		return domain.VenusCandidatesAnswer{}, err
	}
	if distinctAssets && slot > 0 && slot <= len(kept.timeline.Shots) {
		if alike, ok, err := s.alikeCandidates(ctx, kept, slot); ok || err != nil {
			return alike, err
		}
		// How alike the pictures are is not known: as the planning ranked them.
		list := kept.timeline.RefinementPool(slot)
		available, err := s.usableFootage(ctx, kept.project, list)
		if err != nil {
			return domain.VenusCandidatesAnswer{}, err
		}
		return kept.timeline.RefinementAnswer(slot, slices.DeleteFunc(list, func(c domain.VenusShot) bool {
			return !sameSourceDuration(available[c.AssetID], c.SourceDuration)
		})), nil
	}
	return kept.timeline.CandidatesAnswer(slot, distinctAssets)
}

// VenusProjectAssets are the videos given to owner's project id, in the
// order of its list, and how their analysis and proxies stand (listVideoCutProjectAssets,
// M7-4 已导入素材). The sample's are the ones installed with it (#852 G7).
func (s *Store) VenusProjectAssets(ctx context.Context, owner, id string) ([]domain.VenusAsset, error) {
	if id == VenusSampleID {
		return s.sampleVideos()
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return nil, err
	}
	proxies, err := s.db.VenusProxyStates(ctx, id)
	if err != nil {
		return nil, err
	}
	assets := []domain.VenusAsset{}
	for _, file := range project.files {
		if file.AssetID != "" {
			asset := venusAsset(file)
			if state, ok := proxies[file.AssetID]; ok {
				asset.Proxy = state
			}
			assets = append(assets, asset)
		}
	}
	return assets, nil
}

// EditVenusTimeline makes edit on revision base of owner's project id's
// timeline (editVideoCutTimeline).
func (s *Store) EditVenusTimeline(ctx context.Context, owner, id string, base int, edit domain.VenusEdit) (domain.VenusTimelineAnswer, error) {
	sources, err := s.editSources(ctx, owner, id, edit)
	if err != nil {
		return domain.VenusTimelineAnswer{}, err
	}
	var order []string
	if edit.Kind == domain.VenusReplace || edit.Kind == domain.VenusSetInPoint {
		order, err = s.checkRefinement(ctx, owner, id, base, edit, sources)
		if err != nil {
			return domain.VenusTimelineAnswer{}, err
		}
	}
	return s.stepVenusTimeline(ctx, owner, id, base, func(row db.VenusTimelineRow, timeline domain.VenusTimeline) (db.VenusTimelineRow, domain.VenusTimelineAnswer, error) {
		edited, err := timeline.Edit(edit, sources)
		if err != nil {
			return row, domain.VenusTimelineAnswer{}, err
		}
		if len(order) > 0 {
			if edited.Timeline.Refinement == nil {
				edited.Timeline.Refinement = map[int][]string{}
			}
			edited.Timeline.Refinement[edit.Slot] = order
		}
		encoded, err := json.Marshal(edited.Timeline)
		if err != nil {
			return row, domain.VenusTimelineAnswer{}, err
		}
		undo, err := pushHistory(row.Undo, timeline)
		if err != nil {
			return row, domain.VenusTimelineAnswer{}, err
		}
		// Only the redo branch becomes unreachable after a fresh edit.
		next := db.VenusTimelineRow{Revision: edited.Timeline.Revision, Timeline: string(encoded), Undo: undo}
		answer := edited.Timeline.Answer(true, false)
		answer.ChangedSlots, answer.UnfilledSlots = edited.Changed, edited.Unfilled
		answer.DroppedAnchors = edited.DroppedAnchors
		return next, answer, nil
	})
}

// UndoVenusTimeline takes the last edit back, on revision base: the timeline
// is as it was before it, candidates, blacklists and anchors with it.
func (s *Store) UndoVenusTimeline(ctx context.Context, owner, id string, base int) (domain.VenusTimelineAnswer, error) {
	return s.stepVenusTimeline(ctx, owner, id, base, func(row db.VenusTimelineRow, timeline domain.VenusTimeline) (db.VenusTimelineRow, domain.VenusTimelineAnswer, error) {
		if row.Undo == "" {
			return row, domain.VenusTimelineAnswer{}, domain.ErrNothingToUndo
		}
		return turn(row, timeline, true)
	})
}

// RedoVenusTimeline makes the edit the last undo took back again, on
// revision base.
func (s *Store) RedoVenusTimeline(ctx context.Context, owner, id string, base int) (domain.VenusTimelineAnswer, error) {
	return s.stepVenusTimeline(ctx, owner, id, base, func(row db.VenusTimelineRow, timeline domain.VenusTimeline) (db.VenusTimelineRow, domain.VenusTimelineAnswer, error) {
		if row.Redo == "" {
			return row, domain.VenusTimelineAnswer{}, domain.ErrNothingToRedo
		}
		return turn(row, timeline, false)
	})
}

// Each stack keeps the most recent revision at the top level, so both
// old single-step rows and a downgrade can read it. Never nest histories.
type venusHistory struct {
	domain.VenusTimeline
	Older []json.RawMessage `json:"older,omitempty"`
}

const venusHistoryLimit = 32

func pushHistory(stack string, now domain.VenusTimeline) (string, error) {
	next := venusHistory{VenusTimeline: now}
	if stack != "" {
		var prior venusHistory
		if err := json.Unmarshal([]byte(stack), &prior); err != nil {
			return "", err
		}
		top, err := json.Marshal(prior.VenusTimeline)
		if err != nil {
			return "", err
		}
		next.Older = append(prior.Older[max(0, len(prior.Older)-venusHistoryLimit+2):], top)
	}
	encoded, err := json.Marshal(next)
	return string(encoded), err
}

func popHistory(stack string) (domain.VenusTimeline, string, error) {
	var top venusHistory
	if err := json.Unmarshal([]byte(stack), &top); err != nil {
		return domain.VenusTimeline{}, "", err
	}
	if len(top.Older) == 0 {
		return top.VenusTimeline, "", nil
	}
	last := len(top.Older) - 1
	next := venusHistory{Older: top.Older[:last]}
	if err := json.Unmarshal(top.Older[last], &next.VenusTimeline); err != nil {
		return domain.VenusTimeline{}, "", err
	}
	encoded, err := json.Marshal(next)
	return top.VenusTimeline, string(encoded), err
}

func turn(row db.VenusTimelineRow, now domain.VenusTimeline, undo bool) (db.VenusTimelineRow, domain.VenusTimelineAnswer, error) {
	from, to := row.Undo, row.Redo
	if !undo {
		from, to = to, from
	}
	back, remaining, err := popHistory(from)
	if err != nil {
		return row, domain.VenusTimelineAnswer{}, err
	}
	moved, err := pushHistory(to, now)
	if err != nil {
		return row, domain.VenusTimelineAnswer{}, err
	}
	back.Revision = row.Revision + 1
	encoded, err := json.Marshal(back)
	if err != nil {
		return row, domain.VenusTimelineAnswer{}, err
	}
	next := db.VenusTimelineRow{Revision: back.Revision, Timeline: string(encoded)}
	next.Undo, next.Redo = remaining, moved
	if !undo {
		next.Undo, next.Redo = moved, remaining
	}
	answer := back.Answer(next.Undo != "", next.Redo != "")
	answer.ChangedSlots = domain.VenusChanged(now, back)
	return next, answer, nil
}

// stepVenusTimeline makes one step of owner's project id's timeline on
// revision base: step works out the row to keep and the answer from the row
// and the timeline as kept.
func (s *Store) stepVenusTimeline(ctx context.Context, owner, id string, base int,
	step func(db.VenusTimelineRow, domain.VenusTimeline) (db.VenusTimelineRow, domain.VenusTimelineAnswer, error),
) (domain.VenusTimelineAnswer, error) {
	if base < 1 {
		return domain.VenusTimelineAnswer{}, fmt.Errorf("%w: baseRevision %d", domain.ErrInvalid, base)
	}
	var answer domain.VenusTimelineAnswer
	_, err := s.changeVenus(ctx, owner, id, false, func(tx *db.Tx, project *venusProject) error {
		// Exporting reads only (M9-2).
		if err := project.in(domain.VenusReady, domain.VenusExported); err != nil {
			return err
		}
		row, err := tx.VenusTimelineRow(ctx, id)
		if err != nil {
			return err
		}
		if row.Revision != base {
			return domain.ErrTimelineConflict
		}
		timeline, err := decodeVenusTimeline(id, row.Timeline)
		if err != nil {
			return err
		}
		timeline.Revision = row.Revision
		next, stepped, err := step(row, timeline)
		if err != nil {
			return err
		}
		ok, err := tx.AdvanceVenusTimeline(ctx, id, base, next, s.now())
		if err != nil {
			return err
		}
		if !ok {
			return domain.ErrTimelineConflict
		}
		// Changed, the film exported is no longer the timeline's: ready again,
		// with no film to download until the next export (M9-1; the user's
		// decision of 12-05).
		project.row.State = string(domain.VenusReady)
		if err := tx.ForgetVenusFilm(ctx, id); err != nil {
			return err
		}
		project.row.Exported, project.row.FilmSize, project.row.FilmDuration = nil, nil, nil
		answer = stepped
		return nil
	})
	return answer, err
}

// editSources finds what edit names that the timeline does not hold: for a
// place, or a replace with a beat not among the slot's candidates or taken
// at a frame (a search's hit), what generating read of the project's videos
// and their cards; nothing for the others, which need none.
func (s *Store) editSources(ctx context.Context, owner, id string, edit domain.VenusEdit) (domain.VenusSources, error) {
	switch edit.Kind {
	case domain.VenusPlace:
	case domain.VenusReplace:
		if edit.At == nil {
			kept, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
			if err != nil {
				return domain.VenusSources{}, err
			}
			if i := edit.Slot - 1; i >= 0 && i < len(kept.timeline.Candidates) &&
				slices.ContainsFunc(kept.timeline.Candidates[i], func(c domain.VenusShot) bool { return c.Beat == edit.Beat }) {
				return domain.VenusSources{}, nil
			}
		}
	default:
		return domain.VenusSources{}, nil
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusSources{}, err
	}
	generated, err := s.venusGenerated(ctx, project, id)
	if err != nil || generated == nil {
		// Without what generating read, nothing can be found.
		return domain.VenusSources{}, err
	}
	in := generated.in
	if file := addedNamed(project, edit); file != nil {
		if err := s.addCutSource(ctx, project, *file, &in); err != nil {
			return domain.VenusSources{}, err
		}
	}
	return domain.SourcesOf(in), nil
}

// addedPrefix names the cards of a video added on the film page: by its
// file, as no card of what generating read is (v<n>-<card>).
func addedPrefix(file db.VenusFileRow) string { return "c" + file.ID }

// addedNamed is the video added on the film page (M7-4, #880) that edit
// names and generating did not read: the one a place puts in, or the one
// a replace's beat is of; nil for none.
func addedNamed(project *venusProject, edit domain.VenusEdit) *db.VenusFileRow {
	card := domain.CardOf(edit.Beat)
	for i := range project.files {
		file := &project.files[i]
		if !file.AddedOnCut || file.AssetID == "" {
			continue
		}
		if edit.Kind == domain.VenusPlace && file.AssetID == edit.AssetID ||
			edit.Kind == domain.VenusReplace && strings.HasPrefix(card, addedPrefix(*file)+"-") {
			return file
		}
	}
	return nil
}

// addCutSource adds to in what a place reads of a video added on the film
// page, once its analysis is done (the user's decision of 12-05): its
// analysis, read now from the photo library through the project's grant,
// and every card of it, as a starred video's are kept, without asking the
// compute Worker which are junk: the member chose it. One whose analysis is
// not done, or that is gone or changed, adds nothing: the place is refused
// as asset_unusable, the slot as it was.
func (s *Store) addCutSource(ctx context.Context, project *venusProject, file db.VenusFileRow, in *domain.VenusFillInput) error {
	if _, ok := in.Videos[file.AssetID]; ok || file.Analysis != venusAnalysisDone || project.row.GrantID == "" {
		return nil
	}
	looked, err := s.lookupAssets(ctx, project.row.GrantID, []string{file.AssetID})
	if err != nil {
		return domain.GrantError(err)
	}
	if len(looked) != 1 || !grantAvailable(looked[0]) || looked[0].ObjectID != file.ObjectID {
		return nil
	}
	video, err := s.readVideoAnalysis(ctx, project.row.GrantID, file.AssetID, file.ObjectID, looked[0], addedPrefix(file), true)
	if err != nil {
		return addCutReadError(err)
	}
	cards := maps.Clone(in.Cards)
	catalog := slices.Clone(in.Catalog)
	for _, card := range video.Cards {
		cards[card.ID] = card
		catalog = append(catalog, card.ID)
	}
	videos := maps.Clone(in.Videos)
	videos[video.AssetID] = domain.VenusFillVideo{Duration: video.Duration, Width: video.Width, Height: video.Height, TakenAt: video.TakenAt}
	in.Cards, in.Catalog, in.Videos = cards, catalog, videos
	return nil
}

// addCutReadError is what reading an added video's analysis failing with
// err answers a place with (review round 1 of #880): its analysis gone
// stale since the lookup, or the video gone or of other content, adds
// nothing (asset_unusable); the photo library not reached or its member
// inactive is photos_unavailable (503), and the grant gone grant_revoked,
// as the other grant errors are said, so the page does not take the video
// for broken.
func addCutReadError(err error) error {
	if wait, ok := errors.AsType[*stepWait](err); ok {
		if wait.reason == WaitAnalysis {
			return nil
		}
		return fmt.Errorf("%w: %s", domain.ErrPhotosUnavailable, wait.reason)
	}
	if needs, ok := errors.AsType[*stepNeeds](err); ok {
		if photosapi.GrantErrorCode(needs.err) == photosapi.GrantNotFound {
			return domain.ErrGrantRevoked
		}
		return nil
	}
	return domain.GrantError(err)
}

// venusRead is what project id's latest job read of its videos and their
// cards: as the fill's input (aspect, cards, catalog, videos), and each
// video's analysis with its windows. visible is how the photo library has
// them now, once looked up (venusFootage).
type venusRead struct {
	job     string
	in      domain.VenusFillInput
	videos  []videoHead
	visible map[string]photoGrantedAsset
}

// venusGenerated is what project id's latest job read; nil when it has none,
// or what it read is gone.
func (s *Store) venusGenerated(ctx context.Context, project *venusProject, id string) (*venusRead, error) {
	jobID, _, err := s.db.LatestVenusJob(ctx, id)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	results, err := s.db.DoneResults(ctx, jobID, []string{VenusStepAnalysis, "catalog"})
	if err != nil {
		return nil, err
	}
	var analysis struct {
		Videos []videoHead `json:"videos"`
	}
	var catalog catalogResult
	if len(results) != 2 || errors.Join(json.Unmarshal(results[VenusStepAnalysis], &analysis), json.Unmarshal(results["catalog"], &catalog)) != nil {
		return nil, nil
	}
	in := domain.VenusFillInput{Aspect: project.settings.Aspect, Cards: catalog.Cards, Catalog: catalog.Catalog, Videos: map[string]domain.VenusFillVideo{}}
	for _, video := range analysis.Videos {
		in.Videos[video.AssetID] = domain.VenusFillVideo{Duration: video.Duration, Width: video.Width, Height: video.Height, TakenAt: video.TakenAt}
	}
	return &venusRead{job: jobID, in: in, videos: analysis.Videos}, nil
}

// The timeline stores millisecond source windows, not browser estimates.
func sameSourceDuration(current, recorded float64) bool {
	return current > 0 && recorded > 0 && math.Abs(current-recorded) <= 0.001
}

// usableFootage checks only videos of this project against the live grant.
// Membership and object identity must still match even for cached proxies.
func (s *Store) usableFootage(ctx context.Context, project *venusProject, shots []domain.VenusShot) (map[string]float64, error) {
	if len(shots) == 0 || project.row.GrantID == "" {
		return nil, nil
	}
	if s.grants == nil {
		return nil, domain.ErrPhotosUnavailable
	}
	wanted := map[string]bool{}
	for _, shot := range shots {
		wanted[shot.AssetID] = true
	}
	objects := map[string]string{}
	for _, file := range project.files {
		if file.AssetID != "" && wanted[file.AssetID] {
			objects[file.AssetID] = file.ObjectID
		}
	}
	assets, err := s.lookupAssets(ctx, project.row.GrantID, slices.Sorted(maps.Keys(objects)))
	if err != nil {
		if assetGone(err) || photosapi.GrantErrorCode(err) == photosapi.GrantNotFound {
			return nil, nil
		}
		return nil, domain.GrantError(err)
	}
	available := map[string]float64{}
	for _, a := range assets {
		// Older projects predate recorded object IDs.
		if object, ok := objects[a.AssetID]; ok && searchableAsset(a) && (object == "" || a.ObjectID == object) {
			available[a.AssetID] = a.Duration
		}
	}
	return available, nil
}

// checkRefinement resolves the exact shot that would be saved. Keep all
// photo-service calls outside the write transaction. stepVenusTimeline
// checks the same base revision again before committing.
func (s *Store) checkRefinement(ctx context.Context, owner, id string, base int, edit domain.VenusEdit, sources domain.VenusSources) ([]string, error) {
	if base < 1 {
		return nil, domain.ErrInvalid
	}
	kept, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExported)
	if err != nil {
		return nil, err
	}
	if kept.row.Revision != base {
		return nil, domain.ErrTimelineConflict
	}
	next, err := kept.timeline.Edit(edit, sources)
	if err != nil {
		return nil, err
	}
	var order []string
	if edit.Kind == domain.VenusReplace && edit.From != nil && s.grants != nil {
		order = s.replacementOrder(ctx, kept.project, next.Timeline, edit.Slot)
	}
	target := next.Timeline.Shots[edit.Slot-1]
	available, err := s.usableFootage(ctx, kept.project, []domain.VenusShot{target})
	if err != nil {
		return nil, err
	}
	if !sameSourceDuration(available[target.AssetID], target.SourceDuration) {
		return nil, &domain.VenusRefusal{Reason: domain.VenusAssetUnusable}
	}
	return order, nil
}

// Ranking is optional. A failed vector read cannot reject a valid edit.
func (s *Store) replacementOrder(ctx context.Context, project *venusProject, timeline domain.VenusTimeline, slot int) []string {
	ctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	shots := timeline.RefinementShots(slot)
	if len(shots) < 3 {
		return nil
	}
	generated, err := s.venusGenerated(ctx, project, project.row.ID)
	if err != nil || generated == nil {
		return nil
	}
	byAsset := map[string][]domain.VenusBeat{}
	contextShots := slices.Clone(shots)
	for _, i := range []int{slot - 2, slot} {
		if i >= 0 && i < len(timeline.Shots) {
			contextShots = append(contextShots, timeline.Shots[i])
		}
	}
	for _, c := range contextShots {
		byAsset[c.AssetID] = append(byAsset[c.AssetID], domain.VenusBeat{Beat: c.Beat, Video: c.AssetID, Start: c.From, End: c.To})
	}
	means := map[string][]float32{}
	for _, video := range generated.videos {
		beats := byAsset[video.AssetID]
		if len(beats) == 0 {
			continue
		}
		if err := s.venusVideoMeans(ctx, project.row.GrantID, video, beats, means); err != nil {
			return nil
		}
	}
	return timeline.RefinementOrder(shots, means)
}
