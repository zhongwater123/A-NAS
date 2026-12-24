package app

import (
	"context"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// What a Venus film's candidates ask of the photo library
// (docs/architecture/venus-generate.md, 决策 5): the windows each picture's
// query finds, and the window vectors beneath each beat. Neither fails the
// job: a source the library cannot give is left out, and the others fill
// the slots (相册的检索不可用时跳过第 2 个来源; the vectors likewise, the
// author's default). Only the job being stopped stops it.

// venusFound asks the photo library for the candidates of a run's film.
func (s *Store) venusFound(ctx context.Context, run *jobRun, in domain.VenusFillInput) (domain.VenusFound, error) {
	found := domain.VenusFound{Searched: map[string][]string{}, Means: map[string][]float32{}}
	if err := s.venusSearched(ctx, run, in, found.Searched); err != nil {
		return found, err
	}
	if err := s.venusMeans(ctx, run, in, found.Means); err != nil {
		return found, err
	}
	return found, nil
}

// venusSearched finds, for each picture's query that can be searched for,
// the beats beneath the windows it finds, best first.
func (s *Store) venusSearched(ctx context.Context, run *jobRun, in domain.VenusFillInput, into map[string][]string) error {
	var texts []string
	for _, pictures := range in.Pictures {
		for _, picture := range pictures {
			if searchable(picture.Query) && !slices.Contains(texts, picture.Query) {
				texts = append(texts, picture.Query)
			}
		}
	}
	if len(texts) == 0 || s.search == nil {
		return nil
	}
	hits, err := s.search.SearchWindows(ctx, run.grantID, texts, searchWindows)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || len(hits) != len(texts) {
		s.logger.WarnContext(ctx, "a Venus film's candidates go without searching", "job", run.id, "project", run.venusProjectID, "error", err)
		return nil
	}
	// Each video's windows by number, as seconds into it.
	spans := map[string]map[int][2]float64{}
	for _, video := range run.analysis.Videos {
		spans[video.AssetID] = map[int][2]float64{}
		for _, window := range video.Windows {
			spans[video.AssetID][window.Index] = [2]float64{float64(window.StartMs) / 1000, float64(window.EndMs) / 1000}
		}
	}
	for t, list := range hits {
		var found []domain.VenusWindowHit
		for _, hit := range list {
			span, ok := spans[hit.AssetID][hit.Window]
			if !ok {
				continue
			}
			found = append(found, domain.VenusWindowHit{Video: hit.AssetID, Start: span[0], End: span[1], Score: hit.Score})
		}
		into[texts[t]] = domain.VenusHitBeats(in, found)
	}
	return nil
}

// venusMeans reads each video's window vectors, once, and keeps each beat's
// mean. A video gone from the library, or analysed again since the job
// read it, is left out; the library not answering leaves the rest out.
func (s *Store) venusMeans(ctx context.Context, run *jobRun, in domain.VenusFillInput, into map[string][]float32) error {
	byVideo := map[string][]domain.VenusBeat{}
	for _, beat := range domain.VenusBeats(in) {
		byVideo[beat.Video] = append(byVideo[beat.Video], beat)
	}
	for _, video := range run.analysis.Videos {
		beats := byVideo[video.AssetID]
		if len(beats) == 0 {
			continue
		}
		err := s.venusVideoMeans(ctx, run.grantID, video.videoHead, beats, into)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil && !assetGone(err) {
			s.logger.WarnContext(ctx, "a Venus film's candidates go without window vectors", "job", run.id, "project", run.venusProjectID, "error", err)
			return nil
		}
	}
	return nil
}

// venusVideoMeans reads one authorized asset once and only uses its vectors
// if they still match the generated film's object, model and dimensions.
func (s *Store) venusVideoMeans(ctx context.Context, grant string, video videoHead, beats []domain.VenusBeat, into map[string][]float32) error {
	analysis, raw, err := s.grants.Analysis(ctx, grant, video.AssetID)
	if err != nil {
		return err
	}
	if !video.sameWindows(analysis) {
		return nil
	}
	for _, beat := range beats {
		_, vectors, err := windowVectors(analysis, raw, func(from, to float64) bool { return from < beat.End && to > beat.Start })
		if err != nil {
			break
		}
		if mean := domain.VenusMean(vectors, analysis.Dimensions); mean != nil {
			into[beat.Beat] = mean
		}
	}
	return nil
}
