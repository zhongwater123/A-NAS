package memories

import (
	"cmp"
	"slices"
)

// MaxSpanCandidates bounds the photos a span's picks are chosen among: the
// best scored after S2. V1 compares every pair, and a year of a baby's
// channel can hold thousands of photos.
const MaxSpanCandidates = 600

// Span picks a story out of photos the caller chose: R7's baby memories,
// whose photos the family center names (a channel's photos of a month of
// life) instead of the daily pass recalling them. The photos are already
// filtered as the daily pass's are (memoryPhotos); Span scores them with K1,
// keeps the best of each S2 stack, and picks with V1 and covers with K5, the
// same rules as every other story. ok is false when fewer than
// MinShownPicks photos remain to pick.
func Span(photos []*Photo, opts Options, load VectorLoader) (picks []string, cover string, ok bool) {
	timedPhotos := timed(photos)
	if len(timedPhotos) < MinShownPicks {
		return nil, "", false
	}
	p := &Prepared{photos: timedPhotos, scores: PhotoScores(timedPhotos, opts.Weights), byKey: map[string]int{},
		opts: opts, load: load, median: SharpnessMedian(timedPhotos)}
	members := KeepBestOfStacks(timedPhotos, p.scores, p.stacks(timedPhotos))
	if len(members) > MaxSpanCandidates {
		slices.SortStableFunc(members, func(a, b int) int { return cmp.Compare(p.scores[b], p.scores[a]) })
		members = members[:MaxSpanCandidates]
	}
	story, ok := p.build("span", "", members, Date{}, "")
	if !ok || len(story.Picks) < MinShownPicks {
		return nil, "", false
	}
	return story.Picks, story.Cover, true
}
