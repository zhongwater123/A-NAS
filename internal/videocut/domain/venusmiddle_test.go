package domain_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// middleFilms are films made before there was a VenusTimeline.Centre, as
// generating wrote them then, each with the footage it was made from and a
// digest of a run of edits on it. Films already made must keep them.
const middleFilms = "testdata/venus-middle-films.json"

type middleFilm struct {
	Timeline domain.VenusTimeline  `json:"timeline"`
	Footage  domain.VenusFillInput `json:"footage"`
	Edited   string                `json:"edited"`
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
				if r.IntN(8) > 0 {
					means[beat] = []float32{r.Float32(), r.Float32(), r.Float32()}
				}
			}
		}
	}
	return in, means, r
}

// madeTimeline generates in's film as arranging does.
func madeTimeline(in domain.VenusFillInput, means map[string][]float32) (domain.VenusTimeline, error) {
	shots, err := domain.VenusFill(in)
	if err != nil {
		return domain.VenusTimeline{}, err
	}
	if err := domain.VenusCheck(in.Music, shots, in.Cards); err != nil {
		return domain.VenusTimeline{}, err
	}
	candidates := domain.NewVenusCandidates(in, shots, means)
	kept := make([][]domain.VenusShot, len(shots))
	for n := range kept {
		kept[n] = candidates.For(n)
	}
	film := domain.VenusTimelineWith(in.Music, shots, kept)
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

// A film made before there was a Centre is edited to exactly what it was.
// Only a change meant for those films may write the digests anew:
// ANAS_WRITE_MIDDLE_FILMS=1 go test ./internal/videocut/domain -run TestFilmsWithoutACentre
func TestFilmsWithoutACentreKeepTheirWindows(t *testing.T) {
	raw, err := os.ReadFile(middleFilms)
	if err != nil {
		t.Fatal(err)
	}
	var films []middleFilm
	if err := json.Unmarshal(raw, &films); err != nil {
		t.Fatal(err)
	}
	edited := 0
	for n := range films {
		film, in := films[n].Timeline, films[n].Footage
		r := rand.New(rand.NewPCG(uint64(n), 852))
		sources := domain.SourcesOf(in)
		var steps []any
		for range 80 {
			edit := randomEdit(film, in, r)
			next, err := film.Edit(edit, sources)
			if err != nil {
				steps = append(steps, err.Error())
				continue
			}
			film = next.Timeline
			edited++
			answer, _ := film.CandidatesAnswer(1+r.IntN(len(film.Shots)), r.IntN(2) == 0)
			page := film.Answer(true, false)
			for i := range page.Shots {
				// How a shot comes in is worked out of the windows, not kept.
				page.Shots[i].Transition = nil
			}
			steps = append(steps, next, answer, page)
		}
		encoded, err := json.Marshal(steps)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(encoded)
		got := hex.EncodeToString(sum[:8])
		if os.Getenv("ANAS_WRITE_MIDDLE_FILMS") != "" {
			raw = bytes.Replace(raw, []byte(`"edited":"`+films[n].Edited+`"}`), []byte(`"edited":"`+got+`"}`), 1)
		} else if got != films[n].Edited {
			t.Errorf("film %d is edited to %s, was %s", n, got, films[n].Edited)
		}
	}
	if edited < 400 {
		t.Fatalf("only %d edits were made", edited)
	}
	if os.Getenv("ANAS_WRITE_MIDDLE_FILMS") != "" {
		if err := os.WriteFile(middleFilms, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
