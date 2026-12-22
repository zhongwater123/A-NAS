package domain

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// editTimeline is a film of parts, each of its slot count, every slot two
// seconds, shot k from video vk (twenty seconds long) at 5–7, with the
// candidates each slot is given by cands (nil for none).
func editTimeline(parts []int, cands func(slot int) []VenusShot) VenusTimeline {
	var t VenusTimeline
	at, slot := 0.0, 0
	for p, n := range parts {
		part := VenusPart{Index: p + 1, Label: fmt.Sprintf("段落 %d", p+1), Section: "verse", Start: at}
		for range n {
			slot++
			part.Slots = append(part.Slots, VenusSlotSpan{Slot: slot, Start: at, End: at + 2})
			t.Shots = append(t.Shots, VenusShot{Slot: slot, Part: p + 1, Start: at, End: at + 2, Bars: 1, Beat: fmt.Sprintf("c%d#1", slot),
				AssetID: fmt.Sprintf("v%d", slot), SourceDuration: 20, From: 5, To: 7, Speed: 1})
			var list []VenusShot
			if cands != nil {
				list = cands(slot)
			}
			t.Candidates = append(t.Candidates, list)
			at += 2
		}
		part.End = at
		t.Parts = append(t.Parts, part)
	}
	t.Revision, t.Duration = 1, at
	return t
}

// cand is a candidate beat of video asset, at 1–3 of a twenty-second video.
func cand(beat, asset string) VenusShot {
	return VenusShot{Beat: beat, AssetID: asset, SourceDuration: 20, From: 1, To: 3, Speed: 1}
}

func mustEdit(t *testing.T, timeline VenusTimeline, edit VenusEdit) VenusEdited {
	t.Helper()
	edited, err := timeline.Edit(edit, VenusSources{})
	if err != nil {
		t.Fatalf("%+v: %v", edit, err)
	}
	return edited
}

func reason(err error) string {
	if refusal, ok := errors.AsType[*VenusRefusal](err); ok {
		return refusal.Reason
	}
	return ""
}

// A replace puts the candidate in, an anchor; the beat taken out leads the
// slot's candidates and keeps its in-point (M7-1).
func TestVenusReplace(t *testing.T) {
	timeline := editTimeline([]int{3}, func(slot int) []VenusShot {
		if slot == 2 {
			return []VenusShot{cand("x#1", "vx"), cand("y#1", "vy")}
		}
		return nil
	})
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusReplace, Slot: 2, Beat: "y#1"})
	shot := edited.Timeline.Shots[1]
	if shot.Beat != "y#1" || !shot.Anchor || shot.Slot != 2 || shot.Start != 2 || shot.From != 1 || shot.To != 3 {
		t.Fatalf("shot = %+v", shot)
	}
	if edited.Timeline.Revision != 2 || !slices.Equal(edited.Changed, []int{2}) {
		t.Fatalf("revision %d, changed %v", edited.Timeline.Revision, edited.Changed)
	}
	list, _ := edited.Timeline.VenusCandidates(2)
	if len(list) != 2 || list[0].Beat != "c2#1" || list[0].From != 5 || list[0].Anchor || list[1].Beat != "x#1" {
		t.Fatalf("candidates = %+v", list)
	}
	// Replaced back, it plays from where it did.
	back := mustEdit(t, edited.Timeline, VenusEdit{Kind: VenusReplace, Slot: 2, Beat: "c2#1"})
	if s := back.Timeline.Shots[1]; s.Beat != "c2#1" || s.From != 5 || s.To != 7 {
		t.Fatalf("back = %+v", s)
	}
	// A beat in the film elsewhere is refused.
	if _, err := timeline.Edit(VenusEdit{Kind: VenusReplace, Slot: 2, Beat: "c1#1"}, VenusSources{}); reason(err) != VenusBeatInFilm {
		t.Fatalf("a beat in the film: %v", err)
	}
}

// A search's hit is taken around the frame found (M8-2, PRD 3.1).
func TestVenusReplaceAt(t *testing.T) {
	timeline := editTimeline([]int{2}, nil)
	sources := VenusSources{Beat: func(beat string) (VenusSource, bool) {
		return VenusSource{Beat: beat, AssetID: "vz", SourceDuration: 10, Center: 5}, beat == "z#2"
	}}
	edited, err := timeline.Edit(VenusEdit{Kind: VenusReplace, Slot: 1, Beat: "z#2", At: new(9.5)}, sources)
	if err != nil {
		t.Fatal(err)
	}
	if s := edited.Timeline.Shots[0]; s.AssetID != "vz" || s.From != 8 || s.To != 10 || s.Speed != 1 || !s.Anchor {
		t.Fatalf("shot = %+v", s)
	}
	if _, err := timeline.Edit(VenusEdit{Kind: VenusReplace, Slot: 1, Beat: "nope#1"}, sources); reason(err) != VenusBeatUnknown {
		t.Fatalf("an unknown beat: %v", err)
	}
}

// 删除直到候选用尽 (M7-3): two candidates fill two removes, each an anchor,
// the removed beat blacklisted; a third is refused.
func TestVenusRemoveUntilNone(t *testing.T) {
	timeline := editTimeline([]int{5}, func(slot int) []VenusShot {
		if slot == 4 {
			return []VenusShot{cand("a#1", "va"), cand("b#1", "vb")}
		}
		return nil
	})
	first := mustEdit(t, timeline, VenusEdit{Kind: VenusRemove, Slot: 4})
	second := mustEdit(t, first.Timeline, VenusEdit{Kind: VenusRemove, Slot: 4})
	for _, s := range []VenusShot{first.Timeline.Shots[3], second.Timeline.Shots[3]} {
		if !s.Anchor || s.End-s.Start != 2 {
			t.Fatalf("filled = %+v", s)
		}
	}
	if got := second.Timeline.Shots[3].Beat; got != "b#1" {
		t.Fatalf("second fill = %s", got)
	}
	if !slices.Equal(second.Timeline.Blocked[3], []string{"c4#1", "a#1"}) {
		t.Fatalf("blacklist = %v", second.Timeline.Blocked[3])
	}
	if _, err := second.Timeline.Edit(VenusEdit{Kind: VenusRemove, Slot: 4}, VenusSources{}); reason(err) != VenusNoCandidate {
		t.Fatalf("third remove: %v", err)
	}
	if second.Timeline.Duration != timeline.Duration {
		t.Fatal("the film's length changed")
	}
}

// A candidate already in the film and a blocked one are not offered;
// another orientation comes last (M7-1).
func TestVenusCandidatesLeaveOut(t *testing.T) {
	timeline := editTimeline([]int{3}, func(slot int) []VenusShot {
		if slot != 1 {
			return nil
		}
		fitted := cand("f#1", "vf")
		fitted.Fitted = true
		alreadyPlaying := cand("c2#1", "v2")
		alreadyPlaying.From, alreadyPlaying.To = 5, 7
		return []VenusShot{fitted, alreadyPlaying, cand("k#1", "vk"), cand("m#1", "vm")}
	})
	timeline.Blocked = [][]string{{"k#1"}}
	list, err := timeline.VenusCandidates(1)
	if err != nil {
		t.Fatal(err)
	}
	var beats []string
	for _, c := range list {
		beats = append(beats, c.Beat)
	}
	if !slices.Equal(beats, []string{"m#1", "f#1"}) {
		t.Fatalf("candidates = %v", beats)
	}
	if _, err := timeline.VenusCandidates(4); !errors.Is(err, ErrNotFound) {
		t.Fatalf("slot 4: %v", err)
	}
}

// 调整入点 (M7-2): another second of the same video, an anchor; a video
// shorter than the slot has no other.
func TestVenusSetInPoint(t *testing.T) {
	timeline := editTimeline([]int{2}, nil)
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusSetInPoint, Slot: 1, From: new(19.0)})
	if s := edited.Timeline.Shots[0]; s.From != 18 || s.To != 20 || !s.Anchor {
		t.Fatalf("shot = %+v", s)
	}
	timeline.Shots[1].SourceDuration, timeline.Shots[1].From, timeline.Shots[1].To, timeline.Shots[1].Speed = 1.2, 0, 1.2, 0.6
	if _, err := timeline.Edit(VenusEdit{Kind: VenusSetInPoint, Slot: 2, From: new(0.0)}, VenusSources{}); reason(err) != VenusSourceShort {
		t.Fatalf("a short video: %v", err)
	}
}

// place puts a video in from its middle; the beat taken out leads the
// candidates (M7-4).
func TestVenusPlace(t *testing.T) {
	timeline := editTimeline([]int{2}, nil)
	sources := VenusSources{Asset: func(id string) (VenusSource, bool) {
		return VenusSource{Beat: "n#3", AssetID: id, SourceDuration: 30, Center: 15}, id == "vn"
	}}
	edited, err := timeline.Edit(VenusEdit{Kind: VenusPlace, Slot: 2, AssetID: "vn"}, sources)
	if err != nil {
		t.Fatal(err)
	}
	if s := edited.Timeline.Shots[1]; s.Beat != "n#3" || s.From != 14 || s.To != 16 || !s.Anchor {
		t.Fatalf("shot = %+v", s)
	}
	if c := edited.Timeline.Candidates[1]; len(c) != 1 || c[0].Beat != "c2#1" {
		t.Fatalf("candidates = %+v", c)
	}
	if _, err := timeline.Edit(VenusEdit{Kind: VenusPlace, Slot: 2, AssetID: "other"}, sources); reason(err) != VenusAssetUnusable {
		t.Fatalf("an unknown video: %v", err)
	}
}

// 换序保留改过的镜头 (M6-3): part 2 of nine slots, three replaced, onto part 4
// of six: part 4's place keeps the three anchors and drops the last shots
// not changed; part 2's place takes part 4's six and fills three more from
// their candidates in turn, each carrying what it came with.
func TestVenusReorderKeepsAnchors(t *testing.T) {
	parts := []int{2, 9, 2, 6}
	timeline := editTimeline(parts, func(slot int) []VenusShot {
		if slot >= 14 { // part 4: slots 14–19
			return []VenusShot{cand(fmt.Sprintf("p%d-a", slot), fmt.Sprintf("pa%d", slot)), cand(fmt.Sprintf("p%d-b", slot), fmt.Sprintf("pb%d", slot))}
		}
		return nil
	})
	for _, slot := range []int{4, 6, 10} { // part 2: slots 3–11
		timeline.Shots[slot-1].Anchor = true
	}
	timeline.Blocked = make([][]string, len(timeline.Shots))
	timeline.Blocked[13] = []string{"gone"}
	timeline.Summarize([]string{"一", "二", "三", "四"})
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusReorderParts, From: new(2.0), To: 4})
	shots := edited.Timeline.Shots
	var inFour []string
	for _, s := range shots[13:19] {
		inFour = append(inFour, s.Beat)
		if s.Part != 4 {
			t.Fatalf("a shot of part 4's place says part %d", s.Part)
		}
	}
	if want := []string{"c3#1", "c4#1", "c5#1", "c6#1", "c7#1", "c10#1"}; !slices.Equal(inFour, want) {
		t.Fatalf("part 4's place = %v, want %v", inFour, want)
	}
	var inTwo []string
	for _, s := range shots[2:11] {
		inTwo = append(inTwo, s.Beat)
	}
	if want := []string{"c14#1", "c15#1", "c16#1", "c17#1", "c18#1", "c19#1", "p14-a", "p15-a", "p16-a"}; !slices.Equal(inTwo, want) {
		t.Fatalf("part 2's place = %v, want %v", inTwo, want)
	}
	// A shot moved keeps its candidates and blacklist.
	if c := edited.Timeline.Candidates[2]; len(c) != 2 || c[0].Beat != "p14-a" {
		t.Fatalf("slot 3's candidates = %+v", c)
	}
	if !slices.Equal(edited.Timeline.Blocked[2], []string{"gone"}) || !slices.Equal(edited.Timeline.Blocked[8], []string{"gone"}) {
		t.Fatalf("blacklists = %v, %v", edited.Timeline.Blocked[2], edited.Timeline.Blocked[8])
	}
	if edited.Timeline.Parts[1].Label != "段落 4" || edited.Timeline.Parts[3].Label != "段落 2" {
		t.Fatal("the part names did not go with the shots")
	}
	if edited.Timeline.Parts[1].Summary != "四" || edited.Timeline.Parts[3].Summary != "二" {
		t.Fatal("the parts' summaries did not go with the shots")
	}
	if len(edited.Unfilled) != 0 || len(edited.Changed) != 15 {
		t.Fatalf("unfilled %v, changed %v", edited.Unfilled, edited.Changed)
	}
	for i, s := range shots {
		if s.Slot != i+1 || s.Start != timeline.Shots[i].Start || s.End != timeline.Shots[i].End {
			t.Fatalf("slot %d moved: %+v", i+1, s)
		}
	}
}

func TestVenusReorderShiftsCarriedFootageInLongerSlots(t *testing.T) {
	timeline := editTimeline([]int{2, 2}, nil)
	timeline.Shots[0].AssetID = "x"
	timeline.Shots[1].AssetID, timeline.Shots[1].From, timeline.Shots[1].To = "x", 7, 9
	timeline.Shots[2].End = 8
	timeline.Shots[3].Start, timeline.Shots[3].End = 8, 12
	timeline.Parts[1].Slots[0].End = 8
	timeline.Parts[1].Slots[1].Start, timeline.Parts[1].Slots[1].End = 8, 12
	timeline.Parts[1].End, timeline.Duration = 12, 12

	edit := mustEdit(t, timeline, VenusEdit{Kind: VenusReorderParts, From: new(1.0), To: 2})
	shots := edit.Timeline.Shots
	if got := [4]float64{shots[2].From, shots[2].To, shots[3].From, shots[3].To}; got != [4]float64{4, 8, 8, 12} {
		t.Fatalf("carried windows = %v, want [4 8 8 12]", got)
	}
	if edit.Timeline.Duration != timeline.Duration {
		t.Fatal("duration changed")
	}
	for i, shot := range shots {
		if before := timeline.Shots[i]; shot.Start != before.Start || shot.End != before.End {
			t.Fatalf("slot %d changed time", i+1)
		}
		if overlapsFootage(shot, shots[:i]) {
			t.Fatalf("repeated footage at slot %d: %+v", i+1, shot)
		}
	}
}

func TestVenusReorderFitsThreeIntoSixWithoutOverlappingFootage(t *testing.T) {
	timeline := editTimeline([]int{3, 6}, func(slot int) []VenusShot {
		switch slot {
		case 1:
			// Its own 3–5 fits beside the kept 5–7, but a longer
			// destination will extend it into the kept shot.
			overlap := cand("different-beat", "v1")
			overlap.From, overlap.To = 3, 5
			return []VenusShot{overlap, cand("c1#1", "v1")}
		case 2:
			// The original slot 9 goes away, so its window is free.
			return []VenusShot{timelineCandidate("free-2", "v9", 5, 7)}
		case 3:
			return []VenusShot{cand("free-3", "new-3")}
		}
		return nil
	})
	timeline.Shots[6].End++
	timeline.Shots[7].Start++
	for i := 3; i < 8; i++ {
		timeline.Shots[i].Anchor = true
	}
	edit := mustEdit(t, timeline, VenusEdit{Kind: VenusReorderParts, From: new(1.0), To: 2})
	if edit.DroppedAnchors != 2 || len(edit.Unfilled) != 0 {
		t.Fatalf("dropped %d anchors, unfilled %v", edit.DroppedAnchors, edit.Unfilled)
	}
	if edit.Timeline.Duration != timeline.Duration {
		t.Fatal("duration changed")
	}
	for i, shot := range edit.Timeline.Shots {
		if old := timeline.Shots[i]; shot.Start != old.Start || shot.End != old.End {
			t.Fatalf("slot %d changed time", i+1)
		}
		if overlapsFootage(shot, edit.Timeline.Shots[:i]) {
			t.Fatalf("repeated footage at slot %d: %+v", i+1, shot)
		}
	}
	for i, beat := range []string{"c1#1", "free-2", "free-3"} {
		if got := edit.Timeline.Shots[6+i].Beat; got != beat {
			t.Fatalf("slot %d took %q, want %q", 7+i, got, beat)
		}
	}
}

func TestVenusReorderReservesCandidatesBeforeFallback(t *testing.T) {
	timeline := editTimeline([]int{1, 3}, func(slot int) []VenusShot {
		if slot == 1 {
			return []VenusShot{timelineCandidate("short", "v1", 3, 5)}
		}
		return nil
	})
	timeline.Shots[2].End, timeline.Shots[3].Start, timeline.Shots[3].End = 8, 8, 10
	timeline.Parts[1].Slots[1].End, timeline.Parts[1].Slots[2].Start, timeline.Parts[1].Slots[2].End = 8, 8, 10
	timeline.Duration, timeline.Parts[1].End = 10, 10
	edit := mustEdit(t, timeline, VenusEdit{Kind: VenusReorderParts, From: new(1.0), To: 2})
	if !slices.Equal(edit.Unfilled, []int{3}) || edit.Timeline.Shots[3].Beat != "short" {
		t.Fatalf("fallback slots %v, short slot %+v", edit.Unfilled, edit.Timeline.Shots[3])
	}
}

func timelineCandidate(beat, asset string, from, to float64) VenusShot {
	shot := cand(beat, asset)
	shot.From, shot.To = from, to
	return shot
}

// 换序后候选不够补满 (M6-3): part 4's two shots have one usable candidate
// between them; onto five slots, two are another moment of their videos,
// without candidates, and named unfilled.
func TestVenusReorderUnfilled(t *testing.T) {
	timeline := editTimeline([]int{1, 5, 1, 2}, func(slot int) []VenusShot {
		switch slot {
		case 8:
			return []VenusShot{timelineCandidate("c1#1", "v1", 5, 7), cand("free", "vfree")}
		case 9:
			return []VenusShot{cand("blocked", "vb")}
		}
		return nil
	})
	timeline.Blocked = make([][]string, 9)
	timeline.Blocked[8] = []string{"blocked"}
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusReorderParts, From: new(4.0), To: 2})
	var beats []string
	for _, s := range edited.Timeline.Shots[1:6] {
		beats = append(beats, s.Beat)
	}
	if want := []string{"c8#1", "c9#1", "free", "c8#1", "c9#1"}; !slices.Equal(beats, want) {
		t.Fatalf("part 2's place = %v, want %v", beats, want)
	}
	if !slices.Equal(edited.Unfilled, []int{5, 6}) {
		t.Fatalf("unfilled = %v", edited.Unfilled)
	}
	for _, slot := range []int{5, 6} {
		if list, _ := edited.Timeline.VenusCandidates(slot); len(list) != 0 {
			t.Fatalf("slot %d offers %v", slot, list)
		}
		s := edited.Timeline.Shots[slot-1]
		if s.From == 5 {
			t.Fatalf("slot %d plays the same moment as the shot it repeats", slot)
		}
	}
}

// What changed between two timelines, for an undo or redo.
func TestVenusChanged(t *testing.T) {
	timeline := editTimeline([]int{3}, nil)
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusSetInPoint, Slot: 3, From: new(1.0)})
	if got := VenusChanged(edited.Timeline, timeline); !slices.Equal(got, []int{3}) {
		t.Fatalf("changed = %v", got)
	}
}

// A shot dragged to another card of its part takes that slot, the shots
// between moving up one, each with its candidates and blacklist (12-08).
func TestVenusReplaceAtInPoint(t *testing.T) {
	timeline := editTimeline([]int{2}, func(int) []VenusShot { return []VenusShot{cand("x#1", "vx")} })
	from := 1.25
	edit := VenusEdit{Kind: VenusReplace, Slot: 1, Beat: "x#1", From: &from}
	edited := mustEdit(t, timeline, edit)
	if got := edited.Timeline.Shots[0]; got.From != from || got.To != 3.25 || got.AssetID != "vx" || got.Speed != 1 {
		t.Fatalf("replacement = %+v", got)
	}
	from = 10000
	if got := mustEdit(t, timeline, edit).Timeline.Shots[0]; got.From != 18 || got.To != 20 {
		t.Fatalf("clamp to last in-point: %+v", got)
	}
	from = -1
	if _, err := timeline.Edit(edit, VenusSources{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("out of bounds: %v", err)
	}
	from = 0
	timeline.Candidates[0][0].SourceDuration = 0.25
	short := mustEdit(t, timeline, edit).Timeline.Shots[0]
	if short.Speed != 0.125 || short.From != 0 || short.To != 0.25 {
		t.Fatalf("short: %+v", short)
	}
}

func TestVenusMoveShot(t *testing.T) {
	timeline := editTimeline([]int{4, 2}, func(slot int) []VenusShot {
		return []VenusShot{cand(fmt.Sprintf("x%d#1", slot), fmt.Sprintf("vx%d", slot))}
	})
	timeline.Blocked = [][]string{nil, {"b2"}}
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusMoveShot, Slot: 1, To: 3})
	var beats []string
	for _, shot := range edited.Timeline.Shots {
		beats = append(beats, shot.Beat)
	}
	if !slices.Equal(beats, []string{"c2#1", "c3#1", "c1#1", "c4#1", "c5#1", "c6#1"}) || !slices.Equal(edited.Changed, []int{1, 2, 3}) {
		t.Fatalf("beats %v, changed %v", beats, edited.Changed)
	}
	if s := edited.Timeline.Shots[2]; s.Slot != 3 || s.Start != 4 || s.End != 6 || s.From != 5 || s.To != 7 || s.Part != 1 {
		t.Fatalf("moved = %+v", s)
	}
	if c := edited.Timeline.Candidates[0]; len(c) != 1 || c[0].Beat != "x2#1" || !slices.Equal(edited.Timeline.Blocked[0], []string{"b2"}) {
		t.Fatalf("slot 1 carries %+v, %v", c, edited.Timeline.Blocked[0])
	}
	back := mustEdit(t, edited.Timeline, VenusEdit{Kind: VenusMoveShot, Slot: 3, To: 1})
	if back.Timeline.Shots[0].Beat != "c1#1" || back.Timeline.Shots[2].Beat != "c3#1" {
		t.Fatalf("back = %+v", back.Timeline.Shots[:3])
	}
	for _, bad := range []VenusEdit{{Kind: VenusMoveShot, Slot: 2, To: 2}, {Kind: VenusMoveShot, Slot: 1, To: 9}} {
		if _, err := timeline.Edit(bad, VenusSources{}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v", bad, err)
		}
	}
}

// An unequal-duration move keeps the original windows, including across parts.
func TestVenusMoveShotKeepsClearOfTheSameVideo(t *testing.T) {
	timeline := editTimeline([]int{1, 2}, nil)
	spans := [][2]float64{{0, 1}, {1, 4}, {4, 5}}
	windows := []struct {
		asset    string
		from, to float64
	}{{"v", 2, 3}, {"w", 0, 3}, {"v", 3.5, 4.5}}
	for i := range timeline.Shots {
		shot := &timeline.Shots[i]
		shot.Start, shot.End = spans[i][0], spans[i][1]
		shot.AssetID, shot.From, shot.To = windows[i].asset, windows[i].from, windows[i].to
	}
	edited := mustEdit(t, timeline, VenusEdit{Kind: VenusMoveShot, Slot: 1, To: 2})
	if parts := edited.Timeline.Parts; parts[0].End != 3 || parts[0].Slots[0].End != 3 || parts[1].Start != 3 || parts[1].Slots[0].Start != 3 || parts[1].End != 5 {
		t.Fatalf("part boundaries after move: %v", parts)
	}
	moved := edited.Timeline.Shots[1]
	if moved.AssetID != "v" || moved.From != 2 || moved.To != 3 || moved.Start != 3 || moved.End != 4 || moved.Part != 2 || edited.Timeline.Shots[0].End != 3 {
		t.Fatalf("moved = %+v", moved)
	}
	if moved.From < 4.5 && 3.5 < moved.To {
		t.Fatalf("moved %v–%v shows slot 3's 3.5–4.5 again", moved.From, moved.To)
	}
}

// 段落描述 (the meeting of 12-08): each part takes the planning's sentence
// on it in order; one too long is cut to the contract's 500, and a part the
// planning said nothing on keeps none.
func TestVenusSummarize(t *testing.T) {
	timeline := editTimeline([]int{2, 2, 2}, func(int) []VenusShot { return nil })
	long := strings.Repeat("海", venusSummaryMax+10)
	timeline.Summarize([]string{"乡间公路", long})
	if got := timeline.Parts[0].Summary; got != "乡间公路" {
		t.Fatalf("part 1 = %q", got)
	}
	if got := []rune(timeline.Parts[1].Summary); len(got) != venusSummaryMax {
		t.Fatalf("part 2 is %d runes", len(got))
	}
	if timeline.Parts[2].Summary != "" {
		t.Fatalf("part 3 = %q", timeline.Parts[2].Summary)
	}
}

func TestDistinctAssetsBeforeCandidateLimit(t *testing.T) {
	timeline := editTimeline([]int{1}, func(_ int) []VenusShot {
		return []VenusShot{
			cand("a/1", "v1"), cand("b/1", "v3"), cand("b/2", "v3"), cand("b/3", "v3"),
			cand("b/4", "v3"), cand("b/5", "v3"), cand("z/1", "v4"),
		}
	})
	got, err := timeline.CandidatesAnswer(1, true)
	if err != nil || len(got.Items) != 2 || got.Items[0].Beat != "b/1" || got.Items[1].Beat != "z/1" {
		t.Fatalf("distinct: %+v, %v", got, err)
	}
	ordinary, err := timeline.CandidatesAnswer(1, false)
	if err != nil || len(ordinary.Items) != 6 || ordinary.Items[0].Beat != "a/1" {
		t.Fatalf("by beat: %+v, %v", ordinary, err)
	}
	mustEdit(t, timeline, VenusEdit{Kind: VenusReplace, Slot: 1, Beat: "z/1", From: new(1.0)})
}

func TestVenusCrossSlotDragUsesTargetLengthAndCanReuseAnotherShot(t *testing.T) {
	film := editTimeline([]int{1, 2}, nil)
	source := film.Shots[2]
	offer, err := film.CandidatesAnswer(1, true)
	if err != nil || len(offer.Items) != 2 || offer.Items[0].Beat != source.Beat {
		t.Fatalf("nonadjacent footage first: %v %v", offer, err)
	}
	edit := VenusEdit{Kind: VenusReplace, Slot: 1, Beat: source.Beat, From: new(source.From)}
	got, err := film.Edit(edit, VenusSources{Beat: func(beat string) (VenusSource, bool) {
		return VenusSource{Beat: beat, AssetID: source.AssetID, SourceDuration: source.SourceDuration}, true
	}})
	if err != nil || got.Timeline.Shots[0].AssetID != source.AssetID || got.Timeline.Shots[0].From != source.From || got.Timeline.Shots[0].End != film.Shots[0].End {
		t.Fatalf("drag: %v %v", got, err)
	}
}
