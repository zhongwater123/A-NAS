package domain

import (
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Filling a Venus film's slots (docs/architecture/venus-generate.md, 决策 4,
// PRD 3.1): one clip a slot, taken within the whole video and slowed only
// when the whole video is shorter than the slot. What it reads, the shots it
// gives, their structural check and the timeline kept; which picture goes
// where is venusseen.go's. Pure, so that generating and the cut page's edits
// fill the same way.

// ErrVenusStarUnavailable prevents completing a film without a required file.
var ErrVenusStarUnavailable = errors.New("starred footage unavailable")

// ErrVenusTooFew: the usable clips last less than half the film, or there
// are none (PRD 3.1, 素材不足).
var ErrVenusTooFew = errors.New("the usable clips last less than half the film")

// VenusFillVideo is a video the film may take clips from.
type VenusFillVideo struct {
	Duration      float64
	Width, Height int
	TakenAt       *time.Time
}

// VenusFillInput is what filling reads: the film's music, its aspect, the
// catalog (cards by id, their ids in shooting order), the videos, the starred
// ones, and what the model picked.
type VenusFillInput struct {
	Music   VenusMusic
	Aspect  string
	Cards   map[string]videocutcompute.CatalogCard
	Catalog []string
	Videos  map[string]VenusFillVideo
	Starred []string
	// Summaries are the planning's sentence on each part, in order.
	Summaries []string
	// Picked are the beats the model picked by their pictures, one a slot of
	// each part, in the order they play: the film is filled from them, each
	// shot around the moment the model saw (venusseen.go).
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

// VenusFilled is a film's shots, one a slot in order.
type VenusFilled struct {
	Shots []VenusShot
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
// catalog, its cards and the videos' lengths alone, none of what the model
// answers, so a job asks it before any picture is scored (#952 a: 素材不足
// came after a round of VNAS planning, some 45 seconds).
func VenusEnough(in VenusFillInput) error {
	clips, _ := venusClips(in)
	total := 0.0
	for _, clip := range clips {
		total += clip.end - clip.start
	}
	if len(clips) == 0 || total < in.Music.Span.Seconds()/2 {
		return fmt.Errorf("%w: %.1f s of clips for a film of %.1f s", ErrVenusTooFew, total, in.Music.Span.Seconds())
	}
	return nil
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

// shot is the shot of slot n, in part p, from clip, around the moment the
// model saw.
func (in VenusFillInput) shot(p, n int, clip venusClip) VenusShot {
	slot := in.slot(n)
	v := in.Videos[clip.video]
	center := venusRound3(min(max(clip.seen, 0), v.Duration))
	from, to, speed := venusTake(v.Duration, center, slot.End-slot.Start)
	return VenusShot{Slot: n + 1, Part: p + 1, Start: slot.Start, End: slot.End, Bars: slot.Bars, Beat: clip.beat, AssetID: clip.video,
		SourceDuration: v.Duration, From: from, To: to, Speed: speed, Fitted: in.fitted(clip.video), TakenAt: v.TakenAt, Around: &center}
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
		if i := slices.Index(in.Good, c.beat); i >= 0 {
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
