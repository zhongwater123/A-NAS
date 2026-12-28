package domain

import (
	"slices"
	"time"
)

// Transitions of a Venus film (docs/specs/venus-pick-by-pictures.md, 转场):
// worked out from the timeline whenever it is read or rendered, never kept,
// so that an edited film's follow its shots. The film page's preview and
// the export show the same ones.

// The kinds of transition (VideoCutTransition): the new picture fades in
// over the old one, is wiped in, or comes out of a white flash. The FFmpeg
// Worker's names too (internal/ffmpegworker, Transition).
const (
	VenusDissolve = "dissolve"
	VenusWipe     = "wipe"
	VenusFlash    = "flash"
)

// venusSamePlace is how close in time two shots were taken to be of one
// place going on, which is cut straight.
const venusSamePlace = 20 * time.Minute

// venusLead is how many frames before the cut each kind starts; it ends as
// many after, so the film is as long as without it and the cut stays on the
// beat.
var venusLead = map[string]int{VenusDissolve: 7, VenusWipe: 7, VenusFlash: 6}

// VenusTransition is how a shot comes in: Duration seconds, half of them
// before the shot's start.
type VenusTransition struct {
	Kind     string  `json:"kind"`
	Duration float64 `json:"duration"`
}

// venusTransitions are timeline's transitions, one a shot, nil for a
// straight cut. A shot or the one before too short to hold a whole
// transition is cut straight, as is one that would pass the FFmpeg Worker's
// longest segment with it.
func venusTransitions(timeline VenusTimeline) []*VenusTransition {
	transitions := make([]*VenusTransition, len(timeline.Shots))
	for i := 1; i < len(timeline.Shots); i++ {
		before, shot := timeline.Shots[i-1], timeline.Shots[i]
		kind := venusTransitionKind(timeline.Parts, before, shot)
		lead := venusLead[kind]
		frames := venusFrame(shot.End) - venusFrame(shot.Start)
		shortest := min(frames, venusFrame(before.End)-venusFrame(before.Start))
		if kind == "" || shortest <= 2*lead || frames+lead > MaxVenusSegmentFrames {
			continue
		}
		transitions[i] = &VenusTransition{Kind: kind, Duration: float64(2*lead) / FilmRate}
	}
	return transitions
}

// venusTransitionKind is how shot comes in after before: a new part by a
// flash when it is the song's chorus and a wipe when not; within a part, cut
// straight ("") from the same video or one taken within venusSamePlace, and
// dissolved from any other.
func venusTransitionKind(parts []VenusPart, before, shot VenusShot) string {
	if shot.Part != before.Part {
		if slices.ContainsFunc(parts, func(p VenusPart) bool { return p.Index == shot.Part && p.Section == VenusChorus }) {
			return VenusFlash
		}
		return VenusWipe
	}
	if shot.AssetID == before.AssetID {
		return ""
	}
	if shot.TakenAt != nil && before.TakenAt != nil && shot.TakenAt.Sub(*before.TakenAt).Abs() < venusSamePlace {
		return ""
	}
	return VenusDissolve
}
