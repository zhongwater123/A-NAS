package app

import (
	"context"
	"fmt"

	"github.com/go-ego/gse"
	"github.com/go-ego/gse/hmm/pos"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The segmenter a Venus film's part names and {标签} are worked out with
// (G6; github.com/go-ego/gse, user's 12-05 decision): its simplified Chinese
// dictionary, loaded each time a film is named and let go after. Loaded it
// holds about 84 MB in anas-api, which runs all the time, and takes about
// a second to load: once a film, which takes minutes to make, the second
// costs less than keeping the memory (measured on shared-dev, 2026-12-05).

// newVenusSegmenter is venusSegmenter, which tests replace.
var newVenusSegmenter = venusSegmenter

// venusNames are a run's film's part names and {标签} (G6): without the
// segmenter, which the job does not fail for, 段落 N and 海. The segmenter
// is a library working on what the model wrote; a panic in it falls back
// the same way rather than end anas-api, which serves every product service
// and would run the same film into the same panic each time it started
// again (#837 review).
func (s *Store) venusNames(ctx context.Context, run *jobRun, in domain.VenusFillInput, design string) (labels []string, tag string) {
	defer func() {
		if r := recover(); r != nil {
			s.logger.WarnContext(ctx, "a Venus film's parts go unnamed: the segmenter panicked", "job", run.id,
				"project", run.venusProjectID, "panic", fmt.Sprint(r))
			labels, tag = nil, domain.VenusTagDefault
		}
	}()
	segment, err := newVenusSegmenter()
	if err != nil {
		s.logger.WarnContext(ctx, "a Venus film's parts go unnamed", "job", run.id, "project", run.venusProjectID, "error", err)
		return nil, domain.VenusTagDefault
	}
	return domain.VenusPartLabels(in.Music, in.Summaries, segment), domain.VenusTag(in.Summaries, design, segment)
}

// venusSegmenter loads a segmenter, for one goroutine to use; an error when
// its dictionary cannot be loaded.
func venusSegmenter() (domain.VenusSegmenter, error) {
	var seg gse.Segmenter
	if err := seg.LoadDictEmbed("zh_s"); err != nil {
		return nil, err
	}
	var tagger pos.Segmenter
	tagger.WithGse(seg)
	return func(text string) []domain.VenusWord {
		cut := tagger.Cut(text, true)
		words := make([]domain.VenusWord, len(cut))
		for i, w := range cut {
			words[i] = domain.VenusWord{Text: w.Text, Pos: w.Pos}
		}
		return words
	}, nil
}
