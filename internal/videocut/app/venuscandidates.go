package app

import (
	"context"
	"maps"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// What a Venus film's candidates ask of the photo library
// (docs/architecture/venus-generate.md, 决策 5): the window vectors beneath
// each beat, which say how alike two pictures are. The library not giving
// them does not fail the job: the candidates then go by their scores and the
// shooting order. Only the job being stopped stops it.

// venusMeans reads each video's window vectors, once, and keeps each beat's
// mean. A video gone from the library, or analysed again since the job
// read it, is left out; the library not answering leaves the rest out.
func (s *Store) venusMeans(ctx context.Context, run *jobRun, in domain.VenusFillInput, into map[string][]float32) error {
	videos := make([]videoHead, len(run.analysis.Videos))
	for i, video := range run.analysis.Videos {
		videos[i] = video.videoHead
	}
	means, err := s.venusBeatMeans(ctx, run.id, run.grantID, in, videos)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		s.logger.WarnContext(ctx, "a Venus film's candidates go without window vectors", "job", run.id, "project", run.venusProjectID, "error", err)
	}
	maps.Copy(into, means)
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
