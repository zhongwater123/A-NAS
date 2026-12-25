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
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	inFilm := beatsOfShots(filled.Shots)
	c := domain.NewVenusCandidates(in, filled.Shots, nil)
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
