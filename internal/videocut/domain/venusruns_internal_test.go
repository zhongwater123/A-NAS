package domain

import (
	"strings"
	"testing"
)

// No more than venusRun shots in a row come from one video once a picture's
// shots are in shooting order, counting the shots before them, and a video's
// own shots keep their order (#837 review, Codex P2). An item is a video's
// letter and a shot number, so a shot played out of order shows.
func TestBreakRunsKeepsAVideoToThreeInARow(t *testing.T) {
	for _, c := range []struct{ before, items, want string }{
		{"", "A1 A2 A3 A4 B1 B2 B3 B4", "A1 A2 A3 B1 A4 B2 B3 B4"},
		{"", "A1 A2 A3 A4 A5 B1", "A1 A2 A3 B1 A4 A5"},
		{"", "A1 A2 A3 B1 B2 B3", "A1 A2 A3 B1 B2 B3"},
		{"A", "A1 A2 A3 B1", "A1 A2 B1 A3"},
		{"A A", "A1 A2 B1 B2", "A1 B1 A2 B2"},
		{"", "A1 A2 A3 A4 A5", "A1 A2 A3 A4 A5"},
		{"B B B", "B1 C1 A1", "C1 B1 A1"},
	} {
		items := strings.Fields(c.items)
		breakRuns(items, strings.Fields(c.before), func(s string) string { return s[:1] })
		if got := strings.Join(items, " "); got != c.want {
			t.Errorf("after %q: %q became %q, want %q", c.before, c.items, got, c.want)
		}
	}
}

func TestSeparatingSourceWindowsKeepsRunsAndReservesStarredFootage(t *testing.T) {
	in := VenusFillInput{Videos: map[string]VenusFillVideo{
		"A": {Duration: 30}, "B": {Duration: 3}, "C": {Duration: 3}, "D": {Duration: 20},
	}, Starred: []string{"C"}}
	var shots []VenusShot
	var slots []VenusMusicSlot
	var clips []venusClip
	byBeat := map[string]venusClip{}
	addClip := func(beat, video string, from float64) {
		c := venusClip{beat: beat, video: video, start: from, end: from + 3, order: len(clips)}
		clips = append(clips, c)
		byBeat[beat] = c
	}
	// The third shot must move. The first alternative would produce four
	// A shots in a row, the second would take the future star's only 3 s.
	addClip("a-spare", "A", 12)
	addClip("c-spare", "C", 0)
	addClip("d-spare", "D", 3)
	for i, video := range []string{"B", "A", "B", "A", "A", "C"} {
		from := float64(0)
		if video == "A" {
			from = float64(i * 2)
		}
		beat := string(rune('a' + i))
		addClip(beat, video, from)
		start := float64(i * 3)
		slots = append(slots, VenusMusicSlot{Start: start, End: start + 3})
		shots = append(shots, VenusShot{Slot: i + 1, Part: 1, Start: start, End: start + 3, Beat: beat,
			AssetID: video, From: from, To: from + 3, Speed: 1, SourceDuration: in.Videos[video].Duration})
	}
	in.Music.Parts = []VenusMusicPart{{Slots: slots}}
	in.separateWindows(shots, clips, byBeat, make([]*VenusFillPicture, len(shots)))
	if shots[2].AssetID != "D" || shots[5].AssetID != "C" || shots[5].From != 0 {
		t.Fatalf("replacement lost run or star: %+v", shots)
	}
}

func TestSeparatingSourceWindowsReservesLaterShots(t *testing.T) {
	// A short collided window can move to 6–8. Moving it to 2–4 first
	// would collide with the already valid 2–6 window later in the film.
	shots := []VenusShot{
		{Slot: 1, AssetID: "A", Beat: "a1", From: 0, To: 2, SourceDuration: 8},
		{Slot: 2, AssetID: "A", Beat: "a2", From: 0, To: 2, SourceDuration: 8},
		{Slot: 3, AssetID: "A", Beat: "a3", From: 2, To: 6, SourceDuration: 8},
	}
	byBeat := map[string]venusClip{
		"a1": {beat: "a1", video: "A", start: 0, end: 2},
		"a2": {beat: "a2", video: "A", start: 0, end: 4},
		"a3": {beat: "a3", video: "A", start: 2, end: 6},
	}
	var in VenusFillInput
	in.separateWindows(shots, nil, byBeat, make([]*VenusFillPicture, len(shots)))
	if shots[1].From != 6 || shots[1].To != 8 || shots[2].From != 2 || shots[2].To != 6 {
		t.Fatalf("the collision consumed a reserved window: %+v", shots)
	}
}

func TestSeparatingSourceWindowsCanMoveALaterReservationToAvoidRepeats(t *testing.T) {
	in := VenusFillInput{
		Videos: map[string]VenusFillVideo{"A": {Duration: 10}, "B": {Duration: 8}},
		Music: VenusMusic{Parts: []VenusMusicPart{{Slots: []VenusMusicSlot{
			{Start: 0, End: 3}, {Start: 3, End: 8}, {Start: 8, End: 11}, {Start: 11, End: 15},
		}}}},
	}
	clips := []venusClip{
		{beat: "a1", video: "A", start: 0, end: 3},
		{beat: "a2", video: "A", start: 2, end: 8},
		{beat: "a3", video: "A", start: 7, end: 10},
		{beat: "b1", video: "B", start: 0, end: 4},
		{beat: "b2", video: "B", start: 4, end: 8},
	}
	byBeat := map[string]venusClip{}
	for _, clip := range clips {
		byBeat[clip.beat] = clip
	}
	shots := []VenusShot{in.shot(0, 0, clips[0]), in.shot(0, 1, clips[1]), in.shot(0, 2, clips[2]), in.shot(0, 3, clips[4])}
	shots[1].From, shots[1].To = 2, 7
	in.separateWindows(shots, clips, byBeat, make([]*VenusFillPicture, len(shots)))
	if repeatedShotCount(shots) != 0 || shots[1].From != 3 || shots[1].To != 8 || shots[2].AssetID != "B" {
		t.Fatalf("the later reservation prevented a clean assignment: %+v", shots)
	}
}

func TestRepeatedShotCountCountsBothSidesOnce(t *testing.T) {
	chain := []VenusShot{
		{AssetID: "A", From: 0, To: 2},
		{AssetID: "A", From: 1, To: 3},
		{AssetID: "A", From: 2, To: 4},
	}
	shared := []VenusShot{
		{AssetID: "A", From: 0, To: 1},
		{AssetID: "A", From: 1, To: 2},
		{AssetID: "A", From: 2, To: 3},
		{AssetID: "B", From: 0, To: 3},
		{AssetID: "A", From: 3, To: 4},
		{AssetID: "A", From: 0.5, To: 2.5},
	}
	if count := repeatedShotCount(chain); count != 3 {
		t.Fatalf("overlap chain: got %d shots, want 3", count)
	}
	if count := repeatedShotCount(shared); count != 4 {
		t.Fatalf("shared overlap: got %d shots, want 4", count)
	}
}

func TestSeparatingSourceWindowsPacksFragmentedFootage(t *testing.T) {
	shots := []VenusShot{
		{Slot: 1, AssetID: "A", Beat: "a1", From: 1, To: 3, SourceDuration: 8},
		{Slot: 2, AssetID: "A", Beat: "a2", From: 2, To: 6, SourceDuration: 8},
		{Slot: 3, AssetID: "A", Beat: "a3", From: 5, To: 7, SourceDuration: 8},
	}
	var in VenusFillInput
	in.separateWindows(shots, nil, nil, make([]*VenusFillPicture, len(shots)))
	if shots[0].From != 0 || shots[1].From != 2 || shots[2].From != 6 || shots[2].To != 8 {
		t.Fatalf("windows did not fit on the available source: %+v", shots)
	}
}

func TestSeparatingSourceWindowsCanMoveAnExtraStarredShotToAPackedSource(t *testing.T) {
	in := VenusFillInput{
		Starred: []string{"A"},
		Videos:  map[string]VenusFillVideo{"A": {Duration: 8}, "B": {Duration: 6}},
		Music: VenusMusic{Parts: []VenusMusicPart{{Slots: []VenusMusicSlot{
			{Start: 0, End: 6}, {Start: 6, End: 9}, {Start: 9, End: 12},
		}}}},
	}
	clips := []venusClip{
		{beat: "a1", video: "A", start: 0, end: 6},
		{beat: "a2", video: "A", start: 6, end: 8},
		{beat: "b1", video: "B", start: 0, end: 4},
		{beat: "b2", video: "B", start: 4, end: 6},
	}
	byBeat := map[string]venusClip{}
	for _, clip := range clips {
		byBeat[clip.beat] = clip
	}
	shots := []VenusShot{in.shot(0, 0, clips[0]), in.shot(0, 1, clips[2]), in.shot(0, 2, clips[1])}
	in.separateWindows(shots, clips, byBeat, make([]*VenusFillPicture, len(shots)))
	if shots[0].AssetID != "A" || shots[1].From != 0 || shots[2].Beat != "b2" || shots[2].From != 3 {
		t.Fatalf("the target source was not packed while keeping the star: %+v", shots)
	}
}

func TestPackingCandidatesMakesRoomForAnotherDistinctChoice(t *testing.T) {
	shot := VenusShot{AssetID: "A", From: 3, To: 7, SourceDuration: 12}
	film := []VenusShot{{AssetID: "A", From: 8, To: 12}}
	choices := []VenusShot{
		{AssetID: "A", From: 1, To: 5, SourceDuration: 12},
		{AssetID: "B", From: 1, To: 5, SourceDuration: 8},
		{AssetID: "A", From: 4, To: 8, SourceDuration: 12},
	}
	added, ok := packCandidateWindows(shot, film, choices)
	if !ok || added.From != 4 || added.To != 8 || choices[0].From != 0 || choices[1].From != 1 || choices[2].From != 2 {
		t.Fatalf("alternate = %+v, %t; earlier choices %+v", added, ok, choices)
	}
}

func TestPackingCandidatesKeepsExistingStartsWhenAnotherFits(t *testing.T) {
	shot := VenusShot{AssetID: "A", From: 3, To: 7, SourceDuration: 10}
	choices := []VenusShot{
		{AssetID: "A", From: 1, To: 5, SourceDuration: 10},
		{AssetID: "A", From: 6, To: 10, SourceDuration: 10},
	}
	added, ok := packCandidateWindows(shot, nil, choices)
	if !ok || added.From != 3 || added.To != 7 || choices[0].From != 1 || choices[1].From != 6 {
		t.Fatalf("alternate = %+v, %t; earlier choices %+v", added, ok, choices)
	}
}
