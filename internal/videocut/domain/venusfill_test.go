package domain_test

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// fillInput is a film of a verse of 4 bars and a chorus of 4 at 120 bpm
// (2 + 4 slots, 16 s), and videos of seconds each, every one a card of two
// beats split at its middle, shot a minute apart. Every beat is good, in
// order, and none is picked: a slot then takes the next good one.
func fillInput(t *testing.T, seconds ...float64) domain.VenusFillInput {
	t.Helper()
	return fillInputAt(t, 120, seconds...)
}

// fillInputAt is fillInput at bpm.
func fillInputAt(t *testing.T, bpm float64, seconds ...float64) domain.VenusFillInput {
	t.Helper()
	structure, _ := bars(bpm, "verse", 4, "chorus", 4, "outro", 1)
	music, ok := domain.VenusMusicOf(structure)
	if !ok {
		t.Fatal("no music")
	}
	// The verse in slots of two bars, up to the 12 seconds export renders:
	// filling takes slots of any length, not only the bar each a song gives.
	verse := &music.Parts[0]
	for i := 0; i+1 < len(verse.Slots); i++ {
		if first, second := verse.Slots[i], verse.Slots[i+1]; second.End-first.Start <= 12 {
			verse.Slots[i] = domain.VenusMusicSlot{Start: first.Start, End: second.End, Bars: 2}
			verse.Slots = slices.Delete(verse.Slots, i+1, i+2)
		}
	}
	in := domain.VenusFillInput{Music: music, Aspect: domain.VenusLandscape, Cards: map[string]videocutcompute.CatalogCard{},
		Videos: map[string]domain.VenusFillVideo{}}
	base := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	for i, length := range seconds {
		video, card := fmt.Sprintf("asset:%d", i+1), fmt.Sprintf("v%d-0", i+1)
		taken := base.Add(time.Duration(i) * time.Minute)
		in.Videos[video] = domain.VenusFillVideo{Duration: length, Width: 1920, Height: 1080, TakenAt: &taken}
		in.Cards[card] = videocutcompute.CatalogCard{ID: card, Video: video, Start: 0, End: length, Times: []float64{0, length / 2}}
		in.Catalog = append(in.Catalog, card)
		in.Good = append(in.Good, domain.BeatID(card, 1), domain.BeatID(card, 2))
	}
	return in
}

func beatsOf(in domain.VenusFillInput) int {
	n := 0
	for _, id := range in.Catalog {
		n += len(in.Cards[id].Times)
	}
	return n
}

// A clip near the video's end moves inside it; a video shorter than its
// slot is slowed to fill it, with no lower limit.
func TestAWindowStaysInsideItsVideoAndAShortVideoIsSlowed(t *testing.T) {
	in := fillInput(t, 5, 1, 9, 9)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, beatsOf(in)); err != nil {
		t.Fatal(err)
	}
	for _, shot := range filled.Shots {
		length := shot.End - shot.Start
		switch {
		case shot.SourceDuration < length:
			if shot.From != 0 || shot.To != shot.SourceDuration || shot.Speed >= 1 {
				t.Errorf("a short video's shot %+v", shot)
			}
		case shot.From < 0 || shot.To > shot.SourceDuration || shot.Speed != 1:
			t.Errorf("shot %+v", shot)
		}
	}
}

// Less than half the film's length of clips is too few (PRD 3.1), known
// before any picture is picked; and so is a film with a slot no picture is
// left for. A starred video with no clip stops it.
func TestTooFewClipsMakeNoFilm(t *testing.T) {
	if err := domain.VenusEnough(fillInput(t, 7)); !errors.Is(err, domain.ErrVenusTooFew) {
		t.Fatalf("7 s for a film of 16: %v", err)
	}
	in := fillInput(t, 30)
	if err := domain.VenusEnough(in); err != nil {
		t.Fatal(err)
	}
	if _, err := domain.VenusFill(in); !errors.Is(err, domain.ErrVenusTooFew) {
		t.Fatalf("2 pictures for 6 slots: %v", err)
	}
	in = fillInput(t, 20, 20, 20, 20)
	in.Starred = []string{"asset:gone"}
	if _, err := domain.VenusFill(in); !errors.Is(err, domain.ErrVenusStarUnavailable) {
		t.Fatalf("a missing star must stop generation, got %v", err)
	}
}

// A beat of no length (two key frames at one instant) is no clip, and none
// is counted for it (round 1, M1).
func TestZeroLengthBeatsAreNoClips(t *testing.T) {
	in := fillInput(t, 20, 20, 20)
	for id, card := range in.Cards {
		card.Times = []float64{0, 10, 10}
		in.Cards[id] = card
		in.Good = append(in.Good, domain.BeatID(id, 3))
	}
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	if filled.Clips != 6 || beatsOf(in) != 9 {
		t.Fatalf("%d clips, %d beats", filled.Clips, beatsOf(in))
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips); err != nil {
		t.Fatal(err)
	}
}

// A video far shorter than a long slot is slowed to fill it, and the shot
// passes the structural check whatever its speed; a video of no known length
// gives no clip (round 1, M2).
func TestAVeryShortVideoFillsALongSlot(t *testing.T) {
	for _, short := range []float64{4.2, 1.7, 0.5, 0.05, 0.003, 0.0016, 0.0004, 0} {
		t.Run(fmt.Sprint(short), func(t *testing.T) {
			// 114 bpm: the verse's slots last 4.21 s.
			in := fillInputAt(t, 114, short, 40, 40, 40)
			in.Picked = [][]string{{"v1-0/1"}}
			filled, err := domain.VenusFill(in)
			if err != nil {
				t.Fatal(err)
			}
			if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips); err != nil {
				t.Fatal(err)
			}
			first := filled.Shots[0]
			switch {
			case short < 0.0005:
				if first.AssetID == "asset:1" || filled.Clips != 6 {
					t.Fatalf("a video of no length gave clips: %+v, %d clips", first, filled.Clips)
				}
			case first.AssetID != "asset:1" || first.Speed >= 1 || first.From != 0:
				t.Fatalf("first shot %+v", first)
			}
		})
	}
	// A slot of 0.07–2.07 s lasts 1.9999999999999998 s in doubles; a video of
	// 1.9996 s rounds up to 2.0 and must not run faster than 1 (round 2, N1).
	t.Run("slot 0.07-2.07, video 1.9996", func(t *testing.T) {
		in := fillInput(t, 1.9996, 0.5)
		in.Music = domain.VenusMusic{Span: domain.VenusSpan{Start: 0, End: 2.07}, Parts: []domain.VenusMusicPart{{Section: domain.VenusVerse,
			Start: 0, End: 2.07, Slots: []domain.VenusMusicSlot{{Start: 0, End: 0.07, Bars: 1}, {Start: 0.07, End: 2.07, Bars: 1}}}}}
		in.Picked = [][]string{{"v2-0/1", "v1-0/1"}}
		filled, err := domain.VenusFill(in)
		if err != nil {
			t.Fatal(err)
		}
		if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips); err != nil {
			t.Fatal(err)
		}
		if second := filled.Shots[1]; second.AssetID != "asset:1" || second.Speed > 1 || second.To != 2 {
			t.Fatalf("second shot %+v", second)
		}
	})
}

// The structural check refuses a shot off its slot.
func TestTheStructuralCheckRefusesAShotOffItsSlot(t *testing.T) {
	in := fillInput(t, 20, 20, 20)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	filled.Shots[1].End += 0.5
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, beatsOf(in)); err == nil {
		t.Fatal("a shot off its slot passed")
	}
}

func TestStarredFilesSplitSlotsWithoutChangingFilmSpan(t *testing.T) {
	for _, last := range []string{"asset:5", "asset:4"} {
		in := fillInput(t, 12, 12, 12, 12, 12)
		in.Music.Parts = in.Music.Parts[:1]
		in.Music.Span.End = in.Music.Span.Start + in.Music.Parts[0].End
		in.Starred = []string{"asset:1", "asset:2", "asset:3", "asset:4", last}
		original := in.Music
		in.Music = original.WithStarSlots(len(in.Starred))
		if original.Slots() != 2 || in.Music.Slots() != 5 || in.Music.Span != original.Span {
			t.Fatalf("wrong slots: %v -> %v", original, in.Music)
		}
		filled, err := domain.VenusFill(in)
		if err != nil {
			t.Fatal(err)
		}
		if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips, in.Starred...); err != nil {
			t.Fatal(err)
		}
		count := map[string]int{}
		for _, shot := range filled.Shots {
			count[shot.AssetID]++
		}
		for _, star := range in.Starred {
			count[star]--
			if count[star] < 0 {
				t.Fatalf("lost %s in %v", star, filled.Shots)
			}
		}
	}
}
