package memories

import (
	"cmp"
	"math"
	"math/bits"
	"slices"
	"sort"
	"time"
)

// This file is the offline experiment's scoring and picking
// (ai/eval/memories_select.py, S2 from memories_signals.stacks, S4 from
// memories_signals.s4): K1 photo scores, K2 people, K5 cover, V1 picks.
// Each function names its Python counterpart; the daily pass's tests
// compare the two on the same synthetic library (testdata/daily.json).

// K1 and its parts (memories_select).
const (
	Neutral       = 0.5
	FaceFull      = 0.05 // a face covering 5% of the picture counts fully
	PetFull       = 0.15
	MinFacePixels = 64 // on the 1600 px rendering the signals are read from
	AnalysedSide  = 1600
	Lambda        = 0.7
	BurstSeconds  = 15
	BurstCos      = 0.91
	MinPicks      = 6
	MaxPicks      = 20
	Blink         = 0.5 // S4: a face counts as closed when its blink reaches this
	// S2 (memories_signals.STACK_WINDOW, STACK_COSINE).
	StackWindow = 30 * time.Second
	StackCosine = 0.97
)

// Weight is one K1 term; Weights keeps the experiment's order, which is the
// order the weighted sum adds them in.
type Weight struct {
	Name  string
	Value float64
}

// Weights is K1's card (memories_select.WEIGHTS, the user, 2026-11-16).
var Weights = []Weight{
	{"people", 0.30}, {"importance", 0.40}, {"sharpness", 0.10}, {"eyes", 0.10}, {"feedback", 0.10},
	{"aesthetic", 0}, {"exposure", 0}, {"rarity", 0},
}

var identity = map[string]float64{"named": 1, "placed": 0.3, "unplaced": 0.1}

// Face is one face or pet of a photo, its box in pixels of the analysed image.
type Face struct {
	X, Y, W, H float64
	Person     string // empty when not placed
	Named      bool
	Hidden     bool
	Kind       string   // face, cat or dog
	Blink      *float64 // S4, nil when not read
}

// Photo is what the daily pass knows of one photo (memories_types.Photo).
type Photo struct {
	Key     string
	Name    string    // the file name, for S3's screenshot rule
	TakenAt time.Time // local wall clock; zero when the photo has no capture time
	Width   int
	Height  int
	Vector  []float32 // L2-normalised; nil when the photo has none
	Faces   []Face
	Labels  []string // calibrated AI labels (R4)
	// K1's raw inputs; nil is not computed (neutral).
	Sharpness, ClippedHigh, ClippedLow, Aesthetic, Importance, Feedback, Document *float64
	PHash                                                                         *uint64
	Lat, Lon                                                                      *float64
}

// Timed reports whether the photo has a capture time.
func (p *Photo) Timed() bool { return !p.TakenAt.IsZero() }

// Eyes is S4 (memories_signals.s4): the share of countable faces with both
// eyes closed and whether any has; ok is false when no countable face was read.
func (p *Photo) Eyes() (closedShare float64, anyClosed, ok bool) {
	scored, closed := 0, 0
	for _, f := range p.Faces {
		if f.Kind != "face" || f.W < MinFacePixels || f.Blink == nil {
			continue
		}
		scored++
		if *f.Blink >= Blink {
			closed++
		}
	}
	if scored == 0 {
		return 0, false, false
	}
	return float64(closed) / float64(scored), closed > 0, true
}

// minFacePixels is K2/K5's 64 px scaled to the size the photo was analysed at.
func (p *Photo) minFacePixels() float64 {
	long := max(p.Width, p.Height)
	if long == 0 {
		return MinFacePixels
	}
	return MinFacePixels * float64(long) / AnalysedSide
}

// Percentiles is each value's percentile (0-1, ties share the mean rank)
// among the values present (memories_select.percentiles).
func Percentiles(values []*float64) []*float64 {
	type entry struct {
		v float64
		i int
	}
	var present []entry
	for i, v := range values {
		if v != nil {
			present = append(present, entry{*v, i})
		}
	}
	out := make([]*float64, len(values))
	if len(present) == 0 {
		return out
	}
	if len(present) == 1 {
		out[present[0].i] = new(0.5)
		return out
	}
	slices.SortFunc(present, func(a, b entry) int {
		if c := cmp.Compare(a.v, b.v); c != 0 {
			return c
		}
		return cmp.Compare(a.i, b.i)
	})
	n := float64(len(present) - 1)
	for i := 0; i < len(present); {
		j := i
		for j+1 < len(present) && present[j+1].v == present[i].v {
			j++
		}
		rank := float64(i+j) / 2 / n
		for k := i; k <= j; k++ {
			out[present[k].i] = new(rank)
		}
		i = j + 1
	}
	return out
}

// PeopleScore is K2 (memories_select.people_score); with a protagonist only
// that person's faces count.
func PeopleScore(p *Photo, protagonist string) float64 {
	area := float64(max(p.Width*p.Height, 1))
	total := 0.0
	smallest := p.minFacePixels()
	for _, f := range p.Faces {
		if f.Hidden || f.W < smallest {
			continue
		}
		if protagonist != "" && f.Person != protagonist {
			continue
		}
		id := identity["unplaced"]
		if f.Named {
			id = identity["named"]
		} else if f.Person != "" {
			id = identity["placed"]
		}
		full := FaceFull
		if f.Kind == "cat" || f.Kind == "dog" {
			full = PetFull
		}
		size := math.Min(1, f.W*f.H/(full*area))
		cx, cy := f.X+f.W/2, f.Y+f.H/2
		half := math.Hypot(float64(p.Width), float64(p.Height)) / 2
		if half == 0 {
			half = 1
		}
		off := math.Min(1, math.Hypot(cx-float64(p.Width)/2, cy-float64(p.Height)/2)/half)
		total += id * size * (1 - 0.5*off)
	}
	return 1 - math.Exp(-total)
}

// k1Input is memories_select.k1_inputs for one term.
func k1Input(p *Photo, name string) *float64 {
	switch name {
	case "sharpness":
		return p.Sharpness
	case "exposure":
		if p.ClippedHigh == nil || p.ClippedLow == nil {
			return nil
		}
		return new(*p.ClippedHigh + *p.ClippedLow)
	case "eyes":
		if share, _, ok := p.Eyes(); ok {
			return new(share)
		}
		return nil
	case "aesthetic":
		return p.Aesthetic
	case "feedback":
		return p.Feedback
	case "importance":
		return p.Importance
	}
	return nil // rarity: weight 0 on the card, never worked out
}

// PhotoScores is K1 for every photo of one library
// (memories_select.photo_scores, without the shown penalty).
func PhotoScores(photos []*Photo, weights []Weight) []float64 {
	scaled := make(map[string][]float64, len(weights))
	for _, w := range weights {
		raw := make([]*float64, len(photos))
		for i, p := range photos {
			if w.Name == "people" {
				raw[i] = new(PeopleScore(p, ""))
			} else {
				raw[i] = k1Input(p, w.Name)
			}
		}
		pct := Percentiles(raw)
		values := make([]float64, len(photos))
		for i, v := range pct {
			switch {
			case v == nil:
				values[i] = Neutral
			case w.Name == "exposure" || w.Name == "eyes":
				values[i] = 1 - *v
			default:
				values[i] = *v
			}
		}
		scaled[w.Name] = values
	}
	scores := make([]float64, len(photos))
	for i := range photos {
		s := 0.0
		for _, w := range weights {
			s += w.Value * scaled[w.Name][i]
		}
		scores[i] = s
	}
	return scores
}

// Stacks is S2 (memories_signals.stacks): groups of at least two photos taken
// within StackWindow of each other with a cosine of StackCosine or more,
// each oldest first, the groups oldest first. Photos without a capture time
// or a vector take no part.
func Stacks(photos []*Photo) [][]string {
	var members []*Photo
	for _, p := range photos {
		if p.Timed() && p.Vector != nil {
			members = append(members, p)
		}
	}
	slices.SortStableFunc(members, byTime)
	order := make(map[string]int, len(members))
	parent := make(map[string]string, len(members))
	for i, p := range members {
		order[p.Key] = i
		parent[p.Key] = p.Key
	}
	find := func(k string) string {
		for parent[k] != k {
			parent[k] = parent[parent[k]]
			k = parent[k]
		}
		return k
	}
	for i, p := range members {
		for j := i - 1; j >= 0; j-- {
			earlier := members[j]
			if p.TakenAt.Sub(earlier.TakenAt) > StackWindow {
				break
			}
			if dot(p.Vector, earlier.Vector) >= StackCosine {
				a, b := find(p.Key), find(earlier.Key)
				if a != b {
					if order[a] > order[b] {
						parent[a] = b
					} else {
						parent[b] = a
					}
				}
			}
		}
	}
	groups := map[string][]string{}
	for _, p := range members {
		root := find(p.Key)
		groups[root] = append(groups[root], p.Key)
	}
	var found [][]string
	for _, keys := range groups {
		if len(keys) > 1 {
			found = append(found, keys)
		}
	}
	slices.SortFunc(found, func(a, b []string) int { return cmp.Compare(order[a[0]], order[b[0]]) })
	return found
}

func byTime(a, b *Photo) int {
	if c := a.TakenAt.Compare(b.TakenAt); c != 0 {
		return c
	}
	return cmp.Compare(a.Key, b.Key)
}

// KeepBestOfStacks is the indexes that survive S2: every photo not in a
// stack and the best-scoring photo of each (memories_pipeline.keep_best_of_stacks).
func KeepBestOfStacks(photos []*Photo, scores []float64, stacks [][]string) []int {
	index := make(map[string]int, len(photos))
	for i, p := range photos {
		index[p.Key] = i
	}
	dropped := map[int]bool{}
	for _, keys := range stacks {
		var present []int
		for _, k := range keys {
			if i, ok := index[k]; ok {
				present = append(present, i)
			}
		}
		if len(present) < 2 {
			continue
		}
		best := present[0]
		for _, i := range present[1:] {
			if scores[i] > scores[best] {
				best = i
			}
		}
		for _, i := range present {
			if i != best {
				dropped[i] = true
			}
		}
	}
	var keep []int
	for i := range photos {
		if !dropped[i] {
			keep = append(keep, i)
		}
	}
	return keep
}

func dot(a, b []float32) float64 {
	s := 0.0
	for i := range a {
		s += float64(a[i]) * float64(b[i])
	}
	return s
}

// PickCount is V1's number of picks for a story of n candidates.
func PickCount(n int) int {
	return max(MinPicks, min(MaxPicks, int(roundHalfEven(2*math.Sqrt(float64(n))))))
}

// roundHalfEven is Python's round().
func roundHalfEven(x float64) float64 { return math.RoundToEven(x) }

// timeBuckets is memories_select.time_buckets on photos sorted by time.
func timeBuckets(photos []*Photo, buckets int) [][]int {
	if len(photos) == 0 {
		return nil
	}
	start := photos[0].TakenAt
	span := photos[len(photos)-1].TakenAt.Sub(start).Seconds()
	if span == 0 {
		span = 1
	}
	groups := make([][]int, buckets)
	for i, p := range photos {
		b := min(buckets-1, int(p.TakenAt.Sub(start).Seconds()/span*float64(buckets)))
		groups[b] = append(groups[b], i)
	}
	var out [][]int
	for _, g := range groups {
		if len(g) > 0 {
			out = append(out, g)
		}
	}
	return out
}

// PickRules is V1's hard line against near copies (memories_select.near_copies).
type PickRules struct {
	MaxCos    float64 // 0 leaves the hard line off
	PHashBits int     // with MaxCos: hashes this close are near copies too; < 0 off
	Burst     bool    // with MaxCos: BurstSeconds apart and above BurstCos are near copies too
}

// Adopted is the hard line that passed E2 (memories_cost.adopted_rules).
var Adopted = PickRules{MaxCos: 0.95, PHashBits: 16, Burst: true}

func similarity(photos []*Photo) [][]float64 {
	n := len(photos)
	sim := make([][]float64, n)
	for i := range sim {
		sim[i] = make([]float64, n)
	}
	for i := range n {
		for j := i; j < n; j++ {
			if photos[i].Vector == nil || photos[j].Vector == nil {
				continue
			}
			v := dot(photos[i].Vector, photos[j].Vector)
			sim[i][j], sim[j][i] = v, v
		}
	}
	return sim
}

func nearCopies(photos []*Photo, sim [][]float64, rules PickRules) [][]bool {
	n := len(photos)
	near := make([][]bool, n)
	for i := range near {
		near[i] = make([]bool, n)
		for j := range n {
			near[i][j] = sim[i][j] > rules.MaxCos
		}
	}
	if rules.Burst {
		for i, a := range photos {
			for j := i + 1; j < n; j++ {
				b := photos[j]
				if a.Timed() && b.Timed() && sim[i][j] > BurstCos &&
					math.Abs(a.TakenAt.Sub(b.TakenAt).Seconds()) <= BurstSeconds {
					near[i][j], near[j][i] = true, true
				}
			}
		}
	}
	if rules.PHashBits >= 0 {
		for i, a := range photos {
			if a.PHash == nil {
				continue
			}
			for j := i + 1; j < n; j++ {
				if b := photos[j].PHash; b != nil && bits.OnesCount64(*a.PHash^*b) <= rules.PHashBits {
					near[i][j], near[j][i] = true, true
				}
			}
		}
	}
	return near
}

// Pick is V1 (memories_select.pick): indexes of the picks among photos
// sorted by capture time, in capture order.
func Pick(photos []*Photo, scores []float64, rules PickRules) []int {
	count := PickCount(len(photos))
	if len(photos) <= count && rules.MaxCos == 0 {
		out := make([]int, len(photos))
		for i := range out {
			out[i] = i
		}
		return out
	}
	count = min(count, len(photos))
	var seed []int
	for _, g := range timeBuckets(photos, max(1, count/2)) {
		best := g[0]
		for _, i := range g[1:] {
			if scores[i] > scores[best] {
				best = i
			}
		}
		seed = append(seed, best)
	}
	if len(seed) > count {
		seed = seed[:count]
	}
	sim := similarity(photos)
	var near [][]bool
	if rules.MaxCos != 0 {
		near = nearCopies(photos, sim, rules)
		ordered := slices.Clone(seed)
		sort.SliceStable(ordered, func(a, b int) bool { return scores[ordered[a]] > scores[ordered[b]] })
		var kept []int
		for _, i := range ordered {
			if !slices.ContainsFunc(kept, func(j int) bool { return near[i][j] }) {
				kept = append(kept, i)
			}
		}
		seed = kept
	}
	chosen := mmr(scores, sim, count, seed, near)
	slices.Sort(chosen)
	return chosen
}

// mmr is memories_select.mmr.
func mmr(scores []float64, sim [][]float64, count int, seed []int, near [][]bool) []int {
	chosen := slices.Clone(seed)
	if len(chosen) == 0 {
		chosen = []int{argmax(scores)}
	}
	in := make([]bool, len(scores))
	for _, i := range chosen {
		in[i] = true
	}
	for len(chosen) < min(count, len(scores)) {
		best, value := -1, math.Inf(-1)
		for i := range scores {
			if in[i] {
				continue
			}
			if near != nil && slices.ContainsFunc(chosen, func(j int) bool { return near[i][j] }) {
				continue
			}
			closest := math.Inf(-1)
			for _, j := range chosen {
				closest = max(closest, sim[i][j])
			}
			if v := Lambda*scores[i] - (1-Lambda)*closest; best < 0 || v > value {
				best, value = i, v
			}
		}
		if best < 0 {
			break
		}
		chosen = append(chosen, best)
		in[best] = true
	}
	return chosen
}

func argmax(values []float64) int {
	best := 0
	for i, v := range values {
		if v > values[best] {
			best = i
		}
	}
	return best
}

// SharpnessMedian is K5's sharpness line (memories_pipeline.sharpness_median):
// the median sharpness over the photos that have one, nil when none has.
func SharpnessMedian(photos []*Photo) *float64 {
	var values []float64
	for _, p := range photos {
		if p.Sharpness != nil && !math.IsNaN(*p.Sharpness) && !math.IsInf(*p.Sharpness, 0) {
			values = append(values, *p.Sharpness)
		}
	}
	if len(values) == 0 {
		return nil
	}
	slices.Sort(values)
	mid := len(values) / 2
	if len(values)%2 == 1 {
		return new(values[mid])
	}
	return new((values[mid-1] + values[mid]) / 2)
}

// Cover is K5 without a sharpness median, as the daily pass calls it
// (memories_select.cover): the best-scoring pick with nobody's eyes closed,
// an aspect ratio between 1:2 and 2:1 and, with a protagonist, that person's
// face at least 64 px wide; else the best pick.
func Cover(photos []*Photo, scores []float64, picks []int, protagonist string, medianSharpness *float64) int {
	ranked := slices.Clone(picks)
	sort.SliceStable(ranked, func(a, b int) bool { return scores[ranked[a]] > scores[ranked[b]] })
	for _, i := range ranked {
		p := photos[i]
		_, anyClosed, _ := p.Eyes()
		blinked := anyClosed || slices.ContainsFunc(p.Faces, func(f Face) bool {
			return !f.Hidden && f.Blink != nil && *f.Blink >= Blink
		})
		if blinked {
			continue
		}
		if medianSharpness != nil && p.Sharpness != nil && *p.Sharpness < *medianSharpness {
			continue
		}
		if p.Width != 0 && p.Height != 0 {
			if r := float64(p.Width) / float64(p.Height); r < 0.5 || r > 2 {
				continue
			}
		}
		if protagonist != "" && !slices.ContainsFunc(p.Faces, func(f Face) bool {
			return f.Person == protagonist && f.W >= p.minFacePixels()
		}) {
			continue
		}
		return i
	}
	return ranked[0]
}
