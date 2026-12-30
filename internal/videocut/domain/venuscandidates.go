package domain

import (
	"cmp"
	"math"
	"slices"
)

// A Venus film's candidates (docs/architecture/venus-generate.md, 决策 5,
// PRD 3.1): generating keeps eight a slot, each with its window worked out
// as filling takes one, so that the cut page's replace and remove read them
// and work nothing out again. Pure, as filling: what the photo library
// found is handed in.

// VenusCandidatesKept is how many candidates generating keeps for a slot;
// the cut page offers six of them (VideoCutCandidates.items).
const VenusCandidatesKept = 8

// VenusCandidatesOffered is the fewest a slot should have for 候选 ≥6 张
// (PRD 3.0): what arrange counts.
const VenusCandidatesOffered = 6

// VenusBeat is a clip filling may take: a beat of a card, its video and
// its span in it.
type VenusBeat struct {
	Beat, Video string
	Start, End  float64
}

// VenusBeats are the clips of in, in shooting order, as filling reads them.
func VenusBeats(in VenusFillInput) []VenusBeat {
	clips, _ := venusClips(in)
	out := make([]VenusBeat, len(clips))
	for i, c := range clips {
		out[i] = VenusBeat{Beat: c.beat, Video: c.video, Start: c.start, End: c.end}
	}
	return out
}

// VenusWindowHit is a window a text search found: its video, its span in
// seconds and its score.
type VenusWindowHit struct {
	Video      string
	Start, End float64
	Score      float64
}

// VenusCandidates works out each slot's candidates for a film of shots.
type VenusCandidates struct {
	in     VenusFillInput
	shots  []VenusShot
	clips  []venusClip
	byBeat map[string]venusClip
	inFilm map[string]bool
	unit   map[string][]float64
}

// NewVenusCandidates is the candidates of the film in filled as shots. means
// are the beats' mean window vectors, as many as the photo library gave.
func NewVenusCandidates(in VenusFillInput, shots []VenusShot, means map[string][]float32) *VenusCandidates {
	clips, byBeat := venusClips(in)
	c := &VenusCandidates{in: in, shots: shots, clips: clips, byBeat: byBeat, inFilm: inFilm(shots), unit: map[string][]float64{}}
	for beat, mean := range means {
		if u := unitOf(mean); u != nil {
			c.unit[beat] = u
		}
	}
	return c
}

// For is the candidates of slot n (from 0), at most VenusCandidatesKept
// (决策 5): the good pictures the film does not play, those
// most like the shot's first, then best first; after them the other
// pictures, those most like it first, then the nearest in shooting order.
// The page shows six, so the others show only where fewer than six good ones
// are left. Within each, those of another orientation go last. A picture
// whose moment cannot be played clear of the film's shots is not offered. Where
// that leaves fewer than the page shows, as when the film plays nearly every
// beat, footage nobody plays comes last (unplayed): the slots share the few
// pictures left, and once these are used each shot can still be replaced or
// removed.
func (c *VenusCandidates) For(n int) []VenusShot {
	if n < 0 || n >= len(c.shots) {
		return []VenusShot{}
	}
	shot := c.shots[n]
	alike := c.alike(shot.Beat)
	good := make(map[string]bool, len(c.in.Good))
	for _, beat := range c.in.Good {
		good[beat] = true
	}
	near := slices.Clone(c.clips)
	at := c.byBeat[shot.Beat].order
	slices.SortStableFunc(near, func(a, b venusClip) int {
		return max(a.order-at, at-a.order) - max(b.order-at, at-b.order)
	})
	others := slices.Clone(alike)
	for _, clip := range near {
		others = append(others, clip.beat)
	}
	seen := map[string]bool{}
	ranked := func(beats []string, wanted bool) []venusClip {
		var out []venusClip
		for _, beat := range beats {
			if clip, ok := c.byBeat[beat]; ok && good[beat] == wanted && !seen[beat] && !c.inFilm[beat] {
				seen[beat] = true
				out = append(out, clip)
			}
		}
		return c.in.fittedLast(out)
	}
	out := make([]VenusShot, 0, VenusCandidatesKept)
	for _, clip := range append(ranked(append(alike, c.in.Good...), true), ranked(others, false)...) {
		if len(out) == VenusCandidatesKept {
			break
		}
		if candidate, ok := seenWindow(c.in.shot(shot.Part-1, n, clip), c.shots); ok {
			out = append(out, candidate)
		}
	}
	return c.unplayed(n, others, out)
}

// unplayed is offered, slot n's candidates, made up to VenusMaxCandidates with
// windows from anywhere in the videos of beats, that neither the film nor
// another candidate plays: one a beat, each the nearest to its beat's moment.
// Each is taken around its own middle, as a window the member chose. The
// slot's own beat gives none, for removing the shot blocks it.
func (c *VenusCandidates) unplayed(n int, beats []string, offered []VenusShot) []VenusShot {
	shot := c.shots[n]
	seen := inFilm(offered)
	seen[shot.Beat] = true
	var clips []venusClip
	for _, beat := range beats {
		if !seen[beat] {
			seen[beat] = true
			clips = append(clips, c.byBeat[beat])
		}
	}
	occupied := slices.Concat(c.shots, offered)
	for _, clip := range c.in.fittedLast(clips) {
		if len(offered) >= VenusMaxCandidates {
			break
		}
		window, ok := freeWindow(c.in.shot(shot.Part-1, n, clip), 0, c.in.Videos[clip.video].Duration, occupied)
		if !ok {
			continue
		}
		window.Around = new(venusRound3((window.From + window.To) / 2))
		offered = append(offered, window)
		occupied = append(occupied, window)
	}
	return offered
}

// alike are the beats with a mean vector, most like beat's first; none when
// beat has none.
func (c *VenusCandidates) alike(beat string) []string {
	of, ok := c.unit[beat]
	if !ok {
		return nil
	}
	type scored struct {
		beat  string
		score float64
		order int
	}
	var all []scored
	for _, clip := range c.clips {
		u, ok := c.unit[clip.beat]
		if !ok || clip.beat == beat || len(u) != len(of) {
			continue
		}
		all = append(all, scored{clip.beat, dot(of, u), clip.order})
	}
	slices.SortFunc(all, func(a, b scored) int { return cmp.Or(cmp.Compare(b.score, a.score), cmp.Compare(a.order, b.order)) })
	out := make([]string, len(all))
	for i, s := range all {
		out[i] = s.beat
	}
	return out
}

// unitOf is v at length 1; nil for a vector of no direction. The cosine of
// two means is then their dot product, as the compute Worker's likeness.
func unitOf(v []float32) []float64 {
	norm := 0.0
	for _, x := range v {
		norm += float64(x) * float64(x)
	}
	norm = math.Sqrt(norm)
	if norm == 0 || math.IsNaN(norm) || math.IsInf(norm, 0) {
		return nil
	}
	out := make([]float64, len(v))
	for i, x := range v {
		out[i] = float64(x) / norm
	}
	return out
}

// VenusMean is the mean of vectors given one after another, each of
// dimensions; nil when there are none.
func VenusMean(vectors []float32, dimensions int) []float32 {
	if dimensions <= 0 || len(vectors) < dimensions || len(vectors)%dimensions != 0 {
		return nil
	}
	sum := make([]float64, dimensions)
	n := len(vectors) / dimensions
	for k := range n {
		for d := range dimensions {
			sum[d] += float64(vectors[k*dimensions+d])
		}
	}
	mean := make([]float32, dimensions)
	for d := range dimensions {
		mean[d] = float32(sum[d] / float64(n))
	}
	return mean
}

// dot is the cosine similarity of two unit vectors of the same dimension.
func dot(a, b []float64) float64 {
	score := 0.0
	for i := range a {
		score += a[i] * b[i]
	}
	return score
}

// RefinementPool supplements the planner's shortlist with one representative
// of each other video in the timeline. Used windows are valid explicit
// choices when a small project has no unseen footage left. The application
// verifies the entire pool with a single grant lookup before showing it.
func (t *VenusTimeline) RefinementPool(slot int) []VenusShot {
	i := slot - 1
	if i < 0 || i >= len(t.Shots) {
		return nil
	}
	seen := map[string]bool{t.Shots[i].AssetID: true}
	var blocked []string
	if i < len(t.Blocked) {
		blocked = t.Blocked[i]
	}
	var pool []VenusShot
	add := func(c VenusShot) {
		if seen[c.AssetID] || c.SourceDuration <= 0 || slices.Contains(blocked, c.Beat) {
			return
		}
		seen[c.AssetID] = true
		shot, _ := clearInto(t.Shots[i], c, t.Shots)
		pool = append(pool, shot)
	}
	if i < len(t.Candidates) {
		for _, c := range t.Candidates[i] {
			add(c)
		}
	}
	// The good pictures of the other slots before the rest of them.
	good := t.goodFirst()
	for rank := range 2 {
		for _, candidates := range t.Candidates {
			for _, c := range candidates {
				if good(c.Beat) == rank {
					add(c)
				}
			}
		}
	}
	for _, c := range t.Shots {
		add(c)
	}
	return pool
}

func (t *VenusTimeline) adjacent(slot int, asset string) bool {
	i := slot - 1
	return i > 0 && i < len(t.Shots) && t.Shots[i-1].AssetID == asset ||
		i >= 0 && i+1 < len(t.Shots) && t.Shots[i+1].AssetID == asset
}

// RefinementShots is the applied shot followed by a bounded pool of
// eligible alternatives. A succession of search replacements may have
// returned more former shots than the generation pool originally held.
func (t *VenusTimeline) RefinementShots(slot int) []VenusShot {
	pool := t.RefinementPool(slot)
	return append([]VenusShot{t.Shots[slot-1]}, pool[:min(len(pool), VenusCandidatesKept)]...)
}

// RefinementOrder combines the planned/applied picture and its neighbours.
// Similarity to both sides favours a bridge over matching one side alone.
// Preserve planning order when context and playback features tie. In a film
// picked by pictures the good ones not in it come before the others.
func (t *VenusTimeline) RefinementOrder(shots []VenusShot, means map[string][]float32) []string {
	base := unitOf(means[shots[0].Beat])
	if base == nil {
		return nil
	}
	var neighbours [][]float64
	slot := shots[0].Slot
	for _, i := range []int{slot - 2, slot} {
		if slot > 0 && i >= 0 && i < len(t.Shots) {
			if u := unitOf(means[t.Shots[i].Beat]); len(u) == len(base) {
				neighbours = append(neighbours, u)
			}
		}
	}
	used := map[string]bool{}
	for _, s := range t.Shots {
		used[s.AssetID] = true
	}
	type rank struct{ similarity, normal, fresh int }
	scores := map[string]rank{}
	var order []string
	for _, c := range shots[1:] {
		u := unitOf(means[c.Beat])
		if len(u) != len(base) {
			continue
		}
		score := 2 * dot(base, u)
		for _, neighbour := range neighbours {
			score += dot(neighbour, u)
		}
		score /= float64(2 + len(neighbours))
		if t.adjacent(slot, c.AssetID) {
			score -= 0.15
		}
		r := rank{similarity: int(math.Round(score * 100))}
		if c.Speed == 1 {
			r.normal = 1
		}
		if !used[c.AssetID] {
			r.fresh = 1
		}
		scores[c.Beat] = r
		order = append(order, c.Beat)
	}
	good := t.goodFirst()
	slices.SortStableFunc(order, func(a, b string) int {
		x, y := scores[a], scores[b]
		return cmp.Or(good(a)-good(b), y.similarity-x.similarity, y.normal-x.normal, y.fresh-x.fresh)
	})
	return order
}
