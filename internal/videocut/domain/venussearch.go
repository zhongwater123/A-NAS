package domain

import (
	"math"
	"slices"
)

// The cut page's assistant searching a Venus film's footage (M8-2;
// docs/architecture/venus-assistant.md 决策 3, 12c): which beats a text
// search found are relevant, which of them the member may put in, in what
// order, and the part of its video each would play. Pure: what the photo
// library found is handed in.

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
	// DistinctFrom is the selected asset in the refinement panel. It wants
	// one result per other video. The assistant still offers individual beats.
	DistinctFrom string
	Film         []VenusShot
	Slot         int
	Refinement   []string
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
	// Tag is the tag the text named, whose pictures Items are.
	Tag  string
	None string
}

// SearchBeat keeps frame location separate from the fused ranking.
// Undescribed: no one has described its card, so it has no word scores.
type SearchBeat struct {
	Beat, Video    string
	Start, End, At float64
	Visual         *float64
	Dense, BM25    float64
	Undescribed    bool
}

// SearchFootage keeps text-only candidates at the beat midpoint.
func SearchFootage(input VenusSearchInput, hits []VenusWindowHit) []SearchBeat {
	in := input.In
	type found struct {
		beat, video string
		start, end  float64
		score, at   float64
	}
	// Every beat of the catalog, of videos of no known length too: those
	// can say why nothing is offered.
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
			b := &found{beat: BeatID(card.ID, n), video: card.Video, start: start, end: end, score: math.Inf(-1)}
			beats = append(beats, b)
			byVideo[card.Video] = append(byVideo[card.Video], b)
		}
	}
	// A window is one beat's: the one its middle falls in, from its start up
	// to before its end, so that a middle on a boundary is the later beat's
	// (as agent-demo's vectors.py, the user's decision of 12-05). A window
	// across a boundary scores one beat only, and at is inside that beat.

	var valid []VenusWindowHit
	owned := map[*found]bool{}
	for _, hit := range hits {
		if math.IsNaN(hit.Score) || math.IsInf(hit.Score, 0) {
			continue
		}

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
	// were not answered has no visual score.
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
	out := make([]SearchBeat, 0, len(beats))
	for _, b := range beats {
		row := SearchBeat{Beat: b.beat, Video: b.video, Start: b.start, End: b.end, At: (b.start + b.end) / 2}
		if !math.IsInf(b.score, -1) {
			row.Visual = &b.score
			row.At = b.at
		}
		out = append(out, row)
	}
	return out
}

// SegmentProbability is the raw-score LR fitted by videocut_fit_segments.py.
// Missing windows (e.g. outside the top 200) have no observed similarity.
// Impute the training mean, giving the visual term zero standardized weight.
// An undescribed beat's word scores are missing the same way, which leaves it
// to its picture: kept from about 0.704.
func (b SearchBeat) SegmentProbability() float64 {
	z := -1.734867499196044
	if !b.Undescribed {
		z += 1.0485382221532284 * ((b.Dense - 0.4168827599345672) / 0.14092106734164833)
	}
	if b.Visual != nil {
		z += 1.1190412571741715 * ((*b.Visual - 0.6691088648857894) / 0.04445329130466212)
	}
	if !b.Undescribed {
		z += 0.4424837834654933 * ((b.BM25 - 1.7194035810859427) / 2.7654168266581274)
	}
	return 1 / (1 + math.Exp(-z))
}

// KeepSegment only decides inclusion. Never use this score for ordering.
func (b SearchBeat) KeepSegment() bool { return b.SegmentProbability() >= 0.3 }

// KeepByPicture is KeepSegment of a beat by its picture's score alone, its
// words not looked at.
func KeepByPicture(score float64) bool {
	return SearchBeat{Visual: &score, Undescribed: true}.KeepSegment()
}

// VenusSearchHits filters the ranked beats before taking VenusSearchMax.
// The assistant promotes orientation matches. The refinement panel instead
// keeps the highest-ranked usable window from each other video.
func VenusSearchHits(input VenusSearchInput, beats []SearchBeat) VenusSearch {
	in := input.In
	var offered []SearchBeat
	distinct := input.DistinctFrom != ""
	seen := map[string]bool{input.DistinctFrom: true}
	// Only relevant beats explain why nothing was offered (决策 3 第 6 条).
	used, short := false, false
	for _, b := range beats {
		if !b.KeepSegment() {
			continue
		}
		if (!distinct && input.InFilm[b.Beat]) || slices.Contains(input.Blocked, b.Beat) || (distinct && seen[b.Video]) {
			used = true
			continue
		}
		if venusRound3(in.Videos[b.Video].Duration) <= 0 {
			short = true
			continue
		}
		if distinct {
			seen[b.Video] = true
		}
		offered = append(offered, b)
	}
	if distinct && input.Slot > 0 {
		// Every item already cleared the relevance threshold. Promote the
		// storyboard's matches, then other matches that avoid repeating
		// adjacent footage. Retrieval order breaks ties within each group.
		film := VenusTimeline{Shots: input.Film}
		usedAssets := map[string]bool{}
		for _, shot := range input.Film {
			usedAssets[shot.AssetID] = true
		}
		rank := func(b SearchBeat) int {
			if i := slices.Index(input.Refinement, b.Beat); i >= 0 {
				return i
			}
			r := len(input.Refinement)
			if film.adjacent(input.Slot, b.Video) {
				r += 4
			}
			if in.Videos[b.Video].Duration < input.Length {
				r += 2
			}
			if usedAssets[b.Video] {
				r++
			}
			return r
		}
		slices.SortStableFunc(offered, func(a, b SearchBeat) int { return rank(a) - rank(b) })
	}
	if len(offered) == 0 {
		switch {
		case used:
			return VenusSearch{None: VenusFoundUsed}
		case short:
			return VenusSearch{None: VenusFoundTooShort}
		}
		return VenusSearch{None: VenusFoundNothing}
	}
	if !distinct {
		slices.SortStableFunc(offered, func(a, b SearchBeat) int {
			fa, fb := in.fitted(a.Video), in.fitted(b.Video)
			switch {
			case fa != fb && fb:
				return -1
			case fa != fb:
				return 1
			}
			return 0
		})
	}
	offered = offered[:min(len(offered), VenusSearchMax)]
	items := make([]VenusCandidate, len(offered))
	for i, b := range offered {
		items[i] = input.searchCandidate(b)
	}
	return VenusSearch{Items: items}
}

func (input VenusSearchInput) searchCandidate(b SearchBeat) VenusCandidate {
	video := input.In.Videos[b.Video]
	at := venusRound3(min(max(b.At, 0), video.Duration))
	length := input.Length
	if length <= 0 {
		length = b.End - b.Start
	}
	from, to, _ := venusTake(video.Duration, at, length)
	return VenusCandidate{Beat: b.Beat, AssetID: b.Video, From: from, To: to, Duration: venusRound3(to - from),
		Fitted: input.In.fitted(b.Video), TakenAt: video.TakenAt, At: &at}
}
