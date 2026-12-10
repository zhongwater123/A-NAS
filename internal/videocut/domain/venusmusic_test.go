package domain_test

import (
	"fmt"
	"math"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// layout is music's parts as "section start-end: bars of each slot".
func layout(music domain.VenusMusic) string {
	var out []string
	for _, part := range music.Parts {
		var bars []string
		for _, slot := range part.Slots {
			bars = append(bars, fmt.Sprint(slot.Bars))
		}
		out = append(out, fmt.Sprintf("%s %g-%g: %s", part.Section, part.Start, part.End, strings.Join(bars, " ")))
	}
	return strings.Join(out, " | ")
}

// covers checks the slots cover the film's span end to end, every edge on
// a downbeat (PRD 3.0: 时长 = 卡位、总时长 = 主歌 + 副歌).
func covers(t *testing.T, music domain.VenusMusic, structure videocutcompute.Structure) {
	t.Helper()
	at := 0.0
	for _, part := range music.Parts {
		if part.Start != at {
			t.Fatalf("part at %g, want %g", part.Start, at)
		}
		for _, slot := range part.Slots {
			if slot.Start != at || slot.End <= slot.Start || slot.Bars < 1 || slot.Bars > 2 {
				t.Fatalf("slot %+v after %g", slot, at)
			}
			if !domain.OnBeat(structure.Downbeats, slot.End+music.Span.Start) {
				t.Fatalf("slot %+v does not end on a downbeat", slot)
			}
			at = slot.End
		}
		if part.End != at {
			t.Fatalf("part ends at %g, its slots at %g", part.End, at)
		}
	}
	if math.Abs(at-music.Span.Seconds()) > 0.005 {
		t.Fatalf("the slots end at %g, the span lasts %g", at, music.Span.Seconds())
	}
}

// Each section within the span is a part; a chorus takes a slot a bar,
// the others one every two bars (决策 2).
func TestAFilmsPartsAreTheSectionsOfItsSpan(t *testing.T) {
	// 120 bpm: a bar is 2 seconds. The span is the verse at 8 s to the
	// second chorus's end at 52 s.
	structure, _ := bars(120, "intro", 4, "verse", 8, "inst", 2, "chorus", 8, "chorus", 4, "verse", 8, "chorus", 8, "outro", 4)
	music, ok := domain.VenusMusicOf(structure)
	if !ok {
		t.Fatal("no music")
	}
	want := "verse 0-16: 2 2 2 2 | verse 16-20: 2 | chorus 20-36: 1 1 1 1 1 1 1 1 | chorus 36-44: 1 1 1 1"
	if got := layout(music); got != want {
		t.Fatalf("parts\n%s\nwant\n%s", got, want)
	}
	if music.Parts[1].Label != "inst" || music.Parts[1].Level != "中等" || music.Parts[2].Level != "高潮" || music.Slots() != 17 {
		t.Fatalf("labels and levels: %+v", music.Parts)
	}
	if music.Bar != 2 || music.Beats[0] != 0 || music.Beats[len(music.Beats)-1] != 44 {
		t.Fatalf("bar %g, beats %v", music.Bar, music.Beats)
	}
	covers(t, music, structure)
}

// The film's last part, when it is not a chorus, is counted back from its
// end: an odd bar falls at its start, and the last shot is whole.
func TestTheLastPartIsCountedBackFromItsEnd(t *testing.T) {
	// No chorus: the first 60 seconds, an intro of 3 bars and a verse.
	structure, _ := bars(120, "intro", 3, "verse", 40)
	music, _ := domain.VenusMusicOf(structure)
	want := "intro 0-6: 2 1 | verse 6-60: 1 2 2 2 2 2 2 2 2 2 2 2 2 2"
	if got := layout(music); got != want {
		t.Fatalf("parts\n%s\nwant\n%s", got, want)
	}
	covers(t, music, structure)
}

// allin1's section edges are a little off the bar lines: they move to the
// nearest downbeat, and a section left shorter than a second goes into the
// one before rather than leaving a hole.
func TestSectionEdgesMoveToDownbeatsAndAShortOneIsMerged(t *testing.T) {
	// An outro after the chorus, so that a downbeat ends it.
	structure, _ := bars(120, "verse", 8, "chorus", 8, "outro", 2)
	structure.Segments = []videocutcompute.Section{{Start: 0, End: 16.3, Label: "verse"}, {Start: 16.3, End: 16.6, Label: "inst"},
		{Start: 16.6, End: 32, Label: "chorus"}, {Start: 32, End: 36, Label: "outro"}}
	music, _ := domain.VenusMusicOf(structure)
	want := "verse 0-16: 2 2 2 2 | chorus 16-32: 1 1 1 1 1 1 1 1"
	if got := layout(music); got != want {
		t.Fatalf("parts\n%s\nwant\n%s", got, want)
	}
	covers(t, music, structure)
	// The labels map to the contract's four sections.
	for label, section := range map[string]string{"start": "intro", "end": "outro", "bridge": "verse", "break": "verse", "solo": "verse", "chorus": "chorus"} {
		if got := domain.VenusSection(label); got != section {
			t.Errorf("%s is %s, want %s", label, got, section)
		}
	}
}

// The contract's parts number the slots over the whole film and name a
// part 段落 N until the timeline does.
func TestTheSongStructureNumbersTheSlotsOverTheFilm(t *testing.T) {
	structure, _ := bars(120, "verse", 4, "chorus", 2, "outro", 1)
	music, _ := domain.VenusMusicOf(structure)
	answer := domain.VenusStructureOf(domain.VenusSong{ID: "s"}, music)
	if answer.From != 0 || answer.To != 12 || len(answer.Parts) != 2 || answer.Parts[1].Label != "段落 2" ||
		answer.Parts[1].Slots[0].Slot != 3 || answer.Parts[1].Slots[1].Slot != 4 {
		t.Fatalf("structure %+v", answer)
	}
}

// A step just past the contract's 10000 samples' bound still gives no more
// than 10000 of them (#963 review).
func TestVenusEnergyOfStaysWithinTheContract(t *testing.T) {
	loudness := make([]float64, 20000)
	for _, step := range []float64{0.01, 0.01000000000001, 0.0099999999999} {
		energy, every := domain.VenusEnergyOf(loudness, step, domain.VenusSpan{Start: 0, End: 100})
		if len(energy) == 0 || len(energy) > 10000 || every < step {
			t.Fatalf("step %v: %d samples every %v", step, len(energy), every)
		}
	}
}
