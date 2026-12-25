package domain

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Filling a Venus film's slots (docs/architecture/venus-generate.md, 决策 4,
// PRD 3.1): one clip a slot, taken around the middle of its beat within the
// whole video, slowed only when the whole video is shorter than the slot. A
// pure function, so that generating and the cut page's edits fill the same
// way. A film whose pictures the model picked is filled by venusseen.go.

// ErrVenusStarUnavailable prevents completing a film without a required file.
var ErrVenusStarUnavailable = errors.New("starred footage unavailable")

// ErrVenusTooFew: the usable clips last less than half the film, or there
// are none (PRD 3.1, 素材不足).
var ErrVenusTooFew = errors.New("the usable clips last less than half the film")

// venusRun is how many shots in a row may come from one video (breaks_run).
const venusRun = 3

// VenusFillVideo is a video the film may take clips from.
type VenusFillVideo struct {
	Duration      float64
	Width, Height int
	TakenAt       *time.Time
}

// VenusFillPicture is a picture of the outline as the second planning step
// handed it back: the beats the planning listed, best first; the cards the
// outline gave it; its slots, in seconds into the film; and what the outline
// asked of it (its query), which candidates search for (决策 5).
type VenusFillPicture struct {
	Beats []string
	Cards []string
	Slots [][2]float64
	Query string
}

// VenusFillInput is what filling reads: the film's music, its aspect, the
// catalog (cards by id, their ids in shooting order), the videos, each
// part's pictures, and the starred videos.
type VenusFillInput struct {
	Music    VenusMusic
	Aspect   string
	Cards    map[string]videocutcompute.CatalogCard
	Catalog  []string
	Videos   map[string]VenusFillVideo
	Pictures [][]VenusFillPicture
	Starred  []string
	// Summaries are the planning's sentence on each part, in order.
	Summaries []string
	// Picked are the beats the model picked by their pictures, one a slot of
	// each part, in the order they play. With any, the film is filled from
	// them, each shot around the moment the model saw (venusseen.go).
	Picked [][]string
	// Good are the beats whose pictures were kept, best first: what takes a
	// picked beat's place, and what candidates offer first.
	Good []string
}

// VenusShot is a shot of the timeline (VideoCutShot).
type VenusShot struct {
	Slot           int        `json:"slot"`
	Part           int        `json:"part"`
	Start          float64    `json:"start"`
	End            float64    `json:"end"`
	Bars           int        `json:"bars"`
	Beat           string     `json:"beat"`
	AssetID        string     `json:"assetId"`
	SourceDuration float64    `json:"sourceDuration"`
	From           float64    `json:"from"`
	To             float64    `json:"to"`
	Speed          float64    `json:"speed"`
	Anchor         bool       `json:"anchor"`
	Fitted         bool       `json:"fitted"`
	TakenAt        *time.Time `json:"takenAt,omitempty"`
	// Around is the second of the video the shot is taken around: the moment
	// the model saw, or the middle of a window the member chose. Only a
	// timeline centred on what was seen has it (VenusTimeline.Centre), for
	// editing; the film page is not told (VenusTimeline.Answer).
	Around *float64 `json:"around,omitempty"`
}

// VenusFilled is a film's shots, one a slot in order, whether its clips are
// few (fewer than half its slots: 素材较少), and how many starred videos it
// could not take.
type VenusFilled struct {
	Shots          []VenusShot
	FewAssets      bool
	StarredLeftOut int
	// Clips is how many clips filling had: what VenusCheck counts beats by,
	// so that both read them the same way.
	Clips int
}

// venusClip is a beat of a card: its id, video and span in the video, and
// its key frame, the moment the model saw: the first beat's comes after its
// start.
type venusClip struct {
	beat, video string
	start, end  float64
	seen        float64
	order       int
}

func (c venusClip) center() float64 { return (c.start + c.end) / 2 }

// venusClips are the beats of the catalog's cards, in shooting order: a beat
// runs from its key frame to the next one, the first from the card's start,
// the last to its end (algo/cards.py beat_spans).
func venusClips(in VenusFillInput) ([]venusClip, map[string]venusClip) {
	var clips []venusClip
	byBeat := map[string]venusClip{}
	for _, id := range in.Catalog {
		card, ok := in.Cards[id]
		// A video of no known length gives no clip: no window can be taken
		// from it (round 1, M2).
		if !ok || venusRound3(in.Videos[card.Video].Duration) <= 0 {
			continue
		}
		for k := range card.Times {
			start, end := card.Start, card.End
			if k > 0 {
				start = card.Times[k]
			}
			if k+1 < len(card.Times) {
				end = card.Times[k+1]
			}
			if end <= start {
				continue
			}
			clip := venusClip{beat: BeatID(card.ID, k+1), video: card.Video, start: start, end: end, seen: card.Times[k], order: len(clips)}
			clips = append(clips, clip)
			byBeat[clip.beat] = clip
		}
	}
	return clips, byBeat
}

// fitted reports whether video's orientation is not the film's.
func (in VenusFillInput) fitted(video string) bool {
	v := in.Videos[video]
	return (v.Width >= v.Height) != (in.Aspect != VenusPortrait)
}

// venusTake is the window of a video of duration seconds for a slot of
// length seconds around center: moved inside the video where it meets its
// start or end; the whole video, slowed, when it is shorter than the slot
// (PRD 3.1). Generating and editing take every window with it.
func venusTake(duration, center, length float64) (from, to, speed float64) {
	if duration <= length {
		// The speed from the window as kept, not rounded itself: the window
		// at that speed lasts the slot exactly (round 1, M2). A slot's length
		// may fall an ulp short of its hundredths and the window round up to
		// it: never above 1, within half a millisecond of the slot (round 2,
		// N1).
		to = venusRound3(duration)
		return 0, to, min(to/length, 1)
	}
	from = min(max(center-length/2, 0), duration-length)
	return venusRound3(from), venusRound3(from + length), 1
}

func venusRound3(t float64) float64 { return math.Round(t*1000) / 1000 }

// VenusEnough is ErrVenusTooFew where the catalog's clips last less than
// half the film, or there are none (素材不足). It reads the music, the
// catalog, its cards and the videos' lengths alone, none of what the
// planning answers, so a job asks it before planning (#952 a: 素材不足 came
// after a round of VNAS planning, some 45 seconds).
func VenusEnough(in VenusFillInput) error {
	clips, _ := venusClips(in)
	return venusEnough(clips, in.Music)
}

func venusEnough(clips []venusClip, music VenusMusic) error {
	total := 0.0
	for _, clip := range clips {
		total += clip.end - clip.start
	}
	if len(clips) == 0 || total < music.Span.Seconds()/2 {
		return fmt.Errorf("%w: %.1f s of clips for a film of %.1f s", ErrVenusTooFew, total, music.Span.Seconds())
	}
	return nil
}

// VenusFill fills the film's slots (决策 4). Each picture takes, for its
// slots, the first clips of its order not used yet that keep a video to at
// most three shots in a row: the beats the planning listed, the other beats
// of their cards, those of the cards the outline gave the picture, then the
// catalog's nearest in shooting order; a clip whose orientation is not the
// film's goes after the others. A picture's shots go in shooting order, and
// where that puts more than three of one video in a row, the next shot of
// another video moves up in front (#837 review). With
// more slots than clips, a video already used gives another moment of
// itself. A starred video left out takes the place of the last shot not
// starred of the picture nearest it in shooting order (author's default).
//
// With the model's own picks (Picked) none of this holds: fillPicked.
func VenusFill(in VenusFillInput) (VenusFilled, error) {
	if in.seen() {
		return in.fillPicked()
	}
	clips, byBeat := venusClips(in)
	if err := venusEnough(clips, in.Music); err != nil {
		return VenusFilled{}, err
	}
	slots := in.Music.Slots()
	filled := VenusFilled{FewAssets: len(clips)*2 < slots, Clips: len(clips)}
	owners := in.owners()
	used := map[string]bool{}
	var shots []VenusShot
	n := 0
	for p, part := range in.Music.Parts {
		// The part's slots, grouped by picture in order.
		var groups [][]int
		var pics []*VenusFillPicture
		for range part.Slots {
			pic := owners[n]
			if len(pics) == 0 || pics[len(pics)-1] != pic {
				groups, pics = append(groups, nil), append(pics, pic)
			}
			groups[len(groups)-1] = append(groups[len(groups)-1], n)
			n++
		}
		for g, group := range groups {
			order := in.orderOf(pics[g], clips, byBeat)
			var chosen []venusClip
			for range group {
				before := shotVideos(shots)
				for _, c := range chosen {
					before = append(before, c.video)
				}
				clip, ok := in.pick(order, used, before)
				if !ok {
					// More slots than clips: another moment of a video used.
					if len(order) == 0 {
						return VenusFilled{}, fmt.Errorf("%w: no clip for a slot", ErrVenusTooFew)
					}
					clip = order[(len(shots)+len(chosen))%len(order)]
				}
				used[clip.beat] = true
				chosen = append(chosen, clip)
			}
			// A picture's shots in shooting order, as long as no more than
			// venusRun in a row come from one video (#837 review, Codex P2).
			slices.SortStableFunc(chosen, func(a, b venusClip) int { return in.when(a).Compare(in.when(b)) })
			breakRuns(chosen, shotVideos(shots), func(c venusClip) string { return c.video })
			for i, slotNumber := range group {
				shots = append(shots, in.shot(p, slotNumber, chosen[i]))
			}
		}
	}
	filled.Shots = shots
	if !in.placeStars(filled.Shots, clips, used) {
		return VenusFilled{}, ErrVenusStarUnavailable
	}
	in.separateWindows(shots, clips, byBeat, owners)
	return filled, nil
}

// Only after shooting-order sorting and star placement do the final slot
// lengths and source videos exist. Keep the planned moment when free, then
// try another moment of the same beat or another suitable catalog beat.
func (in VenusFillInput) separateWindows(shots []VenusShot, clips []venusClip, byBeat map[string]venusClip, owners []*VenusFillPicture) {
	original := slices.Clone(shots)
	in.placeWindows(shots, clips, byBeat, owners, true)
	if repeats := repeatedShotCount(shots); repeats > 0 {
		// A later reservation can leave a long shot without a feasible
		// window even though the later shot could move to another source.
		in.placeWindows(original, clips, byBeat, owners, false)
		if repeatedShotCount(original) < repeats {
			copy(shots, original)
		}
	}
}

func repeatedShotCount(shots []VenusShot) int {
	count := 0
	for i, shot := range shots {
		if overlapsFootage(shot, shots[:i]) || overlapsFootage(shot, shots[i+1:]) {
			count++
		}
	}
	return count
}

func (in VenusFillInput) placeWindows(shots []VenusShot, clips []venusClip, byBeat map[string]venusClip, owners []*VenusFillPicture, reserveLater bool) {
	count := map[string]int{}
	order := make([]int, 0, len(shots))
	for i, shot := range shots {
		count[shot.Beat]++
		if slices.Contains(in.Starred, shot.AssetID) {
			order = append(order, i)
		}
	}
	for i, shot := range shots {
		if !slices.Contains(in.Starred, shot.AssetID) {
			order = append(order, i)
		}
	}
	// Reserve every original window that is already compatible, including
	// later shots. Repairing an early collision must not consume their space.
	var occupied []VenusShot
	pending := order
	if reserveLater {
		pending = nil
		for _, i := range order {
			if overlapsFootage(shots[i], occupied) {
				pending = append(pending, i)
			} else {
				occupied = append(occupied, shots[i])
			}
		}
	}
	for _, i := range pending {
		shot := shots[i]
		if !overlapsFootage(shot, occupied) {
			occupied = append(occupied, shot)
			continue
		}
		clip := byBeat[shot.Beat]
		if moved, ok := freeWindow(shot, clip.start, clip.end, occupied); ok {
			shots[i] = moved
			occupied = append(occupied, moved)
			continue
		}
		if moved, ok := freeWindow(shot, 0, shot.SourceDuration, occupied); ok {
			shots[i] = moved
			occupied = append(occupied, moved)
			continue
		}
		ranked := in.orderOf(owners[i], clips, byBeat)
		needed := 0
		for _, video := range in.Starred {
			if video == shot.AssetID {
				needed++
			}
		}
		for _, fixed := range occupied {
			if fixed.AssetID == shot.AssetID {
				needed--
			}
		}
		keepStar := needed > 0
		ranked = slices.DeleteFunc(ranked, func(other venusClip) bool {
			return (other.video != shot.AssetID && (keepStar || makesLongRun(shots, i, other.video))) ||
				(len(clips) >= len(shots) && count[other.beat] > 0 && other.beat != shot.Beat)
		})
		var next VenusShot
		found := false
		for _, wholeSource := range []bool{false, true} {
			for _, other := range ranked {
				candidate := in.shot(shot.Part-1, i, other)
				if !overlapsFootage(candidate, occupied) {
					next, found = candidate, true
					break
				}
				start, end := other.start, other.end
				if wholeSource {
					start, end = 0, candidate.SourceDuration
				}
				if next, found = freeWindow(candidate, start, end, occupied); found {
					break
				}
			}
			if found {
				break
			}
		}
		if !found {
			packed, packedOK := packSourceWindows(shot, occupied)
			for _, other := range ranked {
				if packedOK {
					break
				}
				if other.video != shot.AssetID {
					packed, packedOK = packSourceWindows(in.shot(shot.Part-1, i, other), occupied)
				}
			}
			if packedOK {
				for _, moved := range packed {
					shots[moved.Slot-1] = moved
				}
				for j, old := range occupied {
					occupied[j] = shots[old.Slot-1]
				}
				next, found = shots[i], true
			}
		}
		if found {
			count[shot.Beat]--
			count[next.Beat]++
			shots[i] = next
		} else {
			// The existing best-effort playback for footage that cannot
			// fill the remaining slots with the current source assignments.
			shots[i] = apart(shot, occupied)
		}
		occupied = append(occupied, shots[i])
	}
}

// packSourceWindows resolves gaps split into pieces too short for shot by
// moving existing windows on that source. Keep their order and stay as
// close to each in point as the remaining space permits.
func packSourceWindows(shot VenusShot, occupied []VenusShot) ([]VenusShot, bool) {
	group := []VenusShot{shot}
	for _, existing := range occupied {
		if existing.AssetID == shot.AssetID {
			group = append(group, existing)
		}
	}
	slices.SortStableFunc(group, func(a, b VenusShot) int { return cmp.Compare(a.From, b.From) })
	ms := func(t float64) int { return int(math.Round(t * 1000)) }
	lengths := make([]int, len(group))
	spare := ms(shot.SourceDuration)
	for i, take := range group {
		lengths[i] = ms(take.To) - ms(take.From)
		spare -= lengths[i]
	}
	if spare < 0 {
		return nil, false
	}
	cursor := 0
	for i, take := range group {
		start := min(max(ms(take.From), cursor), cursor+spare)
		spare -= start - cursor
		cursor = start + lengths[i]
		group[i].From, group[i].To = float64(start)/1000, float64(cursor)/1000
	}
	return group, true
}

func makesLongRun(shots []VenusShot, i int, video string) bool {
	run := 1
	for j := i - 1; j >= 0 && shots[j].AssetID == video; j-- {
		run++
	}
	for j := i + 1; j < len(shots) && shots[j].AssetID == video; j++ {
		run++
	}
	return run > venusRun
}

// owners are each slot's picture, from 0 over the film, by the slot's
// start; nil for a slot no picture has.
func (in VenusFillInput) owners() []*VenusFillPicture {
	starts := map[int]float64{}
	n := 0
	for _, part := range in.Music.Parts {
		for _, slot := range part.Slots {
			starts[n] = slot.Start
			n++
		}
	}
	owners := make([]*VenusFillPicture, n)
	for p := range in.Pictures {
		for k := range in.Pictures[p] {
			for _, s := range in.Pictures[p][k].Slots {
				for i := range n {
					if math.Abs(starts[i]-s[0]) < 0.005 {
						owners[i] = &in.Pictures[p][k]
						break
					}
				}
			}
		}
	}
	return owners
}

// breakRuns reorders items, which follow the videos before, so that as far as
// one pass from the front can, no more than venusRun in a row come from one
// video: the first later item of another video moves up in front of the item
// that would make a run too long. Items of one video keep their order, so a
// video's shots still play in shooting order (#837 review). The pass is
// greedy and may leave a long run near the end that another order avoids.
func breakRuns[T any](items []T, before []string, video func(T) string) {
	// run is how many in a row, items[i] last, come from items[i]'s video,
	// counting into before when every item up to i does.
	run := func(i int) int {
		v, n, k := video(items[i]), 0, i
		for ; k >= 0 && video(items[k]) == v; k-- {
			n++
		}
		if k < 0 {
			for b := len(before) - 1; b >= 0 && before[b] == v; b-- {
				n++
			}
		}
		return n
	}
	for i := range items {
		if run(i) <= venusRun {
			continue
		}
		for j := i + 1; j < len(items); j++ {
			if video(items[j]) != video(items[i]) {
				x := items[j]
				copy(items[i+1:j+1], items[i:j])
				items[i] = x
				break
			}
		}
	}
}

func shotVideos(shots []VenusShot) []string {
	out := make([]string, len(shots))
	for i, s := range shots {
		out[i] = s.AssetID
	}
	return out
}

// apart moves to the nearest unplayed gap of the whole video when possible.
func apart(shot VenusShot, before []VenusShot) VenusShot {
	moved, _ := freeWindow(shot, 0, shot.SourceDuration, before)
	return moved
}

// when is when a clip was shot, for ordering: its video's time and its
// start in it; a video without a time keeps the catalog's order.
func (in VenusFillInput) when(c venusClip) time.Time {
	base := time.Unix(0, 0)
	if v := in.Videos[c.video]; v.TakenAt != nil {
		base = *v.TakenAt
	}
	return base.Add(time.Duration((c.start + float64(c.order)*1e-6) * float64(time.Second)))
}

// orderOf is the order a picture takes clips in (order_of): the beats the
// planning listed, the other beats of their cards, the beats of the
// outline's cards for it, then the rest of the catalog nearest the picture
// in shooting order; clips whose orientation is not the film's after the
// others.
func (in VenusFillInput) orderOf(pic *VenusFillPicture, clips []venusClip, byBeat map[string]venusClip) []venusClip {
	own, rest := in.tiers(pic, clips, byBeat)
	return in.fittedLast(append(own, rest...))
}

// tiers are a picture's clips in the order filling takes them, before those
// of another orientation go after: its own (the beats the planning listed,
// the other beats of their cards, those of the outline's cards for it), then
// the rest of the catalog nearest the picture in shooting order.
func (in VenusFillInput) tiers(pic *VenusFillPicture, clips []venusClip, byBeat map[string]venusClip) (own, rest []venusClip) {
	seen := map[string]bool{}
	cardOf := func(beat string) string { card, _, _ := SplitBeat(beat); return card }
	addOwn := func(c venusClip) {
		if !seen[c.beat] {
			seen[c.beat] = true
			own = append(own, c)
		}
	}
	anchor := -1
	if pic != nil {
		var cards []string
		for _, beat := range pic.Beats {
			if c, ok := byBeat[beat]; ok {
				addOwn(c)
				cards = append(cards, cardOf(beat))
			}
		}
		cards = append(cards, pic.Cards...)
		for _, card := range cards {
			for _, c := range clips {
				if cardOf(c.beat) == card {
					addOwn(c)
				}
			}
		}
		if len(own) > 0 {
			anchor = own[0].order
		}
	}
	others := slices.Clone(clips)
	if anchor >= 0 {
		slices.SortStableFunc(others, func(a, b venusClip) int {
			return int(math.Abs(float64(a.order-anchor)) - math.Abs(float64(b.order-anchor)))
		})
	}
	for _, c := range others {
		if !seen[c.beat] {
			seen[c.beat] = true
			rest = append(rest, c)
		}
	}
	return own, rest
}

// fittedLast puts the clips whose orientation is not the film's after the
// others, each keeping its order.
func (in VenusFillInput) fittedLast(order []venusClip) []venusClip {
	slices.SortStableFunc(order, func(a, b venusClip) int {
		fa, fb := in.fitted(a.video), in.fitted(b.video)
		switch {
		case fa == fb:
			return 0
		case fb:
			return -1
		}
		return 1
	})
	return order
}

// pick prefers a different source for adjacent slots of the same
// orientation. Other orientations can still break a run of three.
func (in VenusFillInput) pick(order []venusClip, used map[string]bool, before []string) (venusClip, bool) {
	var first *venusClip
	var preferred *venusClip
	for i := range order {
		c := order[i]
		if used[c.beat] {
			continue
		}
		if first == nil {
			first = &order[i]
		}
		run := 0
		for k := len(before) - 1; k >= 0 && before[k] == c.video; k-- {
			run++
		}
		if run < venusRun && preferred == nil {
			preferred = &order[i]
		}
		if run == 0 {
			if preferred != nil && in.fitted(preferred.video) != in.fitted(c.video) {
				return *preferred, true
			}
			return c, true
		}
	}
	if preferred != nil {
		return *preferred, true
	}
	if first != nil {
		return *first, true
	}
	return venusClip{}, false
}

// shot is the shot of slot n, in part p, from clip.
func (in VenusFillInput) shot(p, n int, clip venusClip) VenusShot {
	slot := in.slot(n)
	v := in.Videos[clip.video]
	center := clip.center()
	var around *float64
	if in.seen() {
		center = venusRound3(min(max(clip.seen, 0), v.Duration))
		around = &center
	}
	from, to, speed := venusTake(v.Duration, center, slot.End-slot.Start)
	return VenusShot{Slot: n + 1, Part: p + 1, Start: slot.Start, End: slot.End, Bars: slot.Bars, Beat: clip.beat, AssetID: clip.video,
		SourceDuration: v.Duration, From: from, To: to, Speed: speed, Fitted: in.fitted(clip.video), TakenAt: v.TakenAt, Around: around}
}

func (in VenusFillInput) slot(n int) VenusMusicSlot {
	for _, part := range in.Music.Parts {
		if n < len(part.Slots) {
			return part.Slots[n]
		}
		n -= len(part.Slots)
	}
	return VenusMusicSlot{}
}

// placeStars reserves one shot per starred file, even when two files
// refer to the same library asset. Extra appearances are replaceable.
func (in VenusFillInput) placeStars(shots []VenusShot, clips []venusClip, used map[string]bool) bool {
	required, available := map[string]int{}, map[string]int{}
	for _, video := range in.Starred {
		required[video]++
	}
	for _, shot := range shots {
		available[shot.AssetID]++
	}
	for _, video := range in.Starred {
		if available[video] >= required[video] {
			continue
		}
		best := in.starClip(video, clips, used)
		if best == nil {
			return false
		}
		target := -1
		for i, shot := range slices.Backward(shots) {
			if available[shot.AssetID] <= required[shot.AssetID] {
				continue
			}
			if target < 0 || math.Abs(float64(in.when(*best).Sub(in.shotWhen(shot)))) < math.Abs(float64(in.when(*best).Sub(in.shotWhen(shots[target])))) {
				target = i
			}
		}
		if target < 0 {
			return false
		}
		available[shots[target].AssetID]--
		available[video]++
		used[best.beat] = true
		replaced := in.shot(shots[target].Part-1, shots[target].Slot-1, *best)
		shots[target] = replaced
	}
	return true
}

// starClip is the clip a starred video goes in with, one not used before one
// that is: the best of its good pictures, where the pictures were scored,
// else its longest beat; nil when it has none.
func (in VenusFillInput) starClip(video string, clips []venusClip, used map[string]bool) *venusClip {
	good := func(c venusClip) int {
		if i := slices.Index(in.Good, c.beat); in.seen() && i >= 0 {
			return i
		}
		return len(in.Good)
	}
	var best *venusClip
	for i := range clips {
		c := clips[i]
		if c.video != video {
			continue
		}
		if best == nil || used[best.beat] && !used[c.beat] || used[best.beat] == used[c.beat] &&
			(good(c) < good(*best) || good(c) == good(*best) && c.end-c.start > best.end-best.start) {
			best = &clips[i]
		}
	}
	return best
}

func (in VenusFillInput) shotWhen(s VenusShot) time.Time {
	base := time.Unix(0, 0)
	if v := in.Videos[s.AssetID]; v.TakenAt != nil {
		base = *v.TakenAt
	}
	return base.Add(time.Duration(s.From * float64(time.Second)))
}

// VenusCheck is the structural check before a timeline is written (决策 4,
// the first release's "checking the timeline"): one shot a slot, in order,
// each the slot's start, end and bars, end to end over the span; each
// window inside its whole video and as long as the slot at its speed; a beat
// from the catalog, and no beat twice unless there were fewer beats than
// slots; the moment a shot is taken around within its window, where it has
// one; and nothing export cannot render, a shot over 12 seconds or a film
// over 480 (#899 review).
func VenusCheck(music VenusMusic, shots []VenusShot, catalog map[string]videocutcompute.CatalogCard, beats int, stars ...string) error {
	// Only identical starred files backed by one catalog beat can require
	// a repeated beat even when other assets offer unused alternatives.
	extra := map[string]int{}
	for _, id := range stars {
		extra[id]++
	}
	if len(shots) != music.Slots() {
		return fmt.Errorf("%d shots for %d slots", len(shots), music.Slots())
	}
	at, n := 0.0, 0
	seen := map[string]bool{}
	for p, part := range music.Parts {
		for _, slot := range part.Slots {
			s := shots[n]
			n++
			switch {
			case s.Slot != n || s.Part != p+1:
				return fmt.Errorf("shot %d is slot %d of part %d", n, s.Slot, s.Part)
			case s.Start != slot.Start || s.End != slot.End || s.Bars != slot.Bars || s.Start != at:
				return fmt.Errorf("shot %d is %g–%g (%d bars), its slot %g–%g (%d bars)", n, s.Start, s.End, s.Bars, slot.Start, slot.End, slot.Bars)
			case s.From < 0 || s.To > s.SourceDuration+0.001 || s.To <= s.From || s.Speed <= 0 || s.Speed > 1:
				return fmt.Errorf("shot %d takes %g–%g of %g s at %g", n, s.From, s.To, s.SourceDuration, s.Speed)
			case math.Abs((s.To-s.From)/s.Speed-(s.End-s.Start)) > 0.01:
				return fmt.Errorf("shot %d lasts %g s at %g for a slot of %g s", n, s.To-s.From, s.Speed, s.End-s.Start)
			case s.Around != nil && (*s.Around < s.From-0.001 || *s.Around > s.To+0.001):
				return fmt.Errorf("shot %d takes %g–%g, without %g, the moment seen", n, s.From, s.To, *s.Around)
			case venusFrame(s.End)-venusFrame(s.Start) > MaxVenusSegmentFrames:
				// What export could never render (VenusSegments).
				return fmt.Errorf("shot %d lasts %g s, longer than a film's shot is exported", n, s.End-s.Start)
			}
			card, _, ok := SplitBeat(s.Beat)
			if c, found := catalog[card]; !ok || !found || c.Video != s.AssetID {
				return fmt.Errorf("shot %d's beat %s is not the catalog's", n, s.Beat)
			}
			if seen[s.Beat] && beats >= music.Slots() {
				if extra[s.AssetID] < 2 {
					return fmt.Errorf("beat %s is in the film twice", s.Beat)
				}
				extra[s.AssetID]--
			}
			seen[s.Beat] = true
			at = s.End
		}
	}
	if math.Abs(at-music.Span.Seconds()) > 0.005 {
		return fmt.Errorf("the shots end at %g, the film at %g", at, music.Span.Seconds())
	}
	if venusFrame(at) > MaxVenusFilmFrames {
		return fmt.Errorf("the film lasts %g s, longer than a film is exported", at)
	}
	return nil
}

// venusFrame is seconds as the film's frame, rounded as VenusSegments does.
func venusFrame(seconds float64) int { return int(math.Round(seconds * FilmRate)) }

// VenusTimeline is a film's timeline as kept (VideoCutTimeline and what
// editing keeps with it): revision 1 as generating writes it. Candidates are
// one list a slot, in slot order (决策 5, VenusCandidates).
type VenusTimeline struct {
	Revision   int           `json:"revision"`
	Duration   float64       `json:"duration"`
	Parts      []VenusPart   `json:"parts"`
	Shots      []VenusShot   `json:"shots"`
	Candidates [][]VenusShot `json:"candidates"`
	// Blocked, one list a slot, are the beats deleted from it, never offered
	// to it again (PRD 3.1; editing, #884). Absent until a slot has one.
	Blocked [][]string `json:"blocked,omitempty"`
	// Refinement is the optional order of replacement suggestions by slot.
	// Only beat IDs are persisted, never the source vectors.
	Refinement map[int][]string `json:"refinement,omitempty"`
	// Centre is what the film's windows are taken around: VenusCentreSeen,
	// or none for a film made before, around the middle of its beats, which
	// editing keeps doing.
	Centre string `json:"centre,omitempty"`
	// Good are the beats whose pictures were kept (VenusFillInput.Good):
	// offered before the others. Only with VenusCentreSeen.
	Good []string `json:"good,omitempty"`
}

// VenusTimelineOf is the first revision of a film's timeline, with no
// candidates.
func VenusTimelineOf(music VenusMusic, shots []VenusShot) VenusTimeline {
	return VenusTimelineWith(music, shots, nil)
}

// VenusTimelineWith is the first revision of a film's timeline with each
// slot's candidates, a slot past them having none, and each part's name
// (VenusPartLabels), 段落 N for a part past them.
func VenusTimelineWith(music VenusMusic, shots []VenusShot, candidates [][]VenusShot, labels ...string) VenusTimeline {
	kept := make([][]VenusShot, len(shots))
	for i := range kept {
		kept[i] = []VenusShot{}
		if i < len(candidates) && candidates[i] != nil {
			kept[i] = candidates[i]
		}
	}
	parts := VenusPartsOf(music)
	for i := range parts {
		if i < len(labels) && labels[i] != "" {
			parts[i].Label = labels[i]
		}
	}
	return VenusTimeline{Revision: 1, Duration: music.Span.Seconds(), Parts: parts, Shots: shots, Candidates: kept}
}

// venusSummaryMax is the most runes of a part's summary the contract takes.
const venusSummaryMax = 500

// Summarize gives each part the planning's sentence on it (summaries, in
// order), where it has one; a part without keeps none.
func (t *VenusTimeline) Summarize(summaries []string) {
	for i := range min(len(t.Parts), len(summaries)) {
		runes := []rune(summaries[i])
		t.Parts[i].Summary = string(runes[:min(len(runes), venusSummaryMax)])
	}
}
