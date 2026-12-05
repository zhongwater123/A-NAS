package domain_test

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// searchFootage is landscape footage of n videos of 20 s, each one card of
// two beats (0–10, 10–20), in shooting order; portrait ones are named.
func searchFootage(n int, portrait ...int) domain.VenusFillInput {
	in := domain.VenusFillInput{Aspect: domain.VenusLandscape, Cards: map[string]videocutcompute.CatalogCard{}, Videos: map[string]domain.VenusFillVideo{}}
	base := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	for i := 1; i <= n; i++ {
		video, card := fmt.Sprintf("v%d", i), fmt.Sprintf("c%d", i)
		taken := base.Add(time.Duration(i) * time.Hour)
		w, h := 1920, 1080
		if slices.Contains(portrait, i) {
			w, h = h, w
		}
		in.Videos[video] = domain.VenusFillVideo{Duration: 20, Width: w, Height: h, TakenAt: &taken}
		in.Cards[card] = videocutcompute.CatalogCard{ID: card, Video: video, Start: 0, End: 20, Times: []float64{0, 10}}
		in.Catalog = append(in.Catalog, card)
	}
	return in
}

// hit is a 2-second window of video at start.
func hit(video string, start, score float64) domain.VenusWindowHit {
	return domain.VenusWindowHit{Video: video, Start: start, End: start + 2, Score: score}
}

// lows are windows far below any hit, so that the median is low: the
// footage has what the hits found.
func lows(video string, n int) []domain.VenusWindowHit {
	var out []domain.VenusWindowHit
	for k := range n {
		out = append(out, hit(video, float64(k%10)*2, 0.5))
	}
	return out
}

func offeredBeats(items []domain.VenusCandidate) []string {
	out := make([]string, len(items))
	for i, c := range items {
		out[i] = c.Beat
	}
	return out
}

// The relevant beats only, best first, each found at its best window's
// middle and taken around it as long as the selected shot.
func TestASearchOffersTheRelevantBeatsAroundTheirHits(t *testing.T) {
	in := searchFootage(3)
	hits := append(lows("v3", 20),
		hit("v1", 12, 0.70), // c1/2, 0.70: the best
		hit("v1", 14, 0.65), // c1/2 again: its best stays 0.70
		hit("v2", 2, 0.66),  // c2/1, within 0.06 of the best
		hit("v2", 16, 0.62), // c2/2, past 0.06 of the best: not relevant
	)
	got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, Length: 4}, hits)
	if got.None != "" || !slices.Equal(offeredBeats(got.Items), []string{"c1/2", "c2/1"}) {
		t.Fatalf("search = %+v", got)
	}
	first := got.Items[0]
	if first.At == nil || *first.At != 13 || first.From != 11 || first.To != 15 || first.Duration != 4 || first.AssetID != "v1" || first.Fitted || first.TakenAt == nil {
		t.Fatalf("first = %+v at %v", first, first.At)
	}
	// Without a shot selected, as long as the beat itself (10 s), moved
	// inside the video where it meets its start.
	got = domain.VenusSearchHits(domain.VenusSearchInput{In: in}, hits)
	if second := got.Items[1]; *second.At != 3 || second.From != 0 || second.To != 10 {
		t.Fatalf("second without a shot = %+v", second)
	}
}

// Equal scores go in shooting order, another orientation after the rest,
// and at most six are offered.
func TestASearchOrdersTiesByShootingAndFittedLast(t *testing.T) {
	in := searchFootage(8, 1)
	hits := lows("v8", 30)
	for i := 1; i <= 7; i++ {
		hits = append(hits, hit(fmt.Sprintf("v%d", i), 0, 0.8))
	}
	got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, Length: 2}, hits)
	want := []string{"c2/1", "c3/1", "c4/1", "c5/1", "c6/1", "c7/1"}
	if !slices.Equal(offeredBeats(got.Items), want) {
		t.Fatalf("order = %v, want %v", offeredBeats(got.Items), want)
	}
	// With only five landscape ones, the portrait one comes last, fitted.
	got = domain.VenusSearchHits(domain.VenusSearchInput{In: in, Length: 2, InFilm: map[string]bool{"c7/1": true, "c6/1": true}}, hits)
	if beats := offeredBeats(got.Items); !slices.Equal(beats, []string{"c2/1", "c3/1", "c4/1", "c5/1", "c1/1"}) || !got.Items[4].Fitted {
		t.Fatalf("fitted = %v %+v", beats, got.Items[4])
	}
}

// The three ways of finding nothing (决策 10).
func TestASearchSaysWhyItFoundNothing(t *testing.T) {
	in := searchFootage(3)
	// Nothing stands out of the windows answered: not in the footage.
	flat := append(lows("v3", 20), hit("v1", 0, 0.55))
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in}, flat); got.None != domain.VenusFoundNothing || got.Items != nil {
		t.Fatalf("flat = %+v", got)
	}
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in}, nil); got.None != domain.VenusFoundNothing {
		t.Fatalf("no windows = %+v", got)
	}
	// Windows outside the catalog's beats find nothing either.
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in}, append(lows("v3", 20), hit("v9", 0, 0.9))); got.None != domain.VenusFoundNothing {
		t.Fatalf("outside = %+v", got)
	}
	found := append(lows("v3", 20), hit("v1", 0, 0.8), hit("v2", 12, 0.78))
	// All in the film, or deleted from the selected shot: all used.
	used := domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c1/1": true}, Blocked: []string{"c2/2"}}
	if got := domain.VenusSearchHits(used, found); got.None != domain.VenusFoundUsed {
		t.Fatalf("used = %+v", got)
	}
	// Of a video of no known length: too short to take a part of.
	in.Videos["v1"] = domain.VenusFillVideo{Width: 1920, Height: 1080}
	alone := append(lows("v3", 20), hit("v1", 0, 0.8))
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in}, alone); got.None != domain.VenusFoundTooShort {
		t.Fatalf("too short = %+v", got)
	}
	// One used and one too short: used says more.
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c2/2": true}}, found); got.None != domain.VenusFoundUsed {
		t.Fatalf("both = %+v", got)
	}
}

// A window across the boundary of two beats is one beat's, the one its
// middle falls in: the other is not offered with the same frame, nor in
// place of the first when that one is in the film or deleted from the shot
// (review round 1, M1).
func TestAWindowAcrossABoundaryIsOneBeats(t *testing.T) {
	in := searchFootage(3)
	in.Cards["c1"] = videocutcompute.CatalogCard{ID: "c1", Video: "v1", Start: 0, End: 20, Times: []float64{0, 9.3}}
	windows := grid(3)
	hits := append(lows("v3", 20), hit("v1", 8, 0.9)) // 8–10: its middle, 9, is c1/1's
	got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, Windows: windows}, hits)
	if !slices.Equal(offeredBeats(got.Items), []string{"c1/1"}) || *got.Items[0].At != 9 {
		t.Fatalf("across = %+v", got)
	}
	for _, input := range []domain.VenusSearchInput{
		{In: in, Windows: windows, InFilm: map[string]bool{"c1/1": true}},
		{In: in, Windows: windows, Blocked: []string{"c1/1"}, Length: 2},
	} {
		if got := domain.VenusSearchHits(input, hits); got.None != domain.VenusFoundUsed {
			t.Fatalf("c1/1 used: %+v", got)
		}
	}
	// A middle on a boundary is the later beat's.
	on := append(lows("v3", 20), domain.VenusWindowHit{Video: "v1", Start: 8.3, End: 10.3, Score: 0.9})
	if got := domain.VenusSearchHits(domain.VenusSearchInput{In: in}, on); !slices.Equal(offeredBeats(got.Items), []string{"c1/2"}) || *got.Items[0].At != 9.3 {
		t.Fatalf("on the boundary = %+v", got)
	}
}

// A beat too short for any of its video's windows' middles borrows the
// window nearest its middle, the earlier on a tie, its frame kept inside it
// (as agent-demo's vectors.py). A beat long enough borrows nothing: one whose
// own windows were not answered is not found, though a window over it was.
func TestAShortBeatBorrowsItsVideosNearestWindow(t *testing.T) {
	in := searchFootage(3)
	in.Cards["c1"] = videocutcompute.CatalogCard{ID: "c1", Video: "v1", Start: 0, End: 20, Times: []float64{0, 9.5, 10.5}}
	windows := grid(3)
	hits := append(lows("v3", 20), hit("v1", 8, 0.85), hit("v1", 10, 0.9))
	got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, Windows: windows}, hits)
	// c1/2 (9.5–10.5) holds no window's middle; 8–10 and 10–12 are as near
	// its middle, and the earlier is borrowed, its frame 9 kept to 9.5.
	if beats := offeredBeats(got.Items); !slices.Equal(beats, []string{"c1/3", "c1/1", "c1/2"}) {
		t.Fatalf("beats = %v", beats)
	}
	if at := []float64{*got.Items[0].At, *got.Items[1].At, *got.Items[2].At}; !slices.Equal(at, []float64{11, 9, 9.5}) {
		t.Fatalf("at = %v", at)
	}
	// Its nearest window not answered, it is not found.
	only := append(lows("v3", 20), hit("v1", 10, 0.9))
	if beats := offeredBeats(domain.VenusSearchHits(domain.VenusSearchInput{In: in, Windows: windows}, only).Items); !slices.Equal(beats, []string{"c1/3"}) {
		t.Fatalf("not answered = %v", beats)
	}
	// c2/2 (5–5.6) holds the middle of 4–6, which was not answered: the
	// window 16–18 is c2/3's alone.
	in.Cards["c2"] = videocutcompute.CatalogCard{ID: "c2", Video: "v2", Start: 0, End: 20, Times: []float64{0, 5, 5.6}}
	far := append(lows("v3", 20), hit("v2", 16, 0.9))
	if beats := offeredBeats(domain.VenusSearchHits(domain.VenusSearchInput{In: in, Windows: windows}, far).Items); !slices.Equal(beats, []string{"c2/3"}) {
		t.Fatalf("far = %v", beats)
	}
}

// grid is every window of n videos of 20 s, 2 s each, as the library cuts
// them.
func grid(n int) map[string][][2]float64 {
	out := map[string][][2]float64{}
	for i := 1; i <= n; i++ {
		for k := range 10 {
			out[fmt.Sprintf("v%d", i)] = append(out[fmt.Sprintf("v%d", i)], [2]float64{float64(2 * k), float64(2*k + 2)})
		}
	}
	return out
}

// A video shorter than the selected shot is offered whole, to be slowed
// (PRD 3.1: no bound on slowing).
func TestASearchOffersAShortVideoWhole(t *testing.T) {
	in := searchFootage(2)
	in.Videos["v1"] = domain.VenusFillVideo{Duration: 1.2, Width: 1920, Height: 1080}
	in.Cards["c1"] = videocutcompute.CatalogCard{ID: "c1", Video: "v1", Start: 0, End: 1.2, Times: []float64{0}}
	hits := append(lows("v2", 20), domain.VenusWindowHit{Video: "v1", Start: 0, End: 1.2, Score: 0.8})
	got := domain.VenusSearchHits(domain.VenusSearchInput{In: in, Length: 3}, hits)
	if len(got.Items) != 1 || got.Items[0].From != 0 || got.Items[0].To != 1.2 || *got.Items[0].At != 0.6 {
		t.Fatalf("short = %+v", got)
	}
}
