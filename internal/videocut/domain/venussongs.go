package domain

import (
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Venus's songs (docs/specs/venus-start-prepare.md, 配乐 and 成片长度): a
// film is cut to its song's verse and chorus, and 试听 plays the song's
// 15-second highlight. Both come from allin1's structure, the same way for
// a song of the catalog and one the member imported.

// VenusHighlightSeconds is how long 试听 plays.
const VenusHighlightSeconds = 15.0

// venusNoSectionsSeconds is how much of a song with beats but no verse and
// chorus a film takes (docs/specs/venus.md, 生成).
const venusNoSectionsSeconds = 60.0

// venusMaxFilmSeconds retains the historical excerpt cap. The FFmpeg
// Worker also bounds each individual slot. Keep one frame short
// of each, so that rounding a slot's edges to frames stays within (#899
// review: a film the Worker refuses could not be exported, ever).
const (
	venusMaxFilmSeconds = float64(150*FilmRate-1) / FilmRate
	venusMaxSlotSeconds = float64(MaxVenusSegmentFrames-1) / FilmRate
)

// VenusSpan is a stretch of a song, in seconds from its start.
type VenusSpan struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// Seconds is how long the span lasts.
func (s VenusSpan) Seconds() float64 { return s.End - s.Start }

// VenusFilmSpan is the part of a song a film is cut to (主歌加副歌): from
// the first verse before the first chorus, or the first downbeat without
// one, to the end of the choruses that follow one another from there, each
// end on its nearest downbeat so that every cut falls on a bar line. A song
// with downbeats but no chorus takes its first 60 seconds, to the nearest
// downbeat. A span longer than the legacy excerpt limit (150 seconds) ends
// on the last downbeat within it. Without downbeats there is no span: the
// song cannot be used.
func VenusFilmSpan(structure videocutcompute.Structure) (VenusSpan, bool) {
	downbeats := sortedPositive(structure.Downbeats)
	if len(downbeats) < 2 {
		return VenusSpan{}, false
	}
	sections := structure.Segments
	chorus := slices.IndexFunc(sections, func(s videocutcompute.Section) bool { return s.Label == "chorus" })
	if chorus >= 0 {
		start := downbeats[0]
		if verse := slices.IndexFunc(sections[:chorus], func(s videocutcompute.Section) bool { return s.Label == "verse" }); verse >= 0 {
			start = Nearest(downbeats, sections[verse].Start)
		}
		last := chorus
		for last+1 < len(sections) && sections[last+1].Label == "chorus" {
			last++
		}
		if end := venusCapped(downbeats, start, Nearest(downbeats, sections[last].End)); end > start {
			return VenusSpan{Start: start, End: end}, true
		}
	}
	start := downbeats[0]
	end := Nearest(downbeats, start+venusNoSectionsSeconds)
	if end <= start {
		end = downbeats[len(downbeats)-1]
	}
	return VenusSpan{Start: start, End: venusCapped(downbeats, start, end)}, true
}

// venusCapped is end, or when the film from start to it would last longer
// than venusMaxFilmSeconds, the last downbeat within that; with none, the
// limit itself.
func venusCapped(downbeats []float64, start, end float64) float64 {
	limit := start + venusMaxFilmSeconds
	if end <= limit {
		return end
	}
	capped := limit
	for _, line := range downbeats {
		if line > start && line <= limit {
			capped = line
		}
	}
	return capped
}

// VenusHighlight is where 试听 starts: the beat nearest the first chorus,
// or the film's start without one, moved back to the last beat that leaves
// 15 seconds before the song ends. A song without beats starts at 0.
func VenusHighlight(structure videocutcompute.Structure, duration float64) float64 {
	beats := sortedPositive(structure.Beats)
	if len(beats) == 0 {
		return 0
	}
	at := beats[0]
	if i := slices.IndexFunc(structure.Segments, func(s videocutcompute.Section) bool { return s.Label == "chorus" }); i >= 0 {
		at = Nearest(beats, structure.Segments[i].Start)
	} else if span, ok := VenusFilmSpan(structure); ok {
		at = Nearest(beats, span.Start)
	}
	return VenusHighlightAt(beats, at, duration)
}

// VenusHighlightAt is at, or the last beat before it that leaves 15 seconds
// before the song ends; the first beat when none does.
func VenusHighlightAt(beats []float64, at, duration float64) float64 {
	for _, beat := range slices.Backward(beats) {
		if beat <= at && beat+VenusHighlightSeconds <= duration {
			return beat
		}
	}
	return beats[0]
}

// OnBeat reports whether at is one of beats, to the hundredth of a second
// allin1 gives them in.
func OnBeat(beats []float64, at float64) bool {
	return slices.ContainsFunc(beats, func(beat float64) bool { return math.Abs(beat-at) < 0.005 })
}

func sortedPositive(times []float64) []float64 {
	out := make([]float64, 0, len(times))
	for _, t := range times {
		if t >= 0 && !math.IsNaN(t) && !math.IsInf(t, 0) {
			out = append(out, t)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}
