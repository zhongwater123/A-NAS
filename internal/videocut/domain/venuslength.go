package domain

import (
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// The three lengths a Venus film can take (docs/specs/venus-pick-by-pictures.md,
// 方案 1, 2 and 4): which stretch of the song each is cut to, which one the
// page recommends for the videos chosen, and which one the pictures kept can
// fill.

// VenusLength is how much of its song a film takes.
type VenusLength string

const (
	// VenusShort is 一段主歌, 15 to 30 seconds.
	VenusShort VenusLength = "short"
	// VenusMiddle is 一段主歌加一段副歌, about 45 seconds.
	VenusMiddle VenusLength = "middle"
	// VenusFull is 完整主歌加副歌 (VenusFilmSpan), at most 150 seconds.
	VenusFull VenusLength = "full"
)

// venusLengthOrder are the lengths, the shortest first.
var venusLengthOrder = []VenusLength{VenusShort, VenusMiddle, VenusFull}

// Known reports whether l is one of the three lengths.
func (l VenusLength) Known() bool { return slices.Contains(venusLengthOrder, l) }

const (
	// VenusLengthAuto follows the videos chosen; VenusLengthManual is the
	// member's own choice, never changed for them again (as aspectMode).
	VenusLengthAuto   = "auto"
	VenusLengthManual = "manual"
)

// Where each length ends, in seconds.
const (
	venusShortMin = 15.0
	venusShortMax = 30.0
	// venusMiddleTarget is what 一段主歌加一段副歌 comes nearest to, with at
	// least venusMiddleLead bars before the chorus.
	venusMiddleTarget = 45.0
	venusMiddleLead   = 4
	// venusShortNoSections is the short one's length in a song without a
	// chorus; the others take venusMiddleTarget and venusNoSectionsSeconds.
	venusShortNoSections = 20.0
	// venusSameTime is how far apart two times allin1 gives to the hundredth
	// of a second can come out and still be the same.
	venusSameTime = 0.005
)

// VenusLengthMusic is one length of a song, with the music of a film of it.
type VenusLengthMusic struct {
	Length VenusLength `json:"length"`
	Music  VenusMusic  `json:"music"`
}

// Seconds is how long a film of it lasts, to the hundredth of a second.
func (l VenusLengthMusic) Seconds() float64 { return venusRound(l.Music.Span.Seconds()) }

// VenusLengths are the lengths a film can be cut to structure's song, the
// shortest first. One that would last no longer than the one before is left
// out, as in a song too short for all three. Every end is on a bar line,
// and a slot is a bar. Empty when the song cannot be used: it has no
// downbeats.
func VenusLengths(structure videocutcompute.Structure) []VenusLengthMusic {
	full, ok := VenusFilmSpan(structure)
	if !ok {
		return nil
	}
	short, middle := venusShorterSpans(structure, full)
	var lengths []VenusLengthMusic
	last := 0.0
	for i, span := range []VenusSpan{short, middle, full} {
		if span.Seconds() <= last+venusSameTime {
			continue
		}
		last = span.Seconds()
		lengths = append(lengths, VenusLengthMusic{Length: venusLengthOrder[i], Music: venusMusicForSpan(structure, span)})
	}
	return lengths
}

// venusShorterSpans are the spans of 一段主歌 and 一段主歌加一段副歌 in a
// song whose 完整主歌加副歌 is full.
func venusShorterSpans(structure videocutcompute.Structure, full VenusSpan) (short, middle VenusSpan) {
	downbeats := sortedPositive(structure.Downbeats)
	chorus, ok := venusFirstChorus(structure, downbeats)
	if !ok {
		start := downbeats[0]
		to := func(seconds float64) VenusSpan {
			end := Nearest(downbeats, start+seconds)
			if end <= start {
				end = downbeats[1]
			}
			return VenusSpan{Start: start, End: venusCapped(downbeats, start, end)}
		}
		return to(venusShortNoSections), to(venusMiddleTarget)
	}
	return venusShortSpan(structure, downbeats, chorus, full), venusMiddleSpan(downbeats, chorus, full)
}

// venusFirstChorus is the song's first chorus, its edges on the nearest
// downbeats; false without one, or when it comes to no bar.
func venusFirstChorus(structure videocutcompute.Structure, downbeats []float64) (VenusSpan, bool) {
	i := slices.IndexFunc(structure.Segments, func(s videocutcompute.Section) bool { return s.Label == "chorus" })
	if i < 0 {
		return VenusSpan{}, false
	}
	span := VenusSpan{Start: Nearest(downbeats, structure.Segments[i].Start), End: Nearest(downbeats, structure.Segments[i].End)}
	return span, span.End > span.Start
}

// venusShortSpan is 一段主歌: the first verse before the chorus, from its
// first bar. Longer than 30 seconds it stops on the last bar line within
// them; under 15 it goes on until they are full. Without a verse it is what
// comes before the chorus, or the chorus itself when that is under 15
// seconds.
func venusShortSpan(structure videocutcompute.Structure, downbeats []float64, chorus, full VenusSpan) VenusSpan {
	span := VenusSpan{Start: full.Start, End: chorus.Start}
	verse := false
	for _, section := range structure.Segments {
		if section.Label == "chorus" {
			break
		}
		if section.Label != "verse" {
			continue
		}
		// One that comes to no bar, as the first moments of a song allin1
		// calls a verse, is not the first verse.
		if at := (VenusSpan{Start: Nearest(downbeats, section.Start), End: Nearest(downbeats, section.End)}); at.End > at.Start {
			span, verse = at, true
			break
		}
	}
	if !verse && span.Seconds() < venusShortMin-venusSameTime {
		span = chorus
	}
	switch seconds := span.Seconds(); {
	case seconds > venusShortMax+venusSameTime:
		// A gap in the downbeats can leave no bar line from 15 to 30
		// seconds: then it goes on to the one after.
		end := span.Start
		for _, line := range downbeats {
			if line <= span.Start+venusShortMax+venusSameTime {
				end = max(end, line)
			}
		}
		span.End = end
		if span.Seconds() < venusShortMin-venusSameTime {
			span.End = venusAtLeast(downbeats, span.Start, venusShortMin)
		}
	case seconds < venusShortMin-venusSameTime:
		span.End = venusAtLeast(downbeats, span.Start, venusShortMin)
	}
	span.End = venusCapped(downbeats, span.Start, span.End)
	return span
}

// venusAtLeast is the first downbeat seconds or more after start, the last
// one when the song ends before.
func venusAtLeast(downbeats []float64, start, seconds float64) float64 {
	for _, line := range downbeats {
		if line >= start+seconds-venusSameTime {
			return line
		}
	}
	return downbeats[len(downbeats)-1]
}

// venusMiddleSpan is 一段主歌加一段副歌: the whole first chorus, with the
// bars before it, four at least, that bring the film nearest to 45 seconds.
// It starts no earlier than the full film does, so that it is never the
// longer of the two: a song with fewer than four bars from there to the
// chorus takes those it has.
func venusMiddleSpan(downbeats []float64, chorus, full VenusSpan) VenusSpan {
	at, _ := slices.BinarySearch(downbeats, chorus.Start)
	best := full.Start
	for _, line := range downbeats[:max(at-venusMiddleLead+1, 0)] {
		if line >= full.Start && math.Abs(chorus.End-line-venusMiddleTarget) < math.Abs(chorus.End-best-venusMiddleTarget) {
			best = line
		}
	}
	return VenusSpan{Start: best, End: venusCapped(downbeats, best, chorus.End)}
}

// The videos chosen that each length is recommended from (方案 2). They were
// set by five batches of videos only; change them here.
const (
	venusMiddleClips   = 30
	venusMiddleSeconds = 20 * 60.0
	// venusFullClips is the most the middle one is recommended for.
	venusFullClips = 120
)

// VenusRecommendedLength is the length to recommend for a film of clips
// videos chosen, lasting seconds together. The clips decide, as they come
// nearer than the seconds to how many pictures will be good enough; few
// seconds only ever make it the shortest.
func VenusRecommendedLength(clips int, seconds float64) VenusLength {
	switch {
	case clips < venusMiddleClips || !(seconds >= venusMiddleSeconds):
		return VenusShort
	case clips <= venusFullClips:
		return VenusMiddle
	}
	return VenusFull
}

// VenusLengthFor is the one of lengths a film of wanted is cut to: wanted,
// or the longest one shorter when the song has no such length of its own,
// which then lasts the same. False when there are none.
func VenusLengthFor(lengths []VenusLengthMusic, wanted VenusLength) (VenusLengthMusic, bool) {
	i := venusLengthAt(lengths, wanted)
	if i < 0 {
		return VenusLengthMusic{}, false
	}
	return lengths[i], true
}

func venusLengthAt(lengths []VenusLengthMusic, wanted VenusLength) int {
	if len(lengths) == 0 {
		return -1
	}
	at := 0
	for i, length := range lengths {
		if slices.Index(venusLengthOrder, length.Length) <= slices.Index(venusLengthOrder, wanted) {
			at = i
		}
	}
	return at
}

// VenusFitted is what the pictures kept can fill: the length and its music,
// the slots cut for the starred videos too.
type VenusFitted struct {
	Length VenusLength
	Music  VenusMusic
	// Shortened says the film is shorter than the length asked for.
	Shortened bool
	// Spare is how many of its shots take a picture that was not kept, the
	// best scored first; 0 for none.
	Spare int
}

// VenusFit is the length good pictures can fill, for a film of wanted (方案
// 4). A length with more shots than good gives way to the next shorter one,
// the member's own choice too. When the shortest is still too long it stops
// after as many bars as there are good pictures, but not under 15 seconds:
// there spare, the pictures not kept, make up the rest, and only without
// enough of those is the film shorter still, a bar a picture. stars is how
// many videos are starred: each takes a shot, so slots are cut in two where
// the song leaves fewer (WithStarSlots). A film of no pictures has no slots.
func VenusFit(lengths []VenusLengthMusic, wanted VenusLength, good, spare, stars int) VenusFitted {
	asked := venusLengthAt(lengths, wanted)
	if asked < 0 {
		return VenusFitted{}
	}
	good, spare = max(good, 0), max(spare, 0)
	stars = min(max(stars, 0), good+spare)
	for i := asked; i >= 0; i-- {
		if music := lengths[i].Music.WithStarSlots(stars); music.Slots() <= good {
			return VenusFitted{Length: lengths[i].Length, Music: music, Shortened: i < asked}
		}
	}
	shortest := lengths[0]
	// The starred videos keep their bars: cutting them away would only cut
	// the ones left in two.
	slots := max(good, stars, shortest.Music.slotsLasting(venusShortMin))
	music := shortest.Music.first(min(slots, good+spare)).WithStarSlots(stars)
	return VenusFitted{Length: shortest.Length, Music: music, Spare: max(music.Slots()-good, 0),
		Shortened: asked > 0 || music.Span.Seconds() < shortest.Music.Span.Seconds()-venusSameTime}
}

// slotsLasting is how many of the film's first slots it takes to last
// seconds; all of them when they do not.
func (m VenusMusic) slotsLasting(seconds float64) int {
	n := 0
	for _, part := range m.Parts {
		for _, slot := range part.Slots {
			n++
			if slot.End >= seconds-venusSameTime {
				return n
			}
		}
	}
	return n
}

// first is the music of the film's first slots, ending with the last of
// them.
func (m VenusMusic) first(slots int) VenusMusic {
	if slots >= m.Slots() {
		return m
	}
	parts, end := []VenusMusicPart{}, 0.0
	for _, part := range m.Parts {
		if slots <= 0 {
			break
		}
		part.Slots = slices.Clone(part.Slots[:min(slots, len(part.Slots))])
		slots -= len(part.Slots)
		end = part.Slots[len(part.Slots)-1].End
		part.End = end
		parts = append(parts, part)
	}
	beats := []float64{}
	for _, beat := range m.Beats {
		if beat <= end+venusSameTime {
			beats = append(beats, beat)
		}
	}
	m.Parts, m.Beats = parts, beats
	m.Span.End = venusRound(m.Span.Start + end)
	return m
}
