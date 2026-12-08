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
