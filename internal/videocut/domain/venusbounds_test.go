package domain_test

import (
	"fmt"
	"math"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// exportable checks music's slots cover its span end to end and that a
// timeline of them is one export renders: no slot over 12 seconds, the film
// no longer than 150, counted in frames as VenusSegments counts them.
func exportable(t *testing.T, music domain.VenusMusic) {
	t.Helper()
	frame := func(seconds float64) int { return int(math.Round(seconds * domain.FilmRate)) }
	at := 0.0
	for _, part := range music.Parts {
		for _, slot := range part.Slots {
			if slot.Start != at || slot.End <= slot.Start {
				t.Fatalf("slot %+v after %g", slot, at)
			}
			if frame(slot.End)-frame(slot.Start) > domain.MaxVenusSegmentFrames {
				t.Fatalf("slot %+v lasts more than export renders", slot)
			}
			at = slot.End
		}
	}
	if math.Abs(at-music.Span.Seconds()) > 0.005 || frame(at) > domain.MaxVenusFilmFrames {
		t.Fatalf("the slots end at %g, the span lasts %g", at, music.Span.Seconds())
	}
}

// A verse and choruses longer than export renders (150 s) end on the last
// downbeat within it, so the film can still be exported (#899 review).
func TestAFilmLongerThanExportRendersEndsOnABarLineWithin(t *testing.T) {
	// 120 bpm: a bar is 2 seconds; verse and chorus last 160.
	structure, _ := bars(120, "intro", 2, "verse", 40, "chorus", 40, "outro", 4)
	span, ok := domain.VenusFilmSpan(structure)
	if !ok || span != (domain.VenusSpan{Start: 4, End: 152}) {
		t.Fatalf("span = %+v %v, want 4 s to the downbeat at 152 s", span, ok)
	}
	music, _ := domain.VenusMusicOf(structure)
	covers(t, music, structure)
	exportable(t, music)
}

// A slow song's bar, at the limit export renders (12 s), which rounding to
// frames can push over, is cut at the beat in its middle (#899 review).
func TestABarAsLongAsExportRendersIsCutInTwo(t *testing.T) {
	// 20 bpm: a bar is 12 seconds.
	structure, _ := bars(20, "verse", 4, "chorus", 2, "outro", 1)
	music, ok := domain.VenusMusicOf(structure)
	if !ok {
		t.Fatal("no music")
	}
	want := "verse 0-48: 1 1 1 1 1 1 1 1 | chorus 48-72: 1 1 1 1"
	if got := layout(music); got != want {
		t.Fatalf("parts\n%s\nwant\n%s", got, want)
	}
	exportable(t, music)
}

// A gap where allin1 found no downbeat, as in a quiet stretch, is cut at a
// beat, or at its middle without beats either, until no slot is too long.
func TestAGapWithoutDownbeatsIsCutUntilEverySlotIsExported(t *testing.T) {
	structure, _ := bars(120, "verse", 30)
	without := func(times []float64) []float64 {
		var kept []float64
		for _, t := range times {
			if t <= 4 || t >= 30 {
				kept = append(kept, t)
			}
		}
		return kept
	}
	structure.Downbeats = without(structure.Downbeats)
	music, _ := domain.VenusMusicOf(structure)
	exportable(t, music)
	// Neither downbeats nor beats in the gap: the slot from 4 to 30 s is
	// halved at its middle, and each half again.
	bare := structure
	bare.Beats = without(structure.Beats)
	music, _ = domain.VenusMusicOf(bare)
	exportable(t, music)
	var inGap []float64
	for _, part := range music.Parts {
		for _, slot := range part.Slots {
			if slot.End > 4 && slot.End < 30 {
				inGap = append(inGap, slot.End)
			}
		}
	}
	if fmt.Sprint(inGap) != "[10.5 17 23.5]" {
		t.Fatalf("cuts in the gap %v, want its middles [10.5 17 23.5]", inGap)
	}
	// Some beats left in the gap: the cuts fall on them.
	structure.Beats = append(without(structure.Beats), 11, 19, 25)
	music, _ = domain.VenusMusicOf(structure)
	exportable(t, music)
	for _, part := range music.Parts {
		for _, slot := range part.Slots {
			if slot.End > 4 && slot.End < 30 && !domain.OnBeat(structure.Beats, slot.End) {
				t.Fatalf("slot %+v ends off a beat in the gap", slot)
			}
		}
	}
}

// The structural check refuses a timeline export could never render, so
// that generating fails at once rather than the member's export, over and
// over (#899 review).
func TestTheStructuralCheckRefusesAShotExportCannotRender(t *testing.T) {
	// 30 bpm: a bar is 8 seconds; the verse's slots are one bar each.
	in := fillInputAt(t, 30, 60, 60, 60, 60)
	verse := &in.Music.Parts[0]
	if len(verse.Slots) < 2 {
		t.Fatalf("verse slots %+v", verse.Slots)
	}
	first, second := verse.Slots[0], verse.Slots[1]
	verse.Slots = append([]domain.VenusMusicSlot{{Start: first.Start, End: second.End, Bars: 2}}, verse.Slots[2:]...)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, beatsOf(in)); err == nil || !strings.Contains(err.Error(), "longer than") {
		t.Fatalf("a 16-second shot: %v", err)
	}
}

// A slot's edges are rounded to frames at each end, so a slot of exactly 12
// seconds can come to 361 frames: here 33.05–45.05 s into the film, as 33.05
// is a hair under 991.5 frames and 45.05 exactly 1351.5, which rounds up.
// The limits a frame short of the Worker's keep such a slot one export
// renders.
func TestASlotAtTheLimitIsCutAsRoundingCanPushItOver(t *testing.T) {
	const offset = 27.03
	var structure videocutcompute.Structure
	structure.BPM = 40
	for i, at := range []float64{0, 3.05, 9.05, 15.05, 21.05, 27.05, 33.05, 39.05, 45.05, 51.05, 57.05, 63.05, 69.05, 75.05, 81.05, 87.05} {
		structure.Beats = append(structure.Beats, offset+at)
		if i%2 == 0 {
			structure.Downbeats = append(structure.Downbeats, offset+at)
		}
	}
	structure.Downbeats = append(structure.Downbeats, offset+87.05)
	structure.Segments = []videocutcompute.Section{
		{Start: offset, End: offset + 57.05, Label: "verse"},
		{Start: offset + 57.05, End: offset + 81.05, Label: "chorus"},
		{Start: offset + 81.05, End: offset + 87.05, Label: "outro"},
	}
	music, ok := domain.VenusMusicOf(structure)
	if !ok {
		t.Fatal("no music")
	}
	exportable(t, music)
}

// The structural check refuses a film longer than export renders, its
// slots each short enough (#899 review).
func TestTheStructuralCheckRefusesAFilmExportCannotRender(t *testing.T) {
	seconds := make([]float64, 200)
	for i := range seconds {
		seconds[i] = 60
	}
	in := fillInputAt(t, 120, seconds...)
	structure, _ := bars(120, "intro", 2, "verse", 40, "chorus", 40, "outro", 4)
	in.Music, _ = domain.VenusMusicOf(structure)
	last := &in.Music.Parts[len(in.Music.Parts)-1]
	// The legacy excerpt still stops before 150 seconds. Grow the film by
	// valid two-bar slots until it crosses the Worker's whole-film limit.
	for in.Music.Span.Seconds() <= float64(domain.MaxVenusFilmFrames)/domain.FilmRate {
		end := last.Slots[len(last.Slots)-1].End
		last.Slots = append(last.Slots, domain.VenusMusicSlot{Start: end, End: end + 4, Bars: 2})
		last.End, in.Music.Span.End = end+4, in.Music.Span.End+4
	}
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, beatsOf(in)); err == nil || !strings.Contains(err.Error(), "the film lasts") {
		t.Fatalf("a %g-second film: %v", in.Music.Span.Seconds(), err)
	}
}
