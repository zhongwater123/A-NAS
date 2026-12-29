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

// Each slot keeps eight candidates, none in the film and none twice, each
// its window taken as filling takes one (决策 5).
func TestEachSlotKeepsEightCandidatesNotInTheFilm(t *testing.T) {
	// 6 slots from 12 videos of 20 s, 24 beats.
	in := fillInput(t, slices.Repeat([]float64{20}, 12)...)
	shots, err := domain.VenusFill(pickRest(in))
	if err != nil {
		t.Fatal(err)
	}
	inFilm := beatsOfShots(shots)
	c := domain.NewVenusCandidates(in, shots, nil)
	for n, shot := range shots {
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
	if got := c.For(len(shots)); len(got) != 0 {
		t.Fatalf("past the film: %v", got)
	}
}

func TestAMeanIsOfWholeVectors(t *testing.T) {
	if mean := domain.VenusMean([]float32{1, 2, 3, 4}, 2); !slices.Equal(mean, []float32{2, 3}) {
		t.Fatalf("mean %v", mean)
	}
	if domain.VenusMean(nil, 2) != nil || domain.VenusMean([]float32{1, 2, 3}, 2) != nil {
		t.Fatal("a mean of nothing")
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

// A film that plays every beat still offers what its videos have left, so
// that a shot can be replaced or removed; without any left it offers none.
func TestAFilmOfEveryBeatOffersWhatIsNotPlayed(t *testing.T) {
	film := func(seconds ...float64) (domain.VenusTimeline, []domain.VenusShot) {
		in := fillInput(t, seconds...) // 6 slots, 6 beats
		shots, err := domain.VenusFill(pickRest(in))
		if err != nil {
			t.Fatal(err)
		}
		c := domain.NewVenusCandidates(in, shots, nil)
		lists := make([][]domain.VenusShot, len(shots))
		for n := range shots {
			lists[n] = c.For(n)
		}
		timeline := domain.VenusTimelineWith(in.Music, shots, lists)
		timeline.KeepCentre(in)
		return timeline, shots
	}
	timeline, shots := film(100, 100, 100)
	for n, list := range timeline.Candidates {
		if len(list) != 5 {
			t.Fatalf("slot %d: %d candidates, want one of each other beat", n+1, len(list))
		}
		for i, c := range list {
			if c.Beat == shots[n].Beat || c.Around == nil || *c.Around < c.From || *c.Around > c.To ||
				slices.ContainsFunc(append(slices.Clone(shots), list[:i]...), func(s domain.VenusShot) bool { return overlap(c, s) }) {
				t.Errorf("slot %d is offered %+v", n+1, c)
			}
		}
		slot, first := n+1, list[0]
		for _, edit := range []domain.VenusEdit{{Kind: domain.VenusRemove, Slot: slot}, {Kind: domain.VenusReplace, Slot: slot, Beat: first.Beat}} {
			edited, err := timeline.Edit(edit, domain.VenusSources{})
			if err != nil {
				t.Fatalf("%s of slot %d: %v", edit.Kind, slot, err)
			}
			if got := edited.Timeline.Shots[n]; got.AssetID != first.AssetID || got.From != first.From || got.To != first.To {
				t.Errorf("%s of slot %d plays %+v, want %+v", edit.Kind, slot, got, first)
			}
		}
	}
	// Three videos of 5.4 s, which the film's 16 s all but fill.
	timeline, _ = film(5.4, 5.4, 5.4)
	for n, list := range timeline.Candidates {
		if len(list) != 0 {
			t.Errorf("slot %d is offered %+v", n+1, list)
		}
	}
}

// Where few pictures are left the slots are offered the same ones: with those
// used up, every other shot can still be removed.
func TestEveryShotCanBeRemovedWhenFewPicturesAreLeft(t *testing.T) {
	for videos := 3; videos <= 8; videos++ { // two beats each, for 6 slots
		in := fillInput(t, slices.Repeat([]float64{100}, videos)...)
		shots, err := domain.VenusFill(pickRest(in))
		if err != nil {
			t.Fatal(err)
		}
		c := domain.NewVenusCandidates(in, shots, nil)
		lists := make([][]domain.VenusShot, len(shots))
		for n := range shots {
			lists[n] = c.For(n)
			// The pictures left first, those of the film after them.
			for i, beat := range beatsOfShots(lists[n]) {
				if left := !slices.Contains(beatsOfShots(shots), beat); left != (i < min(2*videos-len(shots), domain.VenusCandidatesKept)) {
					t.Errorf("%d videos: slot %d is offered %v", videos, n+1, beatsOfShots(lists[n]))
				}
			}
		}
		timeline := domain.VenusTimelineWith(in.Music, shots, lists)
		timeline.KeepCentre(in)
		for n := range shots {
			edited, err := timeline.Edit(domain.VenusEdit{Kind: domain.VenusRemove, Slot: n + 1}, domain.VenusSources{})
			if err != nil {
				t.Errorf("%d videos: removing shot %d: %v", videos, n+1, err)
				continue
			}
			timeline = edited.Timeline
		}
		for i, a := range timeline.Shots {
			for _, b := range timeline.Shots[:i] {
				if overlap(a, b) {
					t.Errorf("%d videos: %+v and %+v play the same footage", videos, a, b)
				}
			}
		}
	}
}
