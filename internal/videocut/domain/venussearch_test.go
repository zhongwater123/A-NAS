package domain_test

import (
	"cmp"
	"fmt"
	"math"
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

// These fixtures isolate frame mapping and business filters from JD.
func offerVisual(input domain.VenusSearchInput, hits []domain.VenusWindowHit) domain.VenusSearch {
	beats := domain.SearchFootage(input, hits)
	for i := range beats {
		beats[i].Dense = .95
	}
	beats = slices.DeleteFunc(beats, func(b domain.SearchBeat) bool { return b.Visual == nil })
	slices.SortStableFunc(beats, func(a, b domain.SearchBeat) int { return cmp.Compare(*b.Visual, *a.Visual) })
	return domain.VenusSearchHits(input, beats)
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
	hits := []domain.VenusWindowHit{
		hit("v1", 12, 0.70), // c1/2, 0.70: the best
		hit("v1", 14, 0.65), // c1/2 again: its best stays 0.70
		hit("v2", 2, 0.66),  // c2/1
		hit("v2", 16, 0.62), // c2/2 also offered
	}
	got := offerVisual(domain.VenusSearchInput{In: in, Length: 4}, hits)
	if got.None != "" || !slices.Equal(offeredBeats(got.Items), []string{"c1/2", "c2/1", "c2/2"}) {
		t.Fatalf("search = %+v", got)
	}
	first := got.Items[0]
	if first.At == nil || *first.At != 13 || first.From != 11 || first.To != 15 || first.Duration != 4 || first.AssetID != "v1" || first.Fitted || first.TakenAt == nil {
		t.Fatalf("first = %+v at %v", first, first.At)
	}
	// Without a shot selected, as long as the beat itself (10 s), moved
	// inside the video where it meets its start.
	got = offerVisual(domain.VenusSearchInput{In: in}, hits)
	if second := got.Items[1]; *second.At != 3 || second.From != 0 || second.To != 10 {
		t.Fatalf("second without a shot = %+v", second)
	}
}

// Equal scores go in shooting order, another orientation after the rest,
// and at most six are offered.
func TestASearchOrdersTiesByShootingAndFittedLast(t *testing.T) {
	in := searchFootage(8, 1)
	var hits []domain.VenusWindowHit
	for i := 1; i <= 7; i++ {
		hits = append(hits, hit(fmt.Sprintf("v%d", i), 0, 0.8))
	}
	got := offerVisual(domain.VenusSearchInput{In: in, Length: 2}, hits)
	want := []string{"c2/1", "c3/1", "c4/1", "c5/1", "c6/1", "c7/1"}
	if !slices.Equal(offeredBeats(got.Items), want) {
		t.Fatalf("order = %v, want %v", offeredBeats(got.Items), want)
	}
	// With only five landscape ones, the portrait one comes last, fitted.
	got = offerVisual(domain.VenusSearchInput{In: in, Length: 2, InFilm: map[string]bool{"c7/1": true, "c6/1": true}}, hits)
	if beats := offeredBeats(got.Items); !slices.Equal(beats, []string{"c2/1", "c3/1", "c4/1", "c5/1", "c1/1"}) || !got.Items[4].Fitted {
		t.Fatalf("fitted = %v %+v", beats, got.Items[4])
	}
}

// The three ways of finding nothing (决策 10).
func TestASearchSaysWhyItFoundNothing(t *testing.T) {
	in := searchFootage(3)
	if got := offerVisual(domain.VenusSearchInput{In: in}, nil); got.None != domain.VenusFoundNothing {
		t.Fatalf("no windows = %+v", got)
	}
	// Windows outside the catalog's beats find nothing either.
	if got := offerVisual(domain.VenusSearchInput{In: in}, []domain.VenusWindowHit{hit("v9", 0, 0.9)}); got.None != domain.VenusFoundNothing {
		t.Fatalf("outside = %+v", got)
	}
	found := []domain.VenusWindowHit{hit("v1", 0, 0.8), hit("v2", 12, 0.78)}
	// All in the film, or deleted from the selected shot: all used.
	used := domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c1/1": true}, Blocked: []string{"c2/2"}}
	if got := offerVisual(used, found); got.None != domain.VenusFoundUsed {
		t.Fatalf("used = %+v", got)
	}
	// Of a video of no known length: too short to take a part of.
	in.Videos["v1"] = domain.VenusFillVideo{Width: 1920, Height: 1080}
	alone := []domain.VenusWindowHit{hit("v1", 0, 0.8)}
	if got := offerVisual(domain.VenusSearchInput{In: in}, alone); got.None != domain.VenusFoundTooShort {
		t.Fatalf("too short = %+v", got)
	}
	// One used and one too short: used says more.
	if got := offerVisual(domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c2/2": true}}, found); got.None != domain.VenusFoundUsed {
		t.Fatalf("both = %+v", got)
	}
}

// Only relevant beats give the reason: a relevant one in the film beside
// irrelevant offers is all used; an irrelevant one in the film is not.
func TestARelevantUsedBeatExplainsNothingFound(t *testing.T) {
	in := searchFootage(3)
	relevant := domain.SearchBeat{Beat: "c1/1", Video: "v1", Dense: .95, End: 2}
	noise := domain.SearchBeat{Beat: "c2/1", Video: "v2", Dense: .1, End: 2}
	input := domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c1/1": true}}
	if got := domain.VenusSearchHits(input, []domain.SearchBeat{relevant, noise}); got.None != domain.VenusFoundUsed {
		t.Fatalf("relevant used = %+v", got)
	}
	input.InFilm = map[string]bool{"c2/1": true}
	if got := domain.VenusSearchHits(input, []domain.SearchBeat{noise}); got.None != domain.VenusFoundNothing {
		t.Fatalf("irrelevant used = %+v", got)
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
	hits := []domain.VenusWindowHit{hit("v1", 8, 0.9)} // 8–10: its middle, 9, is c1/1's
	got := offerVisual(domain.VenusSearchInput{In: in, Windows: windows}, hits)
	if !slices.Equal(offeredBeats(got.Items), []string{"c1/1"}) || *got.Items[0].At != 9 {
		t.Fatalf("across = %+v", got)
	}
	for _, input := range []domain.VenusSearchInput{
		{In: in, Windows: windows, InFilm: map[string]bool{"c1/1": true}},
		{In: in, Windows: windows, Blocked: []string{"c1/1"}, Length: 2},
	} {
		if got := offerVisual(input, hits); got.None != domain.VenusFoundUsed {
			t.Fatalf("c1/1 used: %+v", got)
		}
	}
	// A middle on a boundary is the later beat's.
	on := []domain.VenusWindowHit{domain.VenusWindowHit{Video: "v1", Start: 8.3, End: 10.3, Score: 0.9}}
	if got := offerVisual(domain.VenusSearchInput{In: in}, on); !slices.Equal(offeredBeats(got.Items), []string{"c1/2"}) || *got.Items[0].At != 9.3 {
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
	hits := []domain.VenusWindowHit{hit("v1", 8, 0.85), hit("v1", 10, 0.9)}
	got := offerVisual(domain.VenusSearchInput{In: in, Windows: windows}, hits)
	// c1/2 (9.5–10.5) holds no window's middle; 8–10 and 10–12 are as near
	// its middle, and the earlier is borrowed, its frame 9 kept to 9.5.
	if beats := offeredBeats(got.Items); !slices.Equal(beats, []string{"c1/3", "c1/1", "c1/2"}) {
		t.Fatalf("beats = %v", beats)
	}
	if at := []float64{*got.Items[0].At, *got.Items[1].At, *got.Items[2].At}; !slices.Equal(at, []float64{11, 9, 9.5}) {
		t.Fatalf("at = %v", at)
	}
	// Its nearest window not answered, it is not found.
	only := []domain.VenusWindowHit{hit("v1", 10, 0.9)}
	if beats := offeredBeats(offerVisual(domain.VenusSearchInput{In: in, Windows: windows}, only).Items); !slices.Equal(beats, []string{"c1/3"}) {
		t.Fatalf("not answered = %v", beats)
	}
	// c2/2 (5–5.6) holds the middle of 4–6, which was not answered: the
	// window 16–18 is c2/3's alone.
	in.Cards["c2"] = videocutcompute.CatalogCard{ID: "c2", Video: "v2", Start: 0, End: 20, Times: []float64{0, 5, 5.6}}
	far := []domain.VenusWindowHit{hit("v2", 16, 0.9)}
	if beats := offeredBeats(offerVisual(domain.VenusSearchInput{In: in, Windows: windows}, far).Items); !slices.Equal(beats, []string{"c2/3"}) {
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
	hits := []domain.VenusWindowHit{domain.VenusWindowHit{Video: "v1", Start: 0, End: 1.2, Score: 0.8}}
	got := offerVisual(domain.VenusSearchInput{In: in, Length: 3}, hits)
	if len(got.Items) != 1 || got.Items[0].From != 0 || got.Items[0].To != 1.2 || *got.Items[0].At != 0.6 {
		t.Fatalf("short = %+v", got)
	}
}

func TestSegmentRawScores(t *testing.T) {
	b := domain.SearchBeat{Dense: .5, BM25: 4}
	if math.Abs(b.SegmentProbability()-.32049121569453065) > 1e-12 || !b.KeepSegment() {
		t.Fatalf("raw BM25, missing visual: %v", b.SegmentProbability())
	}
	mean := .6691088648857894
	b.Visual = &mean
	if math.Abs(b.SegmentProbability()-.32049121569453065) > 1e-12 {
		t.Fatal("missing visual must use its training mean")
	}
	zero := 0.0
	b.Visual = &zero
	if b.KeepSegment() {
		t.Fatal("an observed zero is not missing")
	}
	b.Visual = nil
	b.BM25 = 3
	if b.KeepSegment() {
		t.Fatal("low BM25 should fail here")
	}
}

// firstBeats are the first beat of each video, in catalog order, all of dense.
func firstBeats(input domain.VenusSearchInput, dense float64) []domain.SearchBeat {
	beats := domain.SearchFootage(input, nil)
	beats = slices.DeleteFunc(beats, func(b domain.SearchBeat) bool { return b.Start != 0 })
	for i := range beats {
		beats[i].Dense = dense
	}
	return beats
}

func TestSegmentFilterBeforeBusinessTopSix(t *testing.T) {
	in := searchFootage(10, 1)
	input := domain.VenusSearchInput{In: in, InFilm: map[string]bool{"c2/1": true}, Blocked: []string{"c3/1"}}
	beats := firstBeats(input, .8)
	// c1 is fitted last. Reject c4 and c6 first, so c10 moves up to fill
	// the six; c5 stays before the higher-probability c7.
	beats[3].Dense = .1
	beats[4].Dense = .65
	beats[5].Dense = .1
	got := domain.VenusSearchHits(input, beats)
	if !slices.Equal(offeredBeats(got.Items), []string{"c5/1", "c7/1", "c8/1", "c9/1", "c10/1", "c1/1"}) {
		t.Fatalf("filtered: %+v", got)
	}
	for i := range beats {
		beats[i].Dense = .1
	}
	if empty := domain.VenusSearchHits(input, beats); empty.None != domain.VenusFoundNothing || len(empty.Items) != 0 {
		t.Fatalf("nothing relevant: %+v", empty)
	}
}

// The one relevant beat, filmed the other way (fitted), is offered however
// many irrelevant beats of the film's orientation come before it (review of #1189).
func TestIrrelevantBeatsDoNotCrowdOutARelevantOne(t *testing.T) {
	input := domain.VenusSearchInput{In: searchFootage(10, 1)}
	beats := firstBeats(input, .1)
	beats[0].Dense = .95
	got := domain.VenusSearchHits(input, beats)
	if !slices.Equal(offeredBeats(got.Items), []string{"c1/1"}) || !got.Items[0].Fitted {
		t.Fatalf("portrait whale: %+v", got)
	}
}

func TestDistinctAssetsBeforeSearchLimit(t *testing.T) {
	input := domain.VenusSearchInput{In: searchFootage(8, 2), DistinctFrom: "v1", Blocked: []string{"c3/1"}, Film: []domain.VenusShot{{AssetID: "v4", From: 1, To: 2}}}
	beats := domain.SearchFootage(input, nil)
	for i := range beats {
		beats[i].Dense = .95
	}
	// Keep the first relevant result even when its orientation differs.
	got := domain.VenusSearchHits(input, beats)
	want := []string{"c2/1", "c3/2", "c4/1", "c5/1", "c6/1", "c7/1"}
	if !slices.Equal(offeredBeats(got.Items), want) {
		t.Fatalf("offered %+v, want %v", got, want)
	}
}

func TestDistinctSearchRanksRelevantMatchesByFilmContext(t *testing.T) {
	input := domain.VenusSearchInput{In: searchFootage(5, 2), DistinctFrom: "v1", Slot: 2, Film: []domain.VenusShot{{AssetID: "v2"}, {AssetID: "v1"}, {AssetID: "v3"}}, Refinement: []string{"c5/1"}}
	beats := domain.SearchFootage(input, nil)
	for i := range beats {
		beats[i].Dense = .95
	}
	got := domain.VenusSearchHits(input, beats)
	if !slices.Equal(offeredBeats(got.Items), []string{"c5/1", "c4/1", "c2/1", "c3/1"}) {
		t.Fatalf("search order %v", got.Items)
	}
}

// A beat no one has described is kept by its picture alone: from about
// 0.704, near the bound of a query that shares no word (0.71). The word
// scores it does not have count neither way.
func TestABeatNoOneDescribedIsKeptByItsPicture(t *testing.T) {
	for visual, keep := range map[float64]bool{.69: false, .70: false, .71: true, .9: true} {
		b := domain.SearchBeat{Visual: &visual, Undescribed: true}
		if b.KeepSegment() != keep {
			t.Errorf("at %v: kept %v, %v", visual, b.KeepSegment(), b.SegmentProbability())
		}
	}
}
