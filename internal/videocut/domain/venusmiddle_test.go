package domain_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// middleFilms is what films without VenusTimeline.Centre came to before
// there was one: a digest of each random film's timeline as generated, and
// one of a run of edits on it. Films already made must keep them.
const middleFilms = "testdata/venus-middle-films.json"

type middleFilm struct {
	Made   string `json:"made"`
	Edited string `json:"edited"`
}

// randomFootage is a film and its videos drawn from seed, every time on the
// millisecond: portrait and starred videos, videos shorter than a slot, key
// frames after their card's start, and a mean vector for most beats.
func randomFootage(seed uint64) (domain.VenusFillInput, map[string][]float32, *rand.Rand) {
	r := rand.New(rand.NewPCG(seed, 1427))
	ms := func(from, to int) float64 { return float64(from+r.IntN(to-from+1)) / 1000 }
	in := domain.VenusFillInput{Aspect: domain.VenusLandscape, Cards: map[string]videocutcompute.CatalogCard{},
		Videos: map[string]domain.VenusFillVideo{}}
	at := 0.0
	add := func(seconds float64) float64 { return float64(int(at*1000+0.5)+int(seconds*1000+0.5)) / 1000 }
	for p := range 1 + r.IntN(3) {
		part := domain.VenusMusicPart{Section: []string{domain.VenusVerse, domain.VenusChorus}[p%2], Start: at}
		for range 1 + r.IntN(5) {
			end := add(ms(900, 4200))
			part.Slots = append(part.Slots, domain.VenusMusicSlot{Start: at, End: end, Bars: 1 + r.IntN(2)})
			at = end
		}
		part.End = at
		in.Music.Parts = append(in.Music.Parts, part)
	}
	in.Music.Span = domain.VenusSpan{End: at}
	base := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	means := map[string][]float32{}
	var beats []string
	for v := range 1 + r.IntN(9) {
		video := fmt.Sprintf("asset:%d", v+1)
		taken := base.Add(time.Duration(v) * time.Minute)
		length := ms(1500, 40000)
		kept := domain.VenusFillVideo{Duration: length, Width: 1920, Height: 1080, TakenAt: &taken}
		if r.IntN(5) == 0 {
			kept.Width, kept.Height = 1080, 1920
		}
		in.Videos[video] = kept
		if r.IntN(6) == 0 {
			in.Starred = append(in.Starred, video)
		}
		cards := 1 + r.IntN(2)
		for c := range cards {
			card := videocutcompute.CatalogCard{ID: fmt.Sprintf("v%d-%d", v+1, c), Video: video,
				Start: float64(int(length*1000)*c/cards) / 1000, End: float64(int(length*1000)*(c+1)/cards) / 1000}
			for range 1 + r.IntN(4) {
				card.Times = append(card.Times, ms(int(card.Start*1000), int(card.End*1000)-1))
			}
			slices.Sort(card.Times)
			card.Times = slices.Compact(card.Times)
			in.Cards[card.ID] = card
			in.Catalog = append(in.Catalog, card.ID)
			for n := range card.Times {
				beat := domain.BeatID(card.ID, n+1)
				beats = append(beats, beat)
				if r.IntN(8) > 0 {
					means[beat] = []float32{r.Float32(), r.Float32(), r.Float32()}
				}
			}
		}
	}
	for _, part := range in.Music.Parts {
		picture := domain.VenusFillPicture{Query: "海", Beats: []string{beats[r.IntN(len(beats))], beats[r.IntN(len(beats))]}}
		for _, slot := range part.Slots {
			picture.Slots = append(picture.Slots, [2]float64{slot.Start, slot.End})
		}
		in.Pictures = append(in.Pictures, []domain.VenusFillPicture{picture})
	}
	return in, means, r
}

// madeTimeline generates in's film as arranging does.
func madeTimeline(in domain.VenusFillInput, means map[string][]float32) (domain.VenusTimeline, error) {
	filled, err := domain.VenusFill(in)
	if err != nil {
		return domain.VenusTimeline{}, err
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips, in.Starred...); err != nil {
		return domain.VenusTimeline{}, err
	}
	found := domain.VenusFound{Searched: map[string][]string{"海": slices.Sorted(maps.Keys(means))[:min(2, len(means))]}, Means: means}
	candidates := domain.NewVenusCandidates(in, filled.Shots, found)
	kept := make([][]domain.VenusShot, len(filled.Shots))
	for n := range kept {
		kept[n] = candidates.For(n)
	}
	film := domain.VenusTimelineWith(in.Music, filled.Shots, kept)
	film.Refinement = map[int][]string{}
	for _, shot := range film.Shots {
		if order := film.RefinementOrder(film.RefinementShots(shot.Slot), means); len(order) > 0 {
			film.Refinement[shot.Slot] = order
		}
	}
	return film, nil
}

// randomEdit is an edit of film drawn from r: of its candidates, its panel,
// a search's hit, a video put in, an in-point, a shot or a part moved.
func randomEdit(film domain.VenusTimeline, in domain.VenusFillInput, r *rand.Rand) domain.VenusEdit {
	slot := 1 + r.IntN(len(film.Shots))
	second := float64(r.IntN(20000)) / 1000
	switch r.IntN(8) {
	case 0:
		if list, _ := film.VenusCandidates(slot); len(list) > 0 {
			return domain.VenusEdit{Kind: domain.VenusReplace, Slot: slot, Beat: list[r.IntN(len(list))].Beat}
		}
	case 1:
		if pool := film.RefinementPool(slot); len(pool) > 0 {
			return domain.VenusEdit{Kind: domain.VenusReplace, Slot: slot, Beat: pool[r.IntN(len(pool))].Beat, From: &second}
		}
	case 2:
		card := in.Cards[in.Catalog[r.IntN(len(in.Catalog))]]
		edit := domain.VenusEdit{Kind: domain.VenusReplace, Slot: slot, Beat: domain.BeatID(card.ID, 1+r.IntN(len(card.Times)))}
		if r.IntN(2) == 0 {
			edit.At = &second
		}
		return edit
	case 3:
		return domain.VenusEdit{Kind: domain.VenusPlace, Slot: slot, AssetID: fmt.Sprintf("asset:%d", 1+r.IntN(len(in.Videos)))}
	case 4:
		return domain.VenusEdit{Kind: domain.VenusSetInPoint, Slot: slot, From: &second}
	case 5:
		return domain.VenusEdit{Kind: domain.VenusMoveShot, Slot: slot, To: 1 + r.IntN(len(film.Shots))}
	case 6:
		from := float64(1 + r.IntN(len(film.Parts)))
		return domain.VenusEdit{Kind: domain.VenusReorderParts, From: &from, To: 1 + r.IntN(len(film.Parts))}
	}
	return domain.VenusEdit{Kind: domain.VenusRemove, Slot: slot}
}

// A film made before there was a Centre is generated and edited to exactly
// what it was. Only a change meant for those films may write the file anew:
// ANAS_WRITE_MIDDLE_FILMS=1 go test ./internal/videocut/domain -run TestFilmsWithoutACentre
func TestFilmsWithoutACentreKeepTheirWindows(t *testing.T) {
	digest := func(value any) string {
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(encoded)
		return hex.EncodeToString(sum[:8])
	}
	got := make([]middleFilm, 200)
	edited := 0
	for seed := range got {
		in, means, r := randomFootage(uint64(seed))
		film, err := madeTimeline(in, means)
		if err != nil {
			got[seed].Made = err.Error()
			continue
		}
		got[seed].Made = digest(film)
		var steps []any
		sources := domain.SourcesOf(in)
		for range 16 {
			edit := randomEdit(film, in, r)
			next, err := film.Edit(edit, sources)
			if err != nil {
				steps = append(steps, err.Error())
				continue
			}
			film = next.Timeline
			edited++
			answer, _ := film.CandidatesAnswer(1+r.IntN(len(film.Shots)), r.IntN(2) == 0)
			steps = append(steps, next, answer, film.Answer(true, false))
		}
		got[seed].Edited = digest(steps)
	}
	if edited < 1000 {
		t.Fatalf("only %d edits were made", edited)
	}
	if os.Getenv("ANAS_WRITE_MIDDLE_FILMS") != "" {
		encoded, _ := json.MarshalIndent(got, "", " ")
		if err := os.WriteFile(middleFilms, append(encoded, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	raw, err := os.ReadFile(middleFilms)
	if err != nil {
		t.Fatal(err)
	}
	var want []middleFilm
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	if len(want) != len(got) {
		t.Fatalf("%d films kept, %d made", len(want), len(got))
	}
	for seed := range got {
		if got[seed] != want[seed] {
			t.Errorf("film %d is %+v, was %+v", seed, got[seed], want[seed])
		}
	}
}
