package memories

import (
	"maps"
	"math"
	"slices"
	"sort"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/places"
)

// This file is the daily pass (ai/eval/memories_pipeline.run_user, one day
// at a time): what does not depend on today is prepared once (Prepare), and
// each day's choice reads and extends the library's history (Day).

// The daily pass's rules (memories_pipeline).
const (
	QualityLine    = 0.4
	DailyLimit     = 3
	StoryCooldown  = 365
	TimingSigma    = 7.0
	TimingFloor    = 0.3
	MinEventPhotos = 6
	MinOnThisDay   = 3
	MinShownPicks  = 3
	SceneGapHours  = 1.5
	SharedDays     = 7
)

// KindCooldown is V2's days between two stories of a kind.
var KindCooldown = map[string]int{"on_this_day": 0, "event": 7, "trip": 60, "person": 21, "theme": 30}

// Options are the daily pass's switches; Product is what passed E2.
type Options struct {
	Weights []Weight
	Pick    PickRules
	// SceneGapHours: on this day keeps the best scene of the day, scenes
	// split by gaps this long; 0 keeps the whole day.
	SceneGapHours float64
	// SharedDays: a story sharing a pick with one shown fewer than this many
	// days ago waits; 0 off.
	SharedDays int
	// PeopleAndThemes recalls R3 and R4 too.
	PeopleAndThemes bool
	// BabyMonths picks the babies' memories (R7) the family center asks
	// for (Span); Span itself does not look.
	BabyMonths bool
	// Learn multiplies each story's score by L2's coefficient
	// (History.Learning); the product leaves it off until the priors are
	// set from real behaviour.
	Learn bool
}

// Product is the daily pass as the product runs it.
// People and pets, themes and the babies' memories stay off until each
// passes its owner review (gate ②, decided 2026-12-11): until then a
// library's owner may try them there (Trial, photos' memorytrial.go).
// Learn stays off until a month
// of real behaviour has set Prior and the weights of learn.go (decided
// 2026-12-14); the behaviour is recorded all along.
var Product = Options{Weights: Weights, Pick: Adopted, SceneGapHours: SceneGapHours, SharedDays: SharedDays,
	PeopleAndThemes: false, BabyMonths: false, Learn: false}

// Trial is Product with the kinds still waiting for their owner review on.
func Trial() Options {
	opts := Product
	opts.PeopleAndThemes, opts.BabyMonths = true, true
	return opts
}

// Story is one candidate or chosen story.
type Story struct {
	Kind, Key   string
	Anchor      Date
	Candidates  int
	Picks       []string // in capture order
	Cover       string
	Content     float64 // mean K1 of the picks
	Score       float64 // content x timing x freshness, on the day it was offered
	protagonist string
}

// Prepared is one library's part of the pass that does not depend on today.
type Prepared struct {
	photos   []*Photo
	scores   []float64
	kept     []*Photo
	byKey    map[string]int
	standing []Story
	opts     Options
	load     VectorLoader
	err      error
	// median is K5's sharpness line, the library's median (SharpnessMedian).
	median *float64
	// located and trips are where the photos were taken and R5's trips,
	// which the titles' facts draw on too.
	located *located
	trips   []Trip
}

// VectorLoader fills in the vectors of photos whose Vector is nil (a photo
// without one stays nil). The pass reads the vectors of one story or one
// burst at a time and drops them after, so they are never all in memory.
type VectorLoader func(photos []*Photo) error

// withVectors runs fn with the photos' vectors loaded, then drops the ones
// it loaded; a loader's error is kept for Err.
func (p *Prepared) withVectors(photos []*Photo, fn func()) {
	if p.load == nil {
		fn()
		return
	}
	var missing []*Photo
	for _, photo := range photos {
		if photo.Vector == nil {
			missing = append(missing, photo)
		}
	}
	if len(missing) > 0 {
		if err := p.load(missing); err != nil && p.err == nil {
			p.err = err
		}
	}
	fn()
	for _, photo := range missing {
		photo.Vector = nil
	}
}

// Err is the first error the vector loader returned; the stories built
// after it lacked those vectors.
func (p *Prepared) Err() error { return p.err }

// stacks is S2 a burst at a time: photos more than StackWindow from their
// neighbours cannot join a stack, so only runs of close photos need vectors.
func (p *Prepared) stacks(photos []*Photo) [][]string {
	if p.load == nil {
		return Stacks(photos)
	}
	ordered := timed(photos)
	var found [][]string
	for start := 0; start < len(ordered); {
		end := start + 1
		for end < len(ordered) && ordered[end].TakenAt.Sub(ordered[end-1].TakenAt) <= StackWindow {
			end++
		}
		if end-start > 1 {
			run := ordered[start:end]
			p.withVectors(run, func() { found = append(found, Stacks(run)...) })
		}
		start = end
	}
	return found
}

// Prepare scores the library's photos (already filtered: S3, S7, trash,
// hidden people), keeps the best of each S2 stack, and builds its events and
// trips (memories_pipeline.prepare). index finds the trips' places; nil
// finds no trip. load reads vectors as they are needed; nil when the photos
// carry them.
func Prepare(photos []*Photo, index *places.Index, opts Options, load VectorLoader) *Prepared {
	scores := PhotoScores(photos, opts.Weights)
	p := &Prepared{photos: photos, scores: scores, byKey: make(map[string]int, len(photos)), opts: opts, load: load,
		median: SharpnessMedian(photos)}
	keep := KeepBestOfStacks(photos, scores, p.stacks(photos))
	for i, photo := range photos {
		p.byKey[photo.Key] = i
	}
	for _, i := range keep {
		p.kept = append(p.kept, photos[i])
	}
	p.located = locate(photos, index)
	p.trips = p.located.trips()
	p.standing = p.libraryStories(p.trips)
	return p
}

// Standing is the library's events and trips.
func (p *Prepared) Standing() []Story { return p.standing }

// build is memories_pipeline.build_story; ok is false when the near-copy
// line leaves fewer than MinShownPicks picks.
func (p *Prepared) build(kind, key string, members []int, anchor Date, protagonist string) (Story, bool) {
	members = slices.Clone(members)
	slices.SortStableFunc(members, func(a, b int) int { return byTime(p.photos[a], p.photos[b]) })
	sub := make([]*Photo, len(members))
	subScores := make([]float64, len(members))
	for i, m := range members {
		sub[i], subScores[i] = p.photos[m], p.scores[m]
	}
	var local []int
	p.withVectors(sub, func() { local = Pick(sub, subScores, p.opts.Pick) })
	if p.opts.Pick.MaxCos != 0 && len(local) < MinShownPicks {
		return Story{}, false
	}
	s := Story{Kind: kind, Key: key, Anchor: anchor, Candidates: len(members), protagonist: protagonist}
	values := make([]float64, len(local))
	for i, l := range local {
		s.Picks = append(s.Picks, sub[l].Key)
		values[i] = subScores[l]
	}
	s.Content = mean(values)
	s.Cover = sub[Cover(sub, subScores, local, protagonist, p.median)].Key
	return s, true
}

// mean is NumPy's mean of float64: pairwise summation, as np.add.reduce.
func mean(values []float64) float64 { return pairwise(values) / float64(len(values)) }

// pairwise is NumPy's pairwise_sum for a contiguous array.
func pairwise(a []float64) float64 {
	n := len(a)
	switch {
	case n < 8:
		s := math.Copysign(0, -1) // NumPy starts from -0.0
		for _, v := range a {
			s += v
		}
		return s
	case n <= 128:
		var r [8]float64
		copy(r[:], a[:8])
		i := 8
		for ; i < n-n%8; i += 8 {
			for k := range 8 {
				r[k] += a[i+k]
			}
		}
		s := ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]))
		for ; i < n; i++ {
			s += a[i]
		}
		return s
	default:
		half := n / 2
		half -= half % 8
		return pairwise(a[:half]) + pairwise(a[half:])
	}
}

func (p *Prepared) indexes(photos []*Photo) []int {
	out := make([]int, len(photos))
	for i, photo := range photos {
		out[i] = p.byKey[photo.Key]
	}
	return out
}

// libraryStories is memories_pipeline.library_stories: trips, then events
// of at least MinEventPhotos not wholly inside a trip.
func (p *Prepared) libraryStories(trips []Trip) []Story {
	kept := map[string]bool{}
	for _, photo := range p.kept {
		kept[photo.Key] = true
	}
	var stories []Story
	for _, trip := range trips {
		var members []int
		for _, k := range trip.Photos {
			if i, ok := p.byKey[k]; ok && kept[k] && p.photos[i].Timed() {
				members = append(members, i)
			}
		}
		if len(members) > 0 {
			if s, ok := p.build("trip", trip.Key, members, StoryDay(trip.Start), ""); ok {
				stories = append(stories, s)
			}
		}
	}
	for _, event := range Events(p.kept) {
		if len(event) < MinEventPhotos {
			continue
		}
		first, last := event[0].TakenAt, event[len(event)-1].TakenAt
		if slices.ContainsFunc(trips, func(t Trip) bool { return !first.Before(t.Start) && !last.After(t.End) }) {
			continue
		}
		if s, ok := p.build("event", EventKey(event), p.indexes(event), StoryDay(first), ""); ok {
			stories = append(stories, s)
		}
	}
	return stories
}

// oneScene is R2 on one day: the scene with the largest sum of K1 scores.
func (p *Prepared) oneScene(members []int) []int {
	members = slices.Clone(members)
	slices.SortStableFunc(members, func(a, b int) int { return byTime(p.photos[a], p.photos[b]) })
	var scenes [][]int
	for j, i := range members {
		if j > 0 && p.photos[i].TakenAt.Sub(p.photos[members[j-1]].TakenAt).Seconds() < p.opts.SceneGapHours*3600 {
			scenes[len(scenes)-1] = append(scenes[len(scenes)-1], i)
		} else {
			scenes = append(scenes, []int{i})
		}
	}
	best, bestSum := 0, math.Inf(-1)
	for k, scene := range scenes {
		s := 0.0
		for _, i := range scene {
			s += p.scores[i]
		}
		if s > bestSum {
			best, bestSum = k, s
		}
	}
	return scenes[best]
}

// timing is K4's timing (memories_pipeline.timing, without the window).
func timing(kind string, anchor, today Date) float64 {
	switch kind {
	case "on_this_day":
		return 1
	case "event", "trip":
		anniversary := time.Date(today.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, time.UTC)
		if anchor.Month() == time.February && anchor.Day() == 29 && anniversary.Month() != time.February {
			anniversary = time.Date(today.Year(), time.February, 28, 0, 0, 0, 0, time.UTC)
		}
		signed := Days(anniversary, today)
		if signed > 182 {
			signed -= 365
		} else if signed < -182 {
			signed += 365
		}
		distance := math.Abs(float64(signed))
		return math.Max(TimingFloor, math.Exp(-0.5*(distance/TimingSigma)*(distance/TimingSigma)))
	}
	return 0.5
}

// Shown is one story the library showed, as its history keeps it.
type Shown struct {
	Day   Date
	Kind  string
	Key   string
	Picks []string
}

// History is what the daily choice remembers: stories shown and the keys
// that went into cooldown with them (R6).
type History struct {
	Shown  []Shown
	Cooled map[string]Date // story key -> day it last went into cooldown without being shown
	// Learning is L2's arms, used with Options.Learn.
	Learning *Learning
}

// candidates is the day's stories before V2 (run_user's recall part).
func (p *Prepared) candidates(today Date) []Story {
	var out []Story
	years, members := onThisDay(p.kept, today)
	for _, year := range years {
		if len(members[year]) < MinOnThisDay {
			continue
		}
		indexes := p.indexes(members[year])
		if p.opts.SceneGapHours > 0 {
			indexes = p.oneScene(indexes)
			if len(indexes) < MinOnThisDay {
				continue
			}
		}
		if s, ok := p.build("on_this_day", OnThisDayKey(today, year), indexes, today, ""); ok {
			out = append(out, s)
		}
	}
	for _, s := range p.standing {
		if Days(s.Anchor, today) >= 365 {
			out = append(out, s)
		}
	}
	if p.opts.PeopleAndThemes {
		for _, r := range append(personStories(p.kept, today), themeStories(p.kept, today)...) {
			if s, ok := p.build(r.kind, r.key, p.indexes(r.photos), today, r.protagonist); ok {
				out = append(out, s)
			}
		}
	}
	return out
}

func sharesPhoto(picks []string, shown []Shown, today Date, days int) bool {
	set := map[string]bool{}
	for _, k := range picks {
		set[k] = true
	}
	for _, s := range shown {
		if Days(s.Day, today) < days && slices.ContainsFunc(s.Picks, func(k string) bool { return set[k] }) {
			return true
		}
	}
	return false
}

// Day chooses today's stories (run_user's loop body) and returns them with
// the keys that go into cooldown with them; the caller adds both to the
// history.
func (p *Prepared) Day(today Date, history History) (chosen []Story, cooled []string) {
	lastStory := map[string]Date{}
	lastKind := map[string]Date{}
	maps.Copy(lastStory, history.Cooled)
	for _, s := range history.Shown {
		if d, ok := lastStory[s.Key]; !ok || s.Day.After(d) {
			lastStory[s.Key] = s.Day
		}
		if d, ok := lastKind[s.Kind]; !ok || s.Day.After(d) {
			lastKind[s.Kind] = s.Day
		}
	}
	var scored []Story
	for _, s := range p.candidates(today) {
		fresh := 1.0
		if last, ok := lastStory[s.Key]; ok && Days(last, today) < StoryCooldown {
			fresh = 0
		}
		if fresh != 0 && slices.ContainsFunc(history.Shown, func(h Shown) bool {
			return Days(h.Day, today) < StoryCooldown && overlap(s.Picks, h.Picks) >= Overlap
		}) {
			fresh = 0
		}
		if p.opts.SharedDays > 0 && fresh != 0 && sharesPhoto(s.Picks, history.Shown, today, p.opts.SharedDays) {
			fresh = 0
		}
		value := s.Content * timing(s.Kind, s.Anchor, today) * fresh
		// The quality line reads the content alone: L2 only orders.
		if s.Content < QualityLine {
			continue
		}
		if p.opts.Learn && history.Learning != nil {
			value *= history.Learning.Coefficient(today, s.Key)
		}
		if value > 0 {
			s.Score = value
			scored = append(scored, s)
		}
	}
	kept, dropped := dedupe(scored)
	byScore := slices.Clone(kept)
	sort.SliceStable(byScore, func(a, b int) bool { return byScore[a].Score > byScore[b].Score })
	kinds := map[string]bool{}
	var today_ []Shown
	for _, s := range byScore {
		if kinds[s.Kind] || len(chosen) >= DailyLimit {
			continue
		}
		if last, ok := lastKind[s.Kind]; ok && Days(last, today) < KindCooldown[s.Kind] {
			continue
		}
		if p.opts.SharedDays > 0 && sharesPhoto(s.Picks, today_, today, p.opts.SharedDays) {
			continue
		}
		chosen = append(chosen, s)
		kinds[s.Kind] = true
		today_ = append(today_, Shown{Day: today, Kind: s.Kind, Key: s.Key, Picks: s.Picks})
	}
	for _, s := range dropped {
		if slices.ContainsFunc(chosen, func(c Story) bool { return overlap(s.Picks, c.Picks) >= Overlap }) {
			cooled = append(cooled, s.Key)
		}
	}
	return chosen, cooled
}

// dedupe is R6 on one day (memories_recall.dedupe): in priority order, a
// story that overlaps a kept one by half or more is dropped.
func dedupe(stories []Story) (kept, dropped []Story) {
	rank := map[string]int{}
	for i, k := range Priority {
		rank[k] = i
	}
	rankOf := func(kind string) int {
		if r, ok := rank[kind]; ok {
			return r
		}
		return len(rank)
	}
	ordered := slices.Clone(stories)
	sort.SliceStable(ordered, func(a, b int) bool {
		x, y := ordered[a], ordered[b]
		if rankOf(x.Kind) != rankOf(y.Kind) {
			return rankOf(x.Kind) < rankOf(y.Kind)
		}
		if x.Score != y.Score {
			return x.Score > y.Score
		}
		return x.Key < y.Key
	})
	for _, s := range ordered {
		if slices.ContainsFunc(kept, func(k Story) bool { return overlap(s.Picks, k.Picks) >= Overlap }) {
			dropped = append(dropped, s)
		} else {
			kept = append(kept, s)
		}
	}
	return kept, dropped
}
