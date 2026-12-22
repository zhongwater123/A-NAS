package domain_test

import (
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func beatsOfShots(shots []domain.VenusShot) []string {
	out := make([]string, len(shots))
	for i, s := range shots {
		out[i] = s.Beat
	}
	return out
}

// candidatesInput is a film of 6 slots from 12 videos of 20 s (24 beats),
// one picture over the first two slots, its planning listing v1's beats and
// asking for "海".
func candidatesInput(t *testing.T) domain.VenusFillInput {
	t.Helper()
	seconds := make([]float64, 12)
	for i := range seconds {
		seconds[i] = 20
	}
	in := fillInput(t, seconds...)
	slots := in.Music.Parts[0].Slots
	in.Pictures = [][]domain.VenusFillPicture{{{Beats: []string{"v1-0/1"}, Query: "海",
		Slots: [][2]float64{{slots[0].Start, slots[0].End}, {slots[1].Start, slots[1].End}}}}}
	return in
}

// Each slot keeps eight candidates, none in the film and none twice, each
// its window taken as filling takes one (决策 5).
func TestEachSlotKeepsEightCandidatesNotInTheFilm(t *testing.T) {
	in := candidatesInput(t)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	inFilm := beatsOfShots(filled.Shots)
	c := domain.NewVenusCandidates(in, filled.Shots, domain.VenusFound{})
	for n, shot := range filled.Shots {
		list := c.For(n)
		if len(list) != domain.VenusCandidatesKept {
			t.Fatalf("slot %d: %d candidates", n+1, len(list))
		}
		seen := map[string]bool{}
		for _, cand := range list {
			if slices.Contains(inFilm, cand.Beat) || seen[cand.Beat] {
				t.Fatalf("slot %d: %s in the film or twice: %v", n+1, cand.Beat, beatsOfShots(list))
			}
			seen[cand.Beat] = true
			if cand.Slot != shot.Slot || cand.Part != shot.Part || cand.Start != shot.Start || cand.End != shot.End ||
				cand.To-cand.From != shot.End-shot.Start || cand.Speed != 1 || cand.SourceDuration != 20 {
				t.Fatalf("slot %d: candidate %+v for shot %+v", n+1, cand, shot)
			}
		}
	}
	if got := c.For(len(filled.Shots)); len(got) != 0 {
		t.Fatalf("past the film: %v", got)
	}
}

// The sources in turn: the picture's own clips not used, what its query
// found, the clips most like the shot's, then the catalog nearest it; those
// of another orientation after the rest.
func TestCandidatesComeFromTheirSourcesInTurn(t *testing.T) {
	in := candidatesInput(t)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	inFilm := beatsOfShots(filled.Shots)
	// v12-0/2 alone looks like the first shot's beat; the query found
	// v11-0/1 then v10-0/2.
	means := map[string][]float32{}
	for _, b := range domain.VenusBeats(in) {
		means[b.Beat] = []float32{0, 1}
	}
	means[filled.Shots[0].Beat] = []float32{1, 0}
	means["v12-0/2"] = []float32{1, 0.1}
	found := domain.VenusFound{Searched: map[string][]string{"海": {"v11-0/1", "v10-0/2", "unknown/1"}}, Means: means}
	list := beatsOfShots(domain.NewVenusCandidates(in, filled.Shots, found).For(0))
	var want []string
	for _, beat := range []string{"v1-0/1", "v1-0/2"} {
		if !slices.Contains(inFilm, beat) {
			want = append(want, beat)
		}
	}
	for _, beat := range []string{"v11-0/1", "v10-0/2", "v12-0/2"} {
		if !slices.Contains(inFilm, beat) {
			want = append(want, beat)
		}
	}
	if len(list) < len(want) || !slices.Equal(list[:len(want)], want) {
		t.Fatalf("candidates %v, want first %v (in the film: %v)", list, want, inFilm)
	}

	// A portrait video goes after the others, though its query found it
	// first.
	in.Videos["asset:11"] = domain.VenusFillVideo{Duration: 20, Width: 1080, Height: 1920, TakenAt: in.Videos["asset:11"].TakenAt}
	filled, err = domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	cands := domain.NewVenusCandidates(in, filled.Shots, found).For(0)
	for i, cand := range cands {
		if cand.Fitted && i+1 < len(cands) && !cands[i+1].Fitted {
			t.Fatalf("a fitted candidate before one that is not: %v", beatsOfShots(cands))
		}
	}
}

// A beat scores its best window beneath it; windows of no beat are none.
func TestSearchHitsScoreTheBeatsBeneathThem(t *testing.T) {
	in := fillInput(t, 20, 20)
	got := domain.VenusHitBeats(in, []domain.VenusWindowHit{
		{Video: "asset:1", Start: 0, End: 2, Score: 0.3},
		{Video: "asset:2", Start: 12, End: 14, Score: 0.9},
		{Video: "asset:1", Start: 8, End: 12, Score: 0.5},
		{Video: "asset:9", Start: 0, End: 2, Score: 1},
	})
	// asset:1's 8–12 s window lies beneath both its beats (0–10, 10–20).
	if want := []string{"v2-0/2", "v1-0/1", "v1-0/2"}; !slices.Equal(got, want) {
		t.Fatalf("beats %v, want %v", got, want)
	}
	if mean := domain.VenusMean([]float32{1, 2, 3, 4}, 2); !slices.Equal(mean, []float32{2, 3}) {
		t.Fatalf("mean %v", mean)
	}
	if domain.VenusMean(nil, 2) != nil || domain.VenusMean([]float32{1, 2, 3}, 2) != nil {
		t.Fatal("a mean of nothing")
	}
}

// A film with exactly one selected beat for each of its six slots can
// still offer unused footage from each long catalog beat. The edit API
// must accept the very windows it offered and keep blocking overlaps as
// edits change the saved timeline.
func TestCandidatesFromUnusedFootageOfSelectedBeats(t *testing.T) {
	in := fillInput(t, 40, 40, 40)
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	c := domain.NewVenusCandidates(in, filled.Shots, domain.VenusFound{})
	lists := make([][]domain.VenusShot, len(filled.Shots))
	for i := range lists {
		lists[i] = c.For(i)
		if len(lists[i]) != 6 {
			t.Fatalf("slot %d: %d genuine candidates for six long selected beats", i+1, len(lists[i]))
		}
		for _, candidate := range lists[i] {
			for _, played := range filled.Shots {
				if candidate.AssetID == played.AssetID && candidate.From < played.To && played.From < candidate.To {
					t.Fatalf("candidate %+v overlaps %+v", candidate, played)
				}
			}
		}
	}
	timeline := domain.VenusTimelineWith(in.Music, filled.Shots, lists)
	answer, err := timeline.CandidatesAnswer(1, false)
	if err != nil || len(answer.Items) != 6 {
		t.Fatalf("offered %+v, err %v", answer, err)
	}
	first := answer.Items[0]
	for _, edit := range []domain.VenusEdit{{Kind: domain.VenusReplace, Slot: 1, Beat: first.Beat}, {Kind: domain.VenusRemove, Slot: 1}} {
		edited, err := timeline.Edit(edit, domain.VenusSources{})
		if err != nil {
			t.Fatal(err)
		}
		shot := edited.Timeline.Shots[0]
		if shot.Beat != first.Beat || shot.From != first.From || shot.To != first.To {
			t.Fatalf("offered %+v, edit played %+v", first, shot)
		}
		other, _ := edited.Timeline.VenusCandidates(2)
		for _, next := range other {
			if next.AssetID == shot.AssetID && next.From < shot.To && shot.From < next.To {
				t.Fatalf("stale candidate %+v overlaps the edit %+v", next, shot)
			}
		}
	}
}

func TestLongSlotCandidatesUseFreeSpaceOutsideShortBeats(t *testing.T) {
	in := fillInput(t, 50)
	card := in.Cards[in.Catalog[0]]
	card.End = 7
	card.Times = []float64{0, 1, 2, 3, 4, 5, 6}
	in.Cards[card.ID] = card
	var shots []domain.VenusShot
	for part, music := range in.Music.Parts {
		for _, slot := range music.Slots {
			shots = append(shots, domain.VenusShot{
				Slot: len(shots) + 1, Part: part + 1, Start: slot.Start, End: slot.End,
				AssetID: card.Video, SourceDuration: 50, Beat: domain.BeatID(card.ID, 1),
				From: slot.Start, To: slot.End, Speed: 1,
			})
		}
	}
	list := domain.NewVenusCandidates(in, shots, domain.VenusFound{}).For(0)
	if len(list) < domain.VenusCandidatesOffered {
		t.Fatalf("long slot only received %d candidates: %+v", len(list), list)
	}
	for i, candidate := range list {
		if candidate.From < shots[len(shots)-1].To || candidate.To-candidate.From != shots[0].End-shots[0].Start {
			t.Fatalf("candidate is outside the available footage or has the wrong duration: %+v", candidate)
		}
		for _, other := range list[:i] {
			if candidate.Beat == other.Beat || candidate.From < other.To && other.From < candidate.To {
				t.Fatalf("duplicate candidates: %+v and %+v", candidate, other)
			}
		}
	}
}

func TestRefinementOrder(t *testing.T) {
	film := domain.VenusTimeline{Shots: []domain.VenusShot{{AssetID: "used"}}}
	list := []domain.VenusShot{
		{Beat: "ref"}, {Beat: "slow", Speed: .5}, {Beat: "used", AssetID: "used", Speed: 1},
		{Beat: "fresh", Speed: 1}, {Beat: "other", Speed: 1}, {Beat: "unknown"},
	}
	means := map[string][]float32{
		"ref": {1, 0}, "slow": {1, 0}, "used": {1, 0}, "fresh": {1, .01}, "other": {0, 1},
	}
	got := film.RefinementOrder(list, means)
	if !slices.Equal(got, []string{"fresh", "used", "slow", "other"}) {
		t.Fatalf("order %v", got)
	}
	delete(means, "ref")
	if len(film.RefinementOrder(list, means)) > 0 {
		t.Fatal("ranking without a reference")
	}
}

func TestRefinementFavorsBridgeAndDownranksNeighbour(t *testing.T) {
	film := domain.VenusTimeline{Shots: []domain.VenusShot{{Beat: "left", AssetID: "a"}, {Beat: "ref", Slot: 2}, {Beat: "right", AssetID: "b"}}}
	order := film.RefinementOrder([]domain.VenusShot{film.Shots[1], {Beat: "repeat", AssetID: "b"}, {Beat: "near", AssetID: "c"}, {Beat: "bridge", AssetID: "d"}}, map[string][]float32{
		"ref": {1, 0}, "left": {0, 1}, "right": {0, 1}, "repeat": {1, 1}, "bridge": {1, 1}, "near": {1, 0},
	})
	if !slices.Equal(order, []string{"bridge", "repeat", "near"}) {
		t.Fatalf("context order %v", order)
	}
}
