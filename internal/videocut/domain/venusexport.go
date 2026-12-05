package domain

import (
	"errors"
	"fmt"
	"math"
)

// Exporting a Venus film (docs/architecture/venus-cut.md, 决策 6): the
// timeline as it is, one segment a shot, as the first release renders its
// films (app/render.go). A pure function, so that what is rendered is
// tested apart from the FFmpeg Worker.

// The FFmpeg Worker's limits (internal/ffmpegworker/edit.go, maxSegment and
// maxFilm): a segment of at most 12 seconds, a film of at most 150.
const (
	MaxVenusSegmentFrames = 12 * FilmRate
	MaxVenusFilmFrames    = 150 * FilmRate
)

// venusFilmTolerance is how far, in seconds, the shots may end from the
// timeline's length: the first release's durationTolerance.
const venusFilmTolerance = 0.1

// VenusSegment is how one shot of a timeline is rendered: from Start seconds
// into its video, Frames frames at Offset in the film, slowed Slow times (0
// when it plays as fast as it was shot) and Cropped about the centre when
// its orientation is not the film's (M4-2).
type VenusSegment struct {
	AssetID string
	Start   float64
	Frames  int
	Offset  int
	Slow    float64
	Cropped bool
}

// VenusSegments are timeline's shots as segments, one after another from
// the film's first frame, and the film's frames. A shot takes the frames
// from its start's to its end's, each rounded to the nearest frame, so that
// the shots meet without a gap. A timeline the FFmpeg Worker cannot render
// (shots that do not meet, a shot over 12 seconds, a film over 150, a shot
// sped up) is an error: nothing is rendered of it.
func VenusSegments(timeline VenusTimeline) ([]VenusSegment, int, error) {
	if len(timeline.Shots) == 0 {
		return nil, 0, errors.New("the timeline has no shots")
	}
	frame := func(seconds float64) int { return int(math.Round(seconds * FilmRate)) }
	segments := make([]VenusSegment, 0, len(timeline.Shots))
	at := 0
	for i, shot := range timeline.Shots {
		n := i + 1
		if !finiteAll(shot.Start, shot.End, shot.From, shot.Speed) || shot.AssetID == "" {
			return nil, 0, fmt.Errorf("shot %d is not one that can be rendered", n)
		}
		start, end := frame(shot.Start), frame(shot.End)
		switch {
		case start != at:
			return nil, 0, fmt.Errorf("shot %d starts at frame %d, not %d", n, start, at)
		case end <= start:
			return nil, 0, fmt.Errorf("shot %d is empty", n)
		case end-start > MaxVenusSegmentFrames:
			return nil, 0, fmt.Errorf("shot %d lasts %d frames, more than %d", n, end-start, MaxVenusSegmentFrames)
		case shot.From < 0:
			return nil, 0, fmt.Errorf("shot %d starts at %v in its video", n, shot.From)
		case shot.Speed <= 0 || shot.Speed > 1:
			// A film is never sped up (PRD 3.1): a shot only slows down to fill
			// its slot.
			return nil, 0, fmt.Errorf("shot %d plays at %v times", n, shot.Speed)
		}
		segment := VenusSegment{AssetID: shot.AssetID, Start: shot.From, Frames: end - start, Offset: start, Cropped: shot.Fitted}
		if shot.Speed < 1 {
			segment.Slow = 1 / shot.Speed
		}
		segments = append(segments, segment)
		at = end
	}
	if at > MaxVenusFilmFrames {
		return nil, 0, fmt.Errorf("the film lasts %d frames, more than %d", at, MaxVenusFilmFrames)
	}
	if math.Abs(float64(at)/FilmRate-timeline.Duration) > venusFilmTolerance {
		return nil, 0, fmt.Errorf("the shots last %.3f seconds, the timeline %.3f", float64(at)/FilmRate, timeline.Duration)
	}
	return segments, at, nil
}

func finiteAll(values ...float64) bool {
	for _, v := range values {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return false
		}
	}
	return true
}
