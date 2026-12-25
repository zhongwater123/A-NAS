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

// VenusHitBeats are the beats of in beneath hits, best first: a beat scores
// its best window, as the first release's search does (searchBeats).
func VenusHitBeats(in VenusFillInput, hits []VenusWindowHit) []string {
	best := map[string]float64{}
	byVideo := map[string][]VenusBeat{}
	for _, b := range VenusBeats(in) {
		byVideo[b.Video] = append(byVideo[b.Video], b)
	}
	for _, hit := range hits {
		if math.IsNaN(hit.Score) {
			continue
		}
		for _, b := range byVideo[hit.Video] {
			if b.Start < hit.End && b.End > hit.Start {
				if score, seen := best[b.Beat]; !seen || hit.Score > score {
					best[b.Beat] = hit.Score
				}
			}
		}
	}
	beats := make([]string, 0, len(best))
	for beat := range best {
		beats = append(beats, beat)
	}
	slices.SortFunc(beats, func(a, b string) int { return cmp.Or(cmp.Compare(best[b], best[a]), cmp.Compare(a, b)) })
	return beats
}

// VenusFound is what the photo library gave for the candidates: for each
// picture's query, the beats a text search found, best first (the second
// source); and each beat's mean window vector (the third). A source the
// library could not give is empty, and the others fill the slots.
type VenusFound struct {
	Searched map[string][]string
	Means    map[string][]float32
}

// VenusCandidates works out each slot's candidates for a film of shots.
type VenusCandidates struct {
	in     VenusFillInput
	shots  []VenusShot
	found  VenusFound
	clips  []venusClip
	byBeat map[string]venusClip
	owners []*VenusFillPicture
	inFilm map[string]bool
	unit   map[string][]float64
}

// NewVenusCandidates is the candidates of the film in filled as shots.
func NewVenusCandidates(in VenusFillInput, shots []VenusShot, found VenusFound) *VenusCandidates {
	clips, byBeat := venusClips(in)
	c := &VenusCandidates{in: in, shots: shots, found: found, clips: clips, byBeat: byBeat, owners: in.owners(),
		inFilm: map[string]bool{}, unit: map[string][]float64{}}
	for _, s := range shots {
		c.inFilm[s.Beat] = true
	}
	for beat, mean := range found.Means {
		if u := unitOf(mean); u != nil {
			c.unit[beat] = u
		}
	}
	return c
}

// For is the candidates of slot n (from 0), at most VenusCandidatesKept
// (决策 5): the picture's own clips not used (the beats the planning listed,
// the rest of their cards, the outline's cards for it), the clips its query
// found, those that look most like the shot's (the cosine of their mean
// window vectors), then the catalog nearest the picture in shooting order;
// none of them in the film, none twice. The ones whose orientation is not
// the film's go after the others, each keeping its order. Each is the slot's
// shot from that clip, its window taken as filling takes one. Where the
// model picked by pictures, the good ones come first instead (byPicture).
func (c *VenusCandidates) For(n int) []VenusShot {
	if n < 0 || n >= len(c.shots) {
		return []VenusShot{}
	}
	if c.in.seen() {
		return c.byPicture(n)
	}
	shot := c.shots[n]
	pic := c.owners[n]
	own, rest := c.in.tiers(pic, c.clips, c.byBeat)
	var ranked []venusClip
	seen := map[string]bool{}
	add := func(clip venusClip) {
		if !seen[clip.beat] {
			seen[clip.beat] = true
			ranked = append(ranked, clip)
		}
	}
	addBeats := func(beats []string) {
		for _, beat := range beats {
			if clip, ok := c.byBeat[beat]; ok {
				add(clip)
			}
		}
	}
	for _, clip := range own {
		add(clip)
	}
	if pic != nil {
		addBeats(c.found.Searched[pic.Query])
	}
	addBeats(c.alike(shot.Beat))
	for _, clip := range rest {
		add(clip)
	}
	out := make([]VenusShot, 0, VenusCandidatesKept)
	occupied := slices.Clone(c.shots)
	selected := map[string]bool{}
	// Prefer unused beats. When all the beats have been selected, a long
	// catalog beat can still contain genuinely unused footage. Keep at
	// most one window per beat so the edit request identifies it uniquely.
	for _, used := range []bool{false, true} {
		for _, clip := range ranked {
			if len(out) == VenusCandidatesKept {
				break
			}
			if c.inFilm[clip.beat] != used {
				continue
			}
			candidate := c.in.shot(shot.Part-1, n, clip)
			if used || overlapsFootage(candidate, occupied) {
				var ok bool
				candidate, ok = freeWindow(candidate, clip.start, clip.end, occupied)
				if !ok {
					continue
				}
			}
			out = append(out, candidate)
			occupied = append(occupied, candidate)
			selected[clip.beat] = true
		}
	}
	// Long slots can outlast the catalog beats that anchor them. Use
	// unplayed space elsewhere in their source if the ranked beats alone
	// could not fill the list. Keep candidates distinct and selectable.
	for _, clip := range ranked {
		if len(out) >= VenusCandidatesOffered {
			break
		}
		if selected[clip.beat] {
			continue
		}
		candidate := c.in.shot(shot.Part-1, n, clip)
		if moved, ok := freeWindow(candidate, 0, candidate.SourceDuration, occupied); ok {
			out = append(out, moved)
			occupied = append(occupied, moved)
			selected[clip.beat] = true
		}
	}
	// Candidates are alternatives, so they may share footage with each
	// other. If disjoint choices were insufficient, permit a window that
	// starts at least half a shot away from another on the same source.
	for _, clip := range ranked {
		if len(out) >= VenusCandidatesOffered {
			break
		}
		if selected[clip.beat] {
			continue
		}
		candidate := c.in.shot(shot.Part-1, n, clip)
		if moved, ok := packCandidateWindows(candidate, c.shots, out); ok {
			out = append(out, moved)
		}
	}
	sortCandidates(out)
	return out
}

// Try the free starts between earlier choices before moving any of them.
func spacedCandidateWindow(shot VenusShot, film, candidates []VenusShot) (VenusShot, bool) {
	var starts []float64
	for _, candidate := range candidates {
		if candidate.AssetID == shot.AssetID {
			starts = append(starts, candidate.From)
		}
	}
	slices.Sort(starts)
	length := venusRound3(shot.To - shot.From)
	spacing := max(0.001, venusRound3(length/2))
	start, distance := 0.0, math.Inf(1)
	best := shot
	try := func(end float64) {
		if moved, ok := freeWindow(shot, start, end, film); ok {
			if d := math.Abs(moved.From - shot.From); d < distance {
				best, distance = moved, d
			}
		}
	}
	for _, taken := range starts {
		try(venusRound3(taken - spacing + length))
		start = max(start, venusRound3(taken+spacing))
	}
	try(shot.SourceDuration)
	return best, !math.IsInf(distance, 1)
}

// If the free starts are too fragmented, repack only this source. Keep the
// earlier choices if adding fails.
func packCandidateWindows(shot VenusShot, film, candidates []VenusShot) (VenusShot, bool) {
	if moved, ok := spacedCandidateWindow(shot, film, candidates); ok {
		return moved, true
	}
	start := 0.0
	place := func(candidate VenusShot) (VenusShot, bool) {
		length := venusRound3(candidate.To - candidate.From)
		candidate.From, candidate.To = start, venusRound3(start+length)
		moved, ok := freeWindow(candidate, start, candidate.SourceDuration, film)
		start = venusRound3(moved.From + max(0.001, venusRound3(length/2)))
		return moved, ok
	}
	packed := slices.Clone(candidates)
	for i, candidate := range packed {
		if candidate.AssetID != shot.AssetID {
			continue
		}
		moved, ok := place(candidate)
		if !ok {
			return shot, false
		}
		packed[i] = moved
	}
	added, ok := place(shot)
	if ok {
		copy(candidates, packed)
	}
	return added, ok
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
