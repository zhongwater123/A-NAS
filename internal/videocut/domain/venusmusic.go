package domain

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus film's parts and slots as its song makes them
// (docs/architecture/venus-generate.md, 决策 2): the generating job's
// venus-song step and GET .../song work them out the same way, from the
// song's structure, before any shot is chosen.

// The sections a part is cut from (VideoCutPart.section).
const (
	VenusIntro  = "intro"
	VenusVerse  = "verse"
	VenusChorus = "chorus"
	VenusOutro  = "outro"
)

// venusMinPart and venusMinSlot are the shortest part and slot, in
// seconds: a shorter one is merged into the one next to it rather than
// dropped, so that the slots cover the film's span end to end (PRD 3.0:
// 时长 = 卡位、总时长 = 主歌 + 副歌).
const (
	venusMinPart = 1.0
	venusMinSlot = 0.5
)

// venusLevels are the film's levels the planning reads by allin1's label,
// as the first release has them (ai/anas_videocut/algo/music.py, LEVELS).
var venusLevels = map[string]string{"chorus": "高潮", "verse": "中等", "bridge": "中等", "inst": "中等", "solo": "中等", "build": "中等",
	"intro": "安静", "outro": "安静", "break": "安静", "start": "安静", "end": "安静"}

// VenusSection is the section a part of allin1's label is cut from: the
// contract names four, the others are a verse (决策 2, 段落类型).
func VenusSection(label string) string {
	switch label {
	case "intro", "start":
		return VenusIntro
	case "chorus":
		return VenusChorus
	case "outro", "end":
		return VenusOutro
	}
	return VenusVerse
}

// VenusMusicSlot is a slot of the film, in seconds into the film, and how
// many bars of the song it takes.
type VenusMusicSlot struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
	Bars  int     `json:"bars"`
}

// VenusMusicPart is a part of the film, cut from one of the song's
// sections: its section, allin1's label and the level the planning reads,
// its start and end in seconds into the film, and its slots.
type VenusMusicPart struct {
	Section string           `json:"section"`
	Label   string           `json:"label"`
	Level   string           `json:"level"`
	Start   float64          `json:"start"`
	End     float64          `json:"end"`
	Slots   []VenusMusicSlot `json:"slots"`
}

// VenusMusic is a film's music: the span of the song it is cut to, in
// seconds into the song, the song's tempo and bar, the parts with their
// slots, and the song's beats within the span, in seconds into the film.
type VenusMusic struct {
	Span  VenusSpan        `json:"span"`
	Tempo float64          `json:"tempo"`
	Bar   float64          `json:"bar"`
	Parts []VenusMusicPart `json:"parts"`
	Beats []float64        `json:"beats"`
}

// Slots is how many slots the film has.
func (m VenusMusic) Slots() int {
	n := 0
	for _, part := range m.Parts {
		n += len(part.Slots)
	}
	return n
}

// WithStarSlots subdivides only when the song leaves fewer shots than
// required files. Planning, filling and export all see the same boundaries.
func (m VenusMusic) WithStarSlots(required int) VenusMusic {
	if n := m.Slots(); n == 0 || n >= required {
		return m
	}
	m.Parts = slices.Clone(m.Parts)
	for i := range m.Parts {
		m.Parts[i].Slots = slices.Clone(m.Parts[i].Slots)
	}
	for m.Slots() < required {
		p, k, longest := 0, 0, 0.0
		for i, part := range m.Parts {
			for j, slot := range part.Slots {
				if d := slot.End - slot.Start; d > longest {
					p, k, longest = i, j, d
				}
			}
		}
		part := &m.Parts[p]
		left, right := part.Slots[k], part.Slots[k]
		mid := venusRound(left.Start + longest/2)
		if venusFrame(mid) == venusFrame(left.Start) || venusFrame(mid) == venusFrame(right.End) {
			break
		}
		left.End, right.Start = mid, mid
		left.Bars, right.Bars = 1, 1
		part.Slots[k] = left
		part.Slots = slices.Insert(part.Slots, k+1, right)
	}
	return m
}

// VenusMusicOf is the music of a film cut to structure's song (决策 2):
// the span VenusFilmSpan gives; each of allin1's sections within it is a
// part, its edges moved to the nearest downbeat, and a part shorter than a
// second merged into the one before (the first into the next). A chorus
// takes a slot a bar, the other sections one every two bars, counted from
// the part's start, the film's last part counted back from its end so that
// its last shot is whole (music.py's parts); a slot shorter than half a
// second is merged into the one before (the first into the next). A slot
// longer than the FFmpeg Worker renders (12 seconds, as a slow song's two
// bars or a gap in the downbeats can make) is cut at the downbeat nearest
// its middle, a beat without one, its middle without beats, until none is
// (#899 review). The slots cover the span end to end, every edge on a
// downbeat but those cuts. False when the song has no span.
func VenusMusicOf(structure videocutcompute.Structure) (VenusMusic, bool) {
	span, ok := VenusFilmSpan(structure)
	if !ok {
		return VenusMusic{}, false
	}
	return venusMusicForSpan(structure, span)
}

// VenusProjectMusic covers the full catalog recording, even if the first
// downbeat comes after silence or the last bar ends before the recording.
// Only legacy imported songs keep their original excerpt rule.
func VenusProjectMusic(song VenusSong, structure videocutcompute.Structure) (VenusMusic, bool) {
	if song.Source != VenusSongBuiltin {
		return VenusMusicOf(structure)
	}
	downbeats := sortedPositive(structure.Downbeats)
	if song.Duration == nil || !(*song.Duration >= venusMinPart && *song.Duration <= VenusMaxSongSeconds) ||
		len(downbeats) < 2 || downbeats[1] > *song.Duration {
		return VenusMusic{}, false
	}
	return venusMusicForSpan(structure, VenusSpan{End: *song.Duration})
}

func venusMusicForSpan(structure videocutcompute.Structure, span VenusSpan) (VenusMusic, bool) {
	downbeats := sortedPositive(structure.Downbeats)
	beats := sortedPositive(structure.Beats)
	music := VenusMusic{Span: span, Tempo: structure.BPM, Bar: medianStep(downbeats), Beats: []float64{}}
	for _, beat := range beats {
		if beat >= span.Start-0.005 && beat <= span.End+0.005 {
			music.Beats = append(music.Beats, venusRound(max(beat-span.Start, 0)))
		}
	}
	type piece struct {
		label      string
		start, end float64
	}
	var pieces []piece
	for _, section := range structure.Segments {
		if section.End > span.Start && section.Start < span.End {
			pieces = append(pieces, piece{label: section.Label, start: max(section.Start, span.Start), end: min(section.End, span.End)})
		}
	}
	if len(pieces) == 0 {
		pieces = []piece{{label: "verse"}}
	}
	// Each section's edges on the nearest downbeat within the span.
	pieces[0].start, pieces[len(pieces)-1].end = span.Start, span.End
	for i := 1; i < len(pieces); i++ {
		edge := min(max(Nearest(downbeats, pieces[i].start), pieces[i-1].start), span.End)
		pieces[i-1].end, pieces[i].start = edge, edge
	}
	// Too short to be a part: into the one before, the first into the next.
	for i := 0; i < len(pieces) && len(pieces) > 1; {
		if pieces[i].end-pieces[i].start >= venusMinPart {
			i++
			continue
		}
		if i == 0 {
			pieces[1].start = pieces[0].start
		} else {
			pieces[i-1].end = pieces[i].end
		}
		pieces = slices.Delete(pieces, i, i+1)
	}
	for n, p := range pieces {
		section := VenusSection(p.label)
		level, ok := venusLevels[p.label]
		if !ok {
			level = "中等"
		}
		var inside []float64
		for _, line := range downbeats {
			if p.start+venusMinSlot < line && line < p.end-venusMinSlot {
				inside = append(inside, line)
			}
		}
		lines := inside
		if section != VenusChorus {
			lines = nil
			if n == len(pieces)-1 {
				// Back from the end: an odd bar falls at the part's start.
				for k := len(inside) - 2; k >= 0; k -= 2 {
					lines = append([]float64{inside[k]}, lines...)
				}
			} else {
				for k := 1; k < len(inside); k += 2 {
					lines = append(lines, inside[k])
				}
			}
		}
		cuts := append(append([]float64{p.start}, lines...), p.end)
		for i := 1; i < len(cuts) && len(cuts) > 2; {
			if cuts[i]-cuts[i-1] >= venusMinSlot {
				i++
				continue
			}
			// Too short a slot: into the one before, the first into the next.
			drop := i - 1
			if i == 1 {
				drop = 1
			}
			cuts = slices.Delete(cuts, drop, drop+1)
		}
		cuts = venusSplitLong(cuts, downbeats, beats)
		part := VenusMusicPart{Section: section, Label: p.label, Level: level, Start: venusRound(p.start - span.Start), End: venusRound(p.end - span.Start)}
		for i := 1; i < len(cuts); i++ {
			bars := 1
			for _, line := range downbeats {
				if cuts[i-1]+0.005 < line && line < cuts[i]-0.005 {
					bars++
				}
			}
			part.Slots = append(part.Slots, VenusMusicSlot{Start: venusRound(cuts[i-1] - span.Start), End: venusRound(cuts[i] - span.Start), Bars: bars})
		}
		music.Parts = append(music.Parts, part)
	}
	return music, true
}

// VenusSlotSpan is a slot as the contract names it (VideoCutSlotSpan):
// numbered from 1 over the whole film.
type VenusSlotSpan struct {
	Slot  int     `json:"slot"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// VenusPart is a part as the contract names it (VideoCutPart).
type VenusPart struct {
	Index   int    `json:"index"`
	Label   string `json:"label"`
	Section string `json:"section"`
	// Summary is the planning's one sentence on what the part shows (the
	// pick step's part summary); empty before the timeline is planned.
	Summary string          `json:"summary,omitempty"`
	Start   float64         `json:"start"`
	End     float64         `json:"end"`
	Slots   []VenusSlotSpan `json:"slots"`
}

// VenusSongStructure is a film's parts and slots as its song makes them,
// before the timeline (VideoCutSongStructure): from and to are seconds into
// the song.
type VenusSongStructure struct {
	Song       VenusSong   `json:"song"`
	From       float64     `json:"from"`
	To         float64     `json:"to"`
	Parts      []VenusPart `json:"parts"`
	Beats      []float64   `json:"beats,omitempty"`
	Energy     []float64   `json:"energy,omitempty"`
	EnergyStep float64     `json:"energyStep,omitempty"`
}

// VenusPartsOf are music's parts as the contract names them, the slots
// numbered over the whole film; a part's label is 段落 N until the timeline
// names it by its shots (PRD 3.1, 段落名).
func VenusPartsOf(music VenusMusic) []VenusPart {
	parts := make([]VenusPart, 0, len(music.Parts))
	slot := 0
	for i, p := range music.Parts {
		part := VenusPart{Index: i + 1, Label: fmt.Sprintf("段落 %d", i+1), Section: p.Section, Start: p.Start, End: p.End}
		for _, s := range p.Slots {
			slot++
			part.Slots = append(part.Slots, VenusSlotSpan{Slot: slot, Start: s.Start, End: s.End})
		}
		parts = append(parts, part)
	}
	return parts
}

// VenusStructureOf is the answer of GET .../song for song and its music.
func VenusStructureOf(song VenusSong, music VenusMusic) VenusSongStructure {
	return VenusSongStructure{Song: song, From: music.Span.Start, To: music.Span.End, Parts: VenusPartsOf(music), Beats: music.Beats}
}

// SongStructure also draws the waveform of the recording the film plays.
// Earlier timelines may still use only an excerpt of a built-in song.
func (c *VenusSongs) SongStructure(song VenusSong, music VenusMusic) VenusSongStructure {
	answer := VenusStructureOf(song, music)
	track, ok := c.Song(song.ID)
	if !ok || song.Source != VenusSongBuiltin || len(track.energy) == 0 ||
		!(answer.From >= 0 && answer.From < answer.To && answer.To <= track.Duration) {
		return answer
	}
	count := len(track.energy)
	first := int(math.Floor(answer.From / track.Duration * float64(count)))
	end := int(math.Ceil(answer.To / track.Duration * float64(count)))
	answer.Energy = slices.Clone(track.energy[first:end])
	answer.EnergyStep = track.Duration / float64(count)
	return answer
}

// VenusPlanMusic is music as the planning reads it (决策 2): the first
// release's shape (ai/anas_videocut/algo/music.py from_structure), each
// part's start, end, level and slots in seconds into the film, with the
// song's title. The Python side's tests read the same sample
// (testdata/venus-plan-brief.json).
func VenusPlanMusic(title string, music VenusMusic) json.RawMessage {
	type part struct {
		Start float64      `json:"start"`
		End   float64      `json:"end"`
		Level string       `json:"level"`
		Label string       `json:"label"`
		Slots [][2]float64 `json:"slots"`
	}
	parts := make([]part, 0, len(music.Parts))
	for _, p := range music.Parts {
		slots := make([][2]float64, 0, len(p.Slots))
		for _, s := range p.Slots {
			slots = append(slots, [2]float64{s.Start, s.End})
		}
		parts = append(parts, part{Start: p.Start, End: p.End, Level: p.Level, Label: p.Label, Slots: slots})
	}
	encoded, _ := json.Marshal(struct {
		Song    string     `json:"song"`
		Tempo   float64    `json:"tempo"`
		Bar     float64    `json:"bar"`
		Excerpt [2]float64 `json:"excerpt"`
		Seconds float64    `json:"seconds"`
		Parts   []part     `json:"parts"`
	}{title, music.Tempo, music.Bar, [2]float64{music.Span.Start, music.Span.End}, venusRound(music.Span.Seconds()), parts})
	return encoded
}

// venusRound keeps a time to the hundredth of a second allin1 gives it in,
// so that a slot's end and the next one's start are the same number.
func venusRound(t float64) float64 { return math.Round(t*100) / 100 }

// venusSplitLong is cuts with every slot longer than venusMaxSlotSeconds cut
// in two, again and again, at the downbeat nearest its middle that leaves
// both halves venusMinSlot at least, the beat nearest it without one, its
// middle without either.
func venusSplitLong(cuts, downbeats, beats []float64) []float64 {
	var split func(start, end float64) []float64
	split = func(start, end float64) []float64 {
		if end-start <= venusMaxSlotSeconds {
			return []float64{end}
		}
		middle := (start + end) / 2
		at := middle
		if line, ok := venusNearestWithin(downbeats, middle, start+venusMinSlot, end-venusMinSlot); ok {
			at = line
		} else if beat, ok := venusNearestWithin(beats, middle, start+venusMinSlot, end-venusMinSlot); ok {
			at = beat
		}
		return append(split(start, at), split(at, end)...)
	}
	out := []float64{cuts[0]}
	for _, end := range cuts[1:] {
		out = append(out, split(out[len(out)-1], end)...)
	}
	return out
}

// venusNearestWithin is the time nearest at strictly between low and high;
// false when none is.
func venusNearestWithin(times []float64, at, low, high float64) (float64, bool) {
	best, found := 0.0, false
	for _, t := range times {
		if t > low && t < high && (!found || math.Abs(t-at) < math.Abs(best-at)) {
			best, found = t, true
		}
	}
	return best, found
}

// medianStep is the median time between consecutive times, a bar for
// downbeats; 0 for fewer than two.
func medianStep(times []float64) float64 {
	if len(times) < 2 {
		return 0
	}
	steps := make([]float64, len(times)-1)
	for i := range steps {
		steps[i] = times[i+1] - times[i]
	}
	slices.Sort(steps)
	middle := len(steps) / 2
	if len(steps)%2 == 1 {
		return venusRound(steps[middle])
	}
	return venusRound((steps[middle-1] + steps[middle]) / 2)
}
