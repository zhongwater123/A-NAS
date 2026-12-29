package domain_test

import (
	"fmt"
	"math"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// spans are lengths as "length from-to: slots".
func spans(lengths []domain.VenusLengthMusic) string {
	var out []string
	for _, l := range lengths {
		out = append(out, fmt.Sprintf("%s %g-%g: %d", l.Length, l.Music.Span.Start, l.Music.Span.End, l.Music.Slots()))
	}
	return strings.Join(out, " | ")
}

func TestASongsThreeLengths(t *testing.T) {
	// 120 bpm: a bar is 2 seconds, or the bpm named.
	for name, test := range map[string]struct {
		bpm      float64
		sections []any
		want     string
	}{
		"a verse, a chorus with the bars nearest 45 s, both whole": {120,
			[]any{"intro", 4, "verse", 8, "verse", 8, "chorus", 12, "chorus", 4, "outro", 4},
			"short 8-24: 8 | middle 18-64: 23 | full 8-72: 32"},
		"a verse over 30 s stops on the last bar line within": {110,
			[]any{"verse", 20, "chorus", 8, "outro", 2}, ""},
		"a verse under 15 s goes on until 15": {120,
			[]any{"intro", 2, "verse", 4, "inst", 10, "chorus", 14, "outro", 2},
			"short 4-20: 8 | middle 14-60: 23 | full 4-60: 28"},
		"a long chorus still takes four bars before it": {120,
			[]any{"verse", 16, "chorus", 30, "outro", 2},
			"short 0-30: 15 | middle 24-92: 34 | full 0-92: 46"},
		"no verse: what comes before the chorus": {120,
			[]any{"intro", 10, "chorus", 20, "outro", 2},
			"short 0-20: 10 | middle 12-60: 24 | full 0-60: 30"},
		"no verse and under 15 s before the chorus: from the chorus": {120,
			[]any{"intro", 4, "chorus", 24, "outro", 2},
			"short 8-38: 15 | middle 0-56: 28"},
		"no chorus: the bar lines nearest 20, 45 and 60 s": {120,
			[]any{"intro", 10, "inst", 40},
			"short 0-20: 10 | middle 0-44: 22 | full 0-60: 30"},
		"a short verse and chorus leave no middle of their own": {120,
			[]any{"intro", 8, "verse", 8, "chorus", 8, "outro", 2},
			"short 16-32: 8 | middle 16-48: 16"},
		"a song too short for more than one": {120,
			[]any{"verse", 3, "chorus", 3, "outro", 1}, "short 0-12: 6"},
		"a chorus first": {120,
			[]any{"chorus", 6, "verse", 8, "outro", 1}, "short 0-16: 8"},
		"a film no longer than 150 s": {120,
			[]any{"verse", 40, "chorus", 40, "outro", 2},
			"short 0-30: 15 | middle 72-160: 44 | full 0-148: 74"},
	} {
		t.Run(name, func(t *testing.T) {
			structure, _ := bars(test.bpm, test.sections...)
			if test.bpm == 110 { // times allin1 gives to the hundredth
				structure = hundredths(structure)
			}
			lengths := domain.VenusLengths(structure)
			if got := spans(lengths); test.want != "" && got != test.want {
				t.Fatalf("lengths\n%s\nwant\n%s", got, test.want)
			}
			last := 0.0
			for _, l := range lengths {
				covers(t, l.Music, structure)
				if !domain.OnBeat(structure.Downbeats, l.Music.Span.Start) || l.Seconds() <= last {
					t.Fatalf("%s: %+v after %g s", l.Length, l.Music.Span, last)
				}
				last = l.Seconds()
			}
			if test.bpm == 110 && (lengths[0].Seconds() > 30 || lengths[0].Seconds() < 27.8) {
				t.Fatalf("the short one lasts %g s", lengths[0].Seconds())
			}
		})
	}
	if got := domain.VenusLengths(videocutcompute.Structure{Beats: []float64{1, 2}}); len(got) != 0 {
		t.Fatalf("a song without downbeats: %+v", got)
	}
}

func hundredths(structure videocutcompute.Structure) videocutcompute.Structure {
	round := func(t float64) float64 { return math.Round(t*100) / 100 }
	for i := range structure.Beats {
		structure.Beats[i] = round(structure.Beats[i])
	}
	for i := range structure.Downbeats {
		structure.Downbeats[i] = round(structure.Downbeats[i])
	}
	for i := range structure.Segments {
		structure.Segments[i].Start, structure.Segments[i].End = round(structure.Segments[i].Start), round(structure.Segments[i].End)
	}
	return structure
}

// allin1 can call a song's first moments a verse, before its first downbeat:
// the first verse is the one that has bars.
func TestAVerseOfNoBarIsNotTheFirst(t *testing.T) {
	structure, _ := bars(120, "verse", 1, "inst", 6, "verse", 9, "chorus", 14, "outro", 2)
	structure.Segments[0].End = 0.4
	structure.Segments[1].Start = 0.4
	if got, want := spans(domain.VenusLengths(structure)[:1]), "short 14-32: 9"; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

// A gap in the downbeats from 15 to 30 seconds: the short one goes on to
// the bar line after rather than stop under 15.
func TestAGapInTheDownbeatsDoesNotCutTheShortOneUnderFifteenSeconds(t *testing.T) {
	structure, _ := bars(120, "verse", 24, "chorus", 8, "outro", 1)
	var kept []float64
	for _, at := range structure.Downbeats {
		if at <= 10 || at >= 34 {
			kept = append(kept, at)
		}
	}
	structure.Downbeats = kept
	short := domain.VenusLengths(structure)[0]
	if short.Length != domain.VenusShort || short.Seconds() != 34 {
		t.Fatalf("short %+v", short.Music.Span)
	}
	exportable(t, short.Music)
}

func TestTheRecommendedLengthFollowsTheVideosChosen(t *testing.T) {
	const minutes = 60.0
	for _, test := range []struct {
		clips   int
		seconds float64
		want    domain.VenusLength
	}{
		{0, 0, domain.VenusShort},
		{29, 60 * minutes, domain.VenusShort},
		{30, 20 * minutes, domain.VenusMiddle},
		{30, 20*minutes - 0.1, domain.VenusShort},
		{120, 60 * minutes, domain.VenusMiddle},
		{121, 20 * minutes, domain.VenusFull},
		{200, 19 * minutes, domain.VenusShort},
		{150, math.NaN(), domain.VenusShort},
	} {
		if got := domain.VenusRecommendedLength(test.clips, test.seconds); got != test.want {
			t.Errorf("%d videos of %g s: %s, want %s", test.clips, test.seconds, got, test.want)
		}
	}
}

func TestALengthTheSongHasNotIsTheLongestShorterOne(t *testing.T) {
	structure, _ := bars(120, "intro", 8, "verse", 8, "chorus", 8, "outro", 2)
	lengths := domain.VenusLengths(structure) // short and middle
	for wanted, want := range map[domain.VenusLength]domain.VenusLength{
		domain.VenusShort: domain.VenusShort, domain.VenusMiddle: domain.VenusMiddle, domain.VenusFull: domain.VenusMiddle} {
		if got, ok := domain.VenusLengthFor(lengths, wanted); !ok || got.Length != want {
			t.Errorf("%s is %s %v, want %s", wanted, got.Length, ok, want)
		}
	}
	if _, ok := domain.VenusLengthFor(nil, domain.VenusShort); ok {
		t.Error("a song that cannot be used has a length")
	}
}

func TestTheLengthIsTheOneThePicturesCanFill(t *testing.T) {
	// 2-second bars: short 8 slots (16 s), middle 23, full 32.
	structure, _ := bars(120, "intro", 4, "verse", 8, "verse", 8, "chorus", 12, "chorus", 4, "outro", 4)
	lengths := domain.VenusLengths(structure)
	for name, test := range map[string]struct {
		wanted             domain.VenusLength
		good, spare, stars int
		length             domain.VenusLength
		slots, spares      int
		seconds            float64
		shortened          bool
	}{
		"enough":                              {domain.VenusFull, 32, 0, 0, domain.VenusFull, 32, 0, 64, false},
		"one short, as 品杰 had":                {domain.VenusFull, 29, 50, 0, domain.VenusMiddle, 23, 0, 46, true},
		"two lengths down":                    {domain.VenusFull, 22, 50, 0, domain.VenusShort, 8, 0, 16, true},
		"never longer than asked":             {domain.VenusShort, 100, 50, 0, domain.VenusShort, 8, 0, 16, false},
		"the shortest, 15 s made up by spare": {domain.VenusShort, 5, 50, 0, domain.VenusShort, 8, 3, 16, false},
		"asked for more, then made up":        {domain.VenusMiddle, 5, 50, 0, domain.VenusShort, 8, 3, 16, true},
		"spare run out too: a bar a picture":  {domain.VenusShort, 4, 2, 0, domain.VenusShort, 6, 2, 12, true},
		"no good picture at all":              {domain.VenusShort, 0, 3, 0, domain.VenusShort, 3, 3, 6, true},
		"no picture":                          {domain.VenusShort, 0, 0, 0, domain.VenusShort, 0, 0, 0, true},
		"more stars than there are pictures":  {domain.VenusShort, 1, 1, 5, domain.VenusShort, 2, 1, 4, true},
	} {
		t.Run(name, func(t *testing.T) {
			fitted := domain.VenusFit(lengths, test.wanted, test.good, test.spare, test.stars)
			if fitted.Length != test.length || fitted.Music.Slots() != test.slots || fitted.Spare != test.spares ||
				fitted.Shortened != test.shortened || math.Abs(fitted.Music.Span.Seconds()-test.seconds) > 0.005 {
				t.Fatalf("%s, %d slots of %+v, spare %d, shortened %v", fitted.Length, fitted.Music.Slots(), fitted.Music.Span, fitted.Spare, fitted.Shortened)
			}
			if test.slots > 0 {
				covers(t, fitted.Music, structure)
			}
			for _, beat := range fitted.Music.Beats {
				if beat > test.seconds+0.005 {
					t.Fatalf("a beat at %g s of %g", beat, test.seconds)
				}
			}
		})
	}
	if got := domain.VenusFit(nil, domain.VenusFull, 9, 9, 0); got.Length != "" || got.Music.Slots() != 0 {
		t.Fatalf("no length: %+v", got)
	}
	// What was worked out before is not written over.
	if got := spans(lengths); got != "short 8-24: 8 | middle 18-64: 23 | full 8-72: 32" {
		t.Fatalf("the lengths changed: %s", got)
	}
}

// The shortest one longer than 15 seconds is cut to as many bars as there
// are good pictures, over its parts, before any that was not kept is used.
func TestTheShortestLengthIsCutBeforeASparePictureIsUsed(t *testing.T) {
	// The first verse is under 15 seconds, so that the short one, 28
	// seconds, is of two parts: with no verse, the intro and the inst.
	structure, _ := bars(120, "intro", 5, "inst", 9, "chorus", 16, "outro", 2)
	lengths := domain.VenusLengths(structure)
	if got := spans(lengths[:1]); got != "short 0-28: 14" {
		t.Fatalf("short is %s", got)
	}
	fitted := domain.VenusFit(lengths, domain.VenusShort, 10, 50, 0)
	if got := layout(fitted.Music); got != "intro 0-10: 1 1 1 1 1 | verse 10-20: 1 1 1 1 1" || !fitted.Shortened || fitted.Spare != 0 {
		t.Fatalf("%s, shortened %v, spare %d", got, fitted.Shortened, fitted.Spare)
	}
	covers(t, fitted.Music, structure)
	// Under 15 seconds of good pictures: 8 bars, 3 of them made up.
	if fitted = domain.VenusFit(lengths, domain.VenusShort, 5, 50, 0); fitted.Music.Slots() != 8 || fitted.Spare != 3 || !fitted.Shortened {
		t.Fatalf("%d slots, spare %d", fitted.Music.Slots(), fitted.Spare)
	}
}

// Every starred video takes a shot: a slow song's few bars are kept for
// them, and cut in two when there are still too few.
func TestStarredVideosTakeMoreSlots(t *testing.T) {
	// 40 bpm: a bar is 6 seconds; the short one is 4 bars, 24 seconds.
	structure, _ := bars(40, "verse", 4, "chorus", 8, "outro", 1)
	lengths := domain.VenusLengths(structure)
	if got := spans(lengths[:1]); got != "short 0-24: 4" {
		t.Fatalf("short is %s", got)
	}
	// Good pictures for five shots: the four bars are cut to five slots.
	fitted := domain.VenusFit(lengths, domain.VenusShort, 5, 9, 5)
	if fitted.Music.Slots() != 5 || fitted.Spare != 0 || fitted.Shortened || fitted.Music.Span.Seconds() != 24 {
		t.Fatalf("%d slots of %+v, spare %d", fitted.Music.Slots(), fitted.Music.Span, fitted.Spare)
	}
	// Three good ones would do for 18 seconds; four starred keep all four bars.
	if fitted = domain.VenusFit(lengths, domain.VenusShort, 3, 9, 4); fitted.Music.Slots() != 4 || fitted.Spare != 1 || fitted.Shortened {
		t.Fatalf("%d slots, spare %d, shortened %v", fitted.Music.Slots(), fitted.Spare, fitted.Shortened)
	}
	if fitted = domain.VenusFit(lengths, domain.VenusShort, 3, 9, 0); fitted.Music.Slots() != 3 || fitted.Spare != 0 || !fitted.Shortened {
		t.Fatalf("%d slots, spare %d, shortened %v", fitted.Music.Slots(), fitted.Spare, fitted.Shortened)
	}
	exportable(t, fitted.Music)
}
