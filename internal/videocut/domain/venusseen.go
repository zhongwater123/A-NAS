package domain

import (
	"cmp"
	"fmt"
	"math"
	"slices"
)

// Films whose shots the model picked by their pictures (docs/specs/
// venus-pick-by-pictures.md, 方案 6): each shot plays the moment the model
// saw, its beat's key frame, in its middle where the video and the film's
// other shots of it leave room, and always within it. Generating, the
// candidates and the film page's edits all take their windows here; films
// made before keep the middle of their beats (VenusTimeline.Centre).

// VenusCentreSeen is a timeline's Centre when its shots are taken around the
// moments the model saw.
const VenusCentreSeen = "seen"

// venusSeenMs is how much of a shot must follow the moment seen, for its
// frame to be played and not cut off: a frame of the film, in milliseconds.
const venusSeenMs = 34

func venusMs(t float64) int { return int(math.Round(t * 1000)) }

// seen reports whether the film is filled from the model's picks.
func (in VenusFillInput) seen() bool { return len(in.Picked) > 0 }

// KeepCentre notes in a timeline just generated from in what editing it has
// to know: that its shots are taken around the moments seen, and which
// pictures are good. Nothing for a film the model did not pick by pictures.
func (t *VenusTimeline) KeepCentre(in VenusFillInput) {
	if in.seen() {
		t.Centre, t.Good = VenusCentreSeen, slices.Clone(in.Good)
	}
}

// goodFirst ranks beats: 0 for a good picture the film does not play, 1 for
// the others; all 0 in a film not picked by pictures, where it orders
// nothing.
func (t *VenusTimeline) goodFirst() func(beat string) int {
	if t.Centre != VenusCentreSeen {
		return func(string) int { return 0 }
	}
	played, good := inFilm(t.Shots), map[string]bool{}
	for _, beat := range t.Good {
		good[beat] = !played[beat]
	}
	return func(beat string) int {
		if good[beat] {
			return 0
		}
		return 1
	}
}

// fillPicked fills the film's slots with the pictures picked, one a slot in
// the order given. A slot whose picture is missing, unknown or already used
// takes that of a starred video left out, then the best good one not used;
// ErrVenusTooFew when none is left, as a picture is played once and those
// not kept are the planning's to add. A starred video still left out takes
// the place of the shot nearest it in shooting order.
func (in VenusFillInput) fillPicked() (VenusFilled, error) {
	clips, byBeat := venusClips(in)
	var good []venusClip
	for _, beat := range in.Good {
		if clip, ok := byBeat[beat]; ok {
			good = append(good, clip)
		}
	}
	good = in.fittedLast(good)
	used := map[string]bool{}
	chosen := make([]venusClip, 0, in.Music.Slots())
	var empty []int
	missing := map[string]int{}
	for _, video := range in.Starred {
		missing[video]++
	}
	for p, part := range in.Music.Parts {
		for k := range part.Slots {
			var clip venusClip
			if p < len(in.Picked) && k < len(in.Picked[p]) {
				clip = byBeat[in.Picked[p][k]]
			}
			if clip.beat == "" || used[clip.beat] {
				clip = venusClip{}
				empty = append(empty, len(chosen))
			}
			used[clip.beat] = true
			missing[clip.video]--
			chosen = append(chosen, clip)
		}
	}
	for _, n := range empty {
		var next *venusClip
		for _, video := range in.Starred {
			if missing[video] > 0 {
				if next = in.starClip(video, clips, used); next != nil {
					break
				}
			}
		}
		for i := 0; next == nil && i < len(good); i++ {
			if !used[good[i].beat] {
				next = &good[i]
			}
		}
		if next == nil {
			return VenusFilled{}, fmt.Errorf("%w: no picture kept for slot %d of %d", ErrVenusTooFew, n+1, len(chosen))
		}
		used[next.beat] = true
		missing[next.video]--
		chosen[n] = *next
	}
	shots := make([]VenusShot, 0, len(chosen))
	for p, part := range in.Music.Parts {
		for range part.Slots {
			shots = append(shots, in.shot(p, len(shots), chosen[len(shots)]))
		}
	}
	if !in.placeStars(shots, clips, used) {
		return VenusFilled{}, ErrVenusStarUnavailable
	}
	in.separateSeen(shots, good)
	return VenusFilled{Shots: shots, FewAssets: len(clips)*2 < len(shots), Clips: len(clips)}, nil
}

// separateSeen leaves no two shots playing the same footage: the shots of a
// video move together, each still playing the moment seen; one there is no
// room for gives its slot to a good picture not used. A starred video's
// shot goes first, and gives its slot only to another picture of the video.
// Without such a picture the shot is taken as clearOf takes it.
func (in VenusFillInput) separateSeen(shots []VenusShot, good []venusClip) {
	// A picture a starred video took the place of can come back.
	used := inFilm(shots)
	needed := map[string]int{}
	for _, video := range in.Starred {
		needed[video]++
	}
	starred := make([]bool, len(shots))
	var order, others []int
	for i, shot := range shots {
		if needed[shot.AssetID] > 0 {
			needed[shot.AssetID]--
			starred[i] = true
			order = append(order, i)
		} else {
			others = append(others, i)
		}
	}
	placed := map[string][]int{}
	place := func(i int, shot VenusShot) bool {
		group := []VenusShot{shot}
		for _, k := range placed[shot.AssetID] {
			group = append(group, shots[k])
		}
		if !seenTogether(group) {
			return false
		}
		shots[i] = group[0]
		for g, k := range placed[shot.AssetID] {
			shots[k] = group[g+1]
		}
		placed[shot.AssetID] = append(placed[shot.AssetID], i)
		return true
	}
	// Every shot with room for it before any other picture is brought in, so
	// that none takes the room of one picked.
	var crowded, left []int
	for _, i := range append(order, others...) {
		if !place(i, shots[i]) {
			crowded = append(crowded, i)
		}
	}
	for _, i := range crowded {
		k := slices.IndexFunc(good, func(clip venusClip) bool {
			return !used[clip.beat] && (!starred[i] || clip.video == shots[i].AssetID) &&
				place(i, in.shot(shots[i].Part-1, i, clip))
		})
		if k < 0 {
			left = append(left, i)
			continue
		}
		used[good[k].beat] = true
	}
	var film []VenusShot
	for i, shot := range shots {
		if !slices.Contains(left, i) {
			film = append(film, shot)
		}
	}
	for _, i := range left {
		shots[i] = clearOf(shots[i], film)
		film = append(film, shots[i])
	}
}

// seenStarts are the milliseconds of its video shot's window may start at
// and still play the moment it is taken around, and the one that has it in
// the middle.
func seenStarts(shot VenusShot) (first, middle, last int) {
	length := venusMs(shot.To) - venusMs(shot.From)
	around, end := venusMs(*shot.Around), max(0, venusMs(shot.SourceDuration)-length)
	last = min(max(around, 0), end)
	first = min(max(around+venusSeenMs-length, 0), last)
	from, _, _ := venusTake(shot.SourceDuration, *shot.Around, shot.End-shot.Start)
	return first, min(max(venusMs(from), first), last), last
}

// seenTogether moves shots, all of one video and each with a moment it is
// taken around, so that none plays another's footage, each as near to having
// its moment in the middle as the others leave it; false, with shots as they
// were, when they do not all fit. Windows apart, each with its own moment,
// follow each other as the moments do.
func seenTogether(shots []VenusShot) bool {
	n := len(shots)
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int { return cmp.Compare(*shots[a].Around, *shots[b].Around) })
	first, last, length := make([]int, n), make([]int, n), make([]int, n)
	// Less the shots before it, each start is at least the last one's. The
	// starts nearest the middles are then the means of the runs of shots that
	// touch (least squares under an order, by pooling adjacent violators).
	type run struct {
		sum   float64
		shots int
	}
	var runs []run
	before := 0
	for k, i := range order {
		var middle int
		first[k], middle, last[k] = seenStarts(shots[i])
		length[k] = venusMs(shots[i].To) - venusMs(shots[i].From)
		runs = append(runs, run{float64(middle - before), 1})
		for len(runs) > 1 {
			a, b := runs[len(runs)-2], runs[len(runs)-1]
			if a.sum/float64(a.shots) <= b.sum/float64(b.shots) {
				break
			}
			runs = append(runs[:len(runs)-2], run{a.sum + b.sum, a.shots + b.shots})
		}
		before += length[k]
	}
	for k := n - 2; k >= 0; k-- {
		last[k] = min(last[k], last[k+1]-length[k])
	}
	starts := make([]int, 0, n)
	before = 0
	free := 0
	for _, run := range runs {
		mean := int(math.Round(run.sum / float64(run.shots)))
		for range run.shots {
			k := len(starts)
			from := max(first[k], free)
			if from > last[k] {
				return false
			}
			from = min(max(mean+before, from), last[k])
			starts = append(starts, from)
			before += length[k]
			free = from + length[k]
		}
	}
	for k, i := range order {
		shots[i].From, shots[i].To = float64(starts[k])/1000, float64(starts[k]+length[k])/1000
	}
	return true
}

// seenWindow is shot at the window nearest its own that is free of film and
// still plays the moment shot is taken around; false, with shot as it was,
// when there is none.
func seenWindow(shot VenusShot, film []VenusShot) (VenusShot, bool) {
	first, _, last := seenStarts(shot)
	length := venusMs(shot.To) - venusMs(shot.From)
	return freeWindow(shot, float64(first)/1000, float64(last+length)/1000, film)
}

// clearInto is content in the slot of at (into), and whether film leaves its
// footage free. One taken around a moment gives way to film as far as it
// can still play that moment.
func clearInto(at, content VenusShot, film []VenusShot) (VenusShot, bool) {
	shot := into(at, content)
	if !overlapsFootage(shot, film) {
		return shot, true
	}
	if shot.Around == nil {
		return shot, false
	}
	return seenWindow(shot, film)
}

// clearOf is shot, which has to be played, as clear of film as can be: the
// nearest free piece of the whole video (apart), for a film of before. One
// taken around a moment keeps the moment, repeating as little footage as it
// can; but a beat film already plays has its moment there, and plays another
// free piece of the video instead.
func clearOf(shot VenusShot, film []VenusShot) VenusShot {
	if shot.Around == nil {
		return apart(shot, film)
	}
	if moved, ok := seenWindow(shot, film); ok {
		return moved
	}
	if inFilm(film)[shot.Beat] {
		if moved, ok := freeWindow(shot, 0, shot.SourceDuration, film); ok {
			moved.Around = nil
			return moved
		}
	}
	first, middle, last := seenStarts(shot)
	length := venusMs(shot.To) - venusMs(shot.From)
	starts := []int{middle, first, last}
	for _, other := range film {
		if other.AssetID == shot.AssetID {
			starts = append(starts, min(max(venusMs(other.To), first), last), min(max(venusMs(other.From)-length, first), last))
		}
	}
	repeated := func(from int) int {
		total := 0
		for _, other := range film {
			if other.AssetID == shot.AssetID {
				total += max(0, min(from+length, venusMs(other.To))-max(from, venusMs(other.From)))
			}
		}
		return total
	}
	from := slices.MinFunc(starts, func(a, b int) int {
		return cmp.Or(cmp.Compare(repeated(a), repeated(b)), cmp.Compare(max(a-middle, middle-a), max(b-middle, middle-b)))
	})
	shot.From, shot.To = float64(from)/1000, float64(from+length)/1000
	return shot
}

// byPicture is the candidates of slot n in a film picked by pictures, at
// most VenusCandidatesKept: the good pictures the film does not play, those
// most like the shot's first, then best first; after them the other
// pictures, those most like it first, then the nearest in shooting order.
// The page shows six, so the others show only where fewer than six good ones
// are left. Within each, those of another orientation go last. A picture
// whose moment cannot be played clear of the film's shots is not offered.
func (c *VenusCandidates) byPicture(n int) []VenusShot {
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
	return out
}
