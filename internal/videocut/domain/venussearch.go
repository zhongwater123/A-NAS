package domain

import (
	"cmp"
	"math"
	"slices"
)

// The cut page's assistant searching a Venus film's footage (M8-2;
// docs/architecture/venus-assistant.md 决策 3, 12c): which beats a text
// search found are relevant, which of them the member may put in, in what
// order, and the part of its video each would play. Pure: what the photo
// library found is handed in.

// The relevance threshold (决策 3.3). The scores of a search bunch together,
// so no fixed bar is used: the best beat must stand VenusSearchGap above
// the median of the windows the library answered, or the footage has none of
// it; then the beats within VenusSearchWindow of the best are the relevant
// ones. Placeholders, the agent-demo's numbers, until 12d measures them on
// the evaluation footage (docs/research/); the library answers at most 200
// windows (photos.MaxWindowMatches), so with more than about 7 minutes of
// footage the median is of the best windows only, higher than the
// library's, and "nothing found" comes more often (user's decision of
// 12-05).
const (
	VenusSearchGap    = 0.09
	VenusSearchWindow = 0.06
)

// VenusSearchMax is how many beats a search offers at most (M8-2: 上限 6).
const VenusSearchMax = 6

// Why a search found nothing (决策 10: none_found, three cases).
const (
	// VenusFoundNothing: the footage has nothing like the text.
	VenusFoundNothing = "not_in_footage"
	// VenusFoundUsed: what is like it is all in the film, or deleted from
	// the selected shot.
	VenusFoundUsed = "all_used"
	// VenusFoundTooShort: what is like it is all of videos of no known
	// length, from which no part can be taken. PRD 3.1 slows a video short
	// of its slot without a bound, so no other video is too short (user's
	// decision of 12-05).
	VenusFoundTooShort = "too_short"
)

// VenusSearchInput is what a search's hits are read against: what
// generating read of the project (its cards, catalog, videos and aspect),
// the beats the film plays, the selected shot's blacklist, and the length of
// the selected shot; 0 without one.
type VenusSearchInput struct {
	In      VenusFillInput
	InFilm  map[string]bool
	Blocked []string
	Length  float64
	// Windows are all of each video's windows, start and end in seconds,
	// answered or not: what a beat too short for any is told by.
	Windows map[string][][2]float64
}

// venusSpan is a window of a video.
type venusSpan struct {
	video      string
	start, end float64
}

// VenusSearch is a search's answer: the beats offered, best first, each with
// the frame it was found at; or none, and why.
type VenusSearch struct {
	Items []VenusCandidate
	None  string
}

// VenusSearchHits reads hits, the windows a search for one text found, as
// the beats of the catalog to offer (决策 3): a beat scores the best of the
// windows whose middle falls in it, found at that window's middle (at), or
// one too short for any borrows its video's window nearest it; relevant if it passes the threshold;
// offered unless the film plays it, the selected shot deleted it, or its
// video has no known length. The relevant go by score, then in shooting
// order, those of another orientation than the film's after the rest
// (M7-1); at most VenusSearchMax. Each plays a part of its video around at,
// as long as the selected shot, or without one as the beat itself, taken as
// replacing takes it (PRD 3.1).
func VenusSearchHits(input VenusSearchInput, hits []VenusWindowHit) VenusSearch {
	in := input.In
	type found struct {
		beat, video string
		start, end  float64
		order       int
		score, at   float64
	}
	// Every beat of the catalog, of videos of no known length too: those
	// count for the threshold, and say why nothing is offered.
	var beats []*found
	byVideo := map[string][]*found{}
	for _, id := range in.Catalog {
		card, ok := in.Cards[id]
		if !ok {
			continue
		}
		for n := 1; n <= len(card.Times); n++ {
			start, end := venusBeatSpan(card, n)
			if end <= start {
				continue
			}
			b := &found{beat: BeatID(card.ID, n), video: card.Video, start: start, end: end, order: len(beats), score: math.Inf(-1)}
			beats = append(beats, b)
			byVideo[card.Video] = append(byVideo[card.Video], b)
		}
	}
	// A window is one beat's: the one its middle falls in, from its start up
	// to before its end, so that a middle on a boundary is the later beat's
	// (as agent-demo's vectors.py, the user's decision of 12-05). A window
	// across a boundary scores one beat only, and at is inside that beat.
	var scores []float64
	var valid []VenusWindowHit
	owned := map[*found]bool{}
	for _, hit := range hits {
		if math.IsNaN(hit.Score) || math.IsInf(hit.Score, 0) {
			continue
		}
		scores = append(scores, hit.Score)
		valid = append(valid, hit)
		middle := (hit.Start + hit.End) / 2
		for _, b := range byVideo[hit.Video] {
			if b.start <= middle && middle < b.end {
				owned[b] = true
				if hit.Score > b.score {
					b.score, b.at = hit.Score, middle
				}
				break
			}
		}
	}
	// A beat too short for any of its video's windows' middles (all of them,
	// not only those answered) borrows the window of its video nearest its
	// middle, the earlier on a tie: scored as that window was answered, if it
	// was, its frame kept inside the beat. A beat long enough whose windows
	// were not answered is not found.
	answered := map[venusSpan]float64{}
	for _, hit := range valid {
		key := venusSpan{hit.Video, hit.Start, hit.End}
		if score, seen := answered[key]; !seen || hit.Score > score {
			answered[key] = hit.Score
		}
	}
	for _, b := range beats {
		windows := input.Windows[b.video]
		if owned[b] || len(windows) == 0 || slices.ContainsFunc(windows, func(w [2]float64) bool {
			middle := (w[0] + w[1]) / 2
			return b.start <= middle && middle < b.end
		}) {
			continue
		}
		middle := (b.start + b.end) / 2
		nearest := windows[0]
		for _, w := range windows[1:] {
			if math.Abs((w[0]+w[1])/2-middle) < math.Abs((nearest[0]+nearest[1])/2-middle) {
				nearest = w
			}
		}
		if score, ok := answered[venusSpan{b.video, nearest[0], nearest[1]}]; ok {
			b.score, b.at = score, min(max((nearest[0]+nearest[1])/2, b.start), b.end)
		}
	}
	best := math.Inf(-1)
	for _, b := range beats {
		best = max(best, b.score)
	}
	if math.IsInf(best, -1) || best-median(scores) < VenusSearchGap {
		return VenusSearch{None: VenusFoundNothing}
	}
	var offered []*found
	used := false
	for _, b := range beats {
		switch {
		case b.score < best-VenusSearchWindow:
		case input.InFilm[b.beat] || slices.Contains(input.Blocked, b.beat):
			used = true
		case venusRound3(in.Videos[b.video].Duration) <= 0:
		default:
			offered = append(offered, b)
		}
	}
	if len(offered) == 0 {
		if used {
			return VenusSearch{None: VenusFoundUsed}
		}
		return VenusSearch{None: VenusFoundTooShort}
	}
	slices.SortStableFunc(offered, func(a, b *found) int {
		fa, fb := in.fitted(a.video), in.fitted(b.video)
		switch {
		case fa != fb && fb:
			return -1
		case fa != fb:
			return 1
		}
		return cmp.Or(cmp.Compare(b.score, a.score), cmp.Compare(a.order, b.order))
	})
	offered = offered[:min(len(offered), VenusSearchMax)]
	items := make([]VenusCandidate, len(offered))
	for i, b := range offered {
		video := in.Videos[b.video]
		at := venusRound3(min(max(b.at, 0), video.Duration))
		length := input.Length
		if length <= 0 {
			length = b.end - b.start
		}
		from, to, _ := venusTake(video.Duration, at, length)
		items[i] = VenusCandidate{Beat: b.beat, AssetID: b.video, From: from, To: to, Duration: venusRound3(to - from),
			Fitted: in.fitted(b.video), TakenAt: video.TakenAt, At: &at}
	}
	return VenusSearch{Items: items}
}

// median is the middle of values, the mean of the two middle ones for an
// even count; +Inf for none, so that no best stands above it (a search with
// no window found nothing anyway).
func median(values []float64) float64 {
	if len(values) == 0 {
		return math.Inf(1)
	}
	sorted := slices.Sorted(slices.Values(values))
	n := len(sorted)
	if n%2 == 1 {
		return sorted[n/2]
	}
	return (sorted[n/2-1] + sorted[n/2]) / 2
}
