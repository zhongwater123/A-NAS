package domain_test

import (
	"encoding/json"
	"errors"
	"math"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// clip is a video of one card for the films below: its length and its key
// frames, in seconds. Its beats are v<n>-0/1 on.
type clip struct {
	seconds float64
	frames  []float64
}

// pickedInput is a film of a part of slots, seconds each, from clips, with
// the beats picked for it and the good ones.
func pickedInput(seconds []float64, picked, good []string, clips ...clip) domain.VenusFillInput {
	in := domain.VenusFillInput{Aspect: domain.VenusLandscape, Cards: map[string]videocutcompute.CatalogCard{},
		Videos: map[string]domain.VenusFillVideo{}, Picked: [][]string{picked}, Good: good}
	part := domain.VenusMusicPart{Section: domain.VenusVerse}
	for _, length := range seconds {
		part.Slots = append(part.Slots, domain.VenusMusicSlot{Start: part.End, End: part.End + length, Bars: 1})
		part.End += length
	}
	in.Music = domain.VenusMusic{Span: domain.VenusSpan{End: part.End}, Parts: []domain.VenusMusicPart{part}}
	for i, c := range clips {
		id := string(rune('a' + i))
		in.Cards[id] = videocutcompute.CatalogCard{ID: id, Video: "asset:" + id, End: c.seconds, Times: c.frames}
		in.Catalog = append(in.Catalog, id)
		in.Videos["asset:"+id] = domain.VenusFillVideo{Duration: c.seconds, Width: 1920, Height: 1080}
	}
	return in
}

func fillPicked(t *testing.T, in domain.VenusFillInput) []domain.VenusShot {
	t.Helper()
	filled, err := domain.VenusFill(in)
	if err != nil {
		t.Fatal(err)
	}
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips, in.Starred...); err != nil {
		t.Fatal(err)
	}
	return filled.Shots
}

type window struct{ from, to float64 }

func windows(shots []domain.VenusShot) []window {
	out := make([]window, len(shots))
	for i, s := range shots {
		out[i] = window{s.From, s.To}
	}
	return out
}

// The picks play in the order given, each around its beat's key frame: the
// first beat's too, whose start is earlier. At an end of the video the other
// side makes up; a video shorter than the slot is slowed (方案 6).
func TestPickedShotsPlayAroundTheMomentSeen(t *testing.T) {
	in := pickedInput([]float64{2, 2, 2, 2}, []string{"d/1", "b/1", "a/2", "c/1"}, nil,
		clip{20, []float64{4, 12}}, clip{20, []float64{0.4}}, clip{9, []float64{8.5}}, clip{1, []float64{0.3}})
	shots := fillPicked(t, in)
	if got, want := beatsOfShots(shots), []string{"d/1", "b/1", "a/2", "c/1"}; !slices.Equal(got, want) {
		t.Fatalf("beats %v, want %v", got, want)
	}
	if got, want := windows(shots), []window{{0, 1}, {0, 2}, {11, 13}, {7, 9}}; !slices.Equal(got, want) {
		t.Fatalf("windows %v, want %v", got, want)
	}
	if shots[0].Speed != 0.5 || shots[1].Speed != 1 || *shots[1].Around != 0.4 {
		t.Fatalf("shots %+v", shots)
	}
}

// Two shots of a video whose windows meet move apart, both as little, and
// still play their moments; neighbours of one video stay neighbours.
func TestPickedShotsOfOneVideoMoveApart(t *testing.T) {
	in := pickedInput([]float64{4, 4, 4}, []string{"a/2", "a/1", "a/3"}, []string{"b/1"},
		clip{40, []float64{10, 11.5, 30}}, clip{20, []float64{5}})
	shots := fillPicked(t, in)
	if got, want := beatsOfShots(shots), []string{"a/2", "a/1", "a/3"}; !slices.Equal(got, want) {
		t.Fatalf("beats %v, want %v", got, want)
	}
	// 9.5–13.5 and 8–12 overlap by 2.5 s: a second and a quarter each.
	if got, want := windows(shots), []window{{10.75, 14.75}, {6.75, 10.75}, {28, 32}}; !slices.Equal(got, want) {
		t.Fatalf("windows %v, want %v", got, want)
	}
}

// A shot there is no room for gives its slot to the best good picture not
// used, those of the film's orientation first; without one it keeps its
// moment and repeats as little as it can.
func TestAPickWithNoRoomGivesWayToAGoodPicture(t *testing.T) {
	in := pickedInput([]float64{4, 4, 2}, []string{"a/1", "a/2", "b/1"}, []string{"b/1", "d/1", "a/1", "c/1", "e/1"},
		clip{5, []float64{1, 3}}, clip{20, []float64{5}}, clip{20, []float64{6}}, clip{20, []float64{7}}, clip{20, []float64{8}})
	portrait := in.Videos["asset:d"]
	portrait.Width, portrait.Height = 1080, 1920
	in.Videos["asset:d"] = portrait
	shots := fillPicked(t, in)
	if got, want := beatsOfShots(shots), []string{"a/1", "c/1", "b/1"}; !slices.Equal(got, want) {
		t.Fatalf("beats %v, want %v", got, want)
	}
	if got, want := windows(shots), []window{{0, 4}, {4, 8}, {4, 6}}; !slices.Equal(got, want) {
		t.Fatalf("windows %v, want %v", got, want)
	}
	in.Good = []string{"a/1", "b/1"}
	shots = fillPicked(t, in)
	if got, want := windows(shots), []window{{0, 4}, {1, 5}, {4, 6}}; shots[1].Beat != "a/2" || !slices.Equal(got, want) {
		t.Fatalf("%v at %v, want %v", beatsOfShots(shots), got, want)
	}
}

// Slots the picks leave empty, or give a picture unknown or used, take the
// good ones not used, best first. When none is left the film is not made:
// a picture is not played twice, nor one below the line put in unasked.
func TestSlotsWithoutAPickTakeGoodPictures(t *testing.T) {
	in := pickedInput([]float64{2, 2, 2, 2}, []string{"a/1", "a/1", "gone/1"}, []string{"a/1", "c/1", "b/1", "d/1"},
		clip{20, []float64{5}}, clip{20, []float64{5}}, clip{20, []float64{5}}, clip{20, []float64{5}}, clip{20, []float64{5}})
	if got, want := beatsOfShots(fillPicked(t, in)), []string{"a/1", "c/1", "b/1", "d/1"}; !slices.Equal(got, want) {
		t.Fatalf("beats %v, want %v", got, want)
	}
	in.Good = in.Good[:3]
	if _, err := domain.VenusFill(in); !errors.Is(err, domain.ErrVenusTooFew) {
		t.Fatalf("three pictures for four slots: %v", err)
	}
}

// A starred video the picks left out goes in with its best good picture: in
// an empty slot, else in place of the shot nearest it. One whose shot has no
// room keeps it, and the other shot of the video gives way.
func TestStarredVideosArePlayedWhateverWasPicked(t *testing.T) {
	clips := []clip{{20, []float64{5}}, {20, []float64{5}}, {20, []float64{3, 9, 15}}, {20, []float64{5}}}
	in := pickedInput([]float64{2, 2}, []string{"a/1"}, []string{"d/1", "c/3", "a/1", "c/2"}, clips...)
	in.Starred = []string{"asset:c"}
	if got := beatsOfShots(fillPicked(t, in)); !slices.Equal(got, []string{"a/1", "c/3"}) {
		t.Fatalf("in an empty slot: %v", got)
	}
	in.Picked = [][]string{{"a/1", "b/1"}}
	if got := beatsOfShots(fillPicked(t, in)); !slices.Contains(got, "c/3") {
		t.Fatalf("in place of a shot: %v", got)
	}
	in.Starred = []string{"asset:gone"}
	if _, err := domain.VenusFill(in); !errors.Is(err, domain.ErrVenusStarUnavailable) {
		t.Fatalf("a starred video that is gone: %v", err)
	}
	// Two files of one starred video too short for two shots.
	in = pickedInput([]float64{4, 4}, []string{"a/1", "a/2"}, []string{"b/1"}, clip{5, []float64{1, 3}}, clip{20, []float64{5}})
	in.Starred = []string{"asset:a", "asset:a"}
	if got := beatsOfShots(fillPicked(t, in)); !slices.Equal(got, []string{"a/1", "a/2"}) {
		t.Fatalf("a video starred twice: %v", got)
	}
}

// The candidates: the good pictures not in the film, most like the shot
// first, then the others; each around its moment, clear of the film.
func TestGoodPicturesAreOfferedFirst(t *testing.T) {
	one := clip{20, []float64{5}}
	in := pickedInput([]float64{2, 2}, []string{"a/1", "b/1"}, []string{"b/1", "a/1", "c/1", "d/1", "e/1"},
		one, clip{20, []float64{5, 5.5}}, one, one, one, one, one)
	means := map[string][]float32{"a/1": {1, 0}, "c/1": {0, 1}, "e/1": {1, 0.1}, "f/1": {0.1, 1}, "g/1": {1, 0}}
	shots := fillPicked(t, in)
	list := domain.NewVenusCandidates(in, shots, domain.VenusFound{Means: means}).For(0)
	// e looks like a, c does not, d is not known to. Of the others g does;
	// b/2 is seen within b/1's shot, so it cannot be played clear of it.
	if got, want := beatsOfShots(list), []string{"e/1", "c/1", "d/1", "g/1", "f/1"}; !slices.Equal(got, want) {
		t.Fatalf("candidates %v, want %v", got, want)
	}
	if list[0].From != 4 || list[0].To != 6 {
		t.Fatalf("candidate %+v", list[0])
	}
	film := domain.VenusTimelineWith(in.Music, shots, [][]domain.VenusShot{list, nil})
	film.KeepCentre(in)
	removed, err := film.Edit(domain.VenusEdit{Kind: domain.VenusRemove, Slot: 1}, domain.VenusSources{})
	if err != nil || removed.Timeline.Shots[0].Beat != "e/1" {
		t.Fatalf("removing plays %+v, %v", removed.Timeline.Shots, err)
	}
	order := film.RefinementOrder(film.RefinementShots(1), means)
	if want := []string{"e/1", "c/1", "g/1", "f/1"}; !slices.Equal(order, want) {
		t.Fatalf("panel %v, want %v", order, want)
	}
}

// Editing takes windows as generating does: a beat replaced from its source
// and a video put in around the moment seen, a shot moved to a slot of
// another length around it again, one the member moved around where it was
// put. The film page is not told what editing keeps for this.
func TestEditsOfAPickedFilmKeepTheMomentSeen(t *testing.T) {
	in := pickedInput([]float64{2, 4}, []string{"a/1", "b/1"}, []string{"a/1", "b/1"},
		clip{20, []float64{4, 12}}, clip{20, []float64{6}}, clip{20, []float64{3, 9}})
	second := in.Music.Parts[0]
	first := second
	first.End, first.Slots, second.Start, second.Slots = 2, first.Slots[:1], 2, second.Slots[1:]
	in.Music.Parts = []domain.VenusMusicPart{first, second}
	in.Picked = [][]string{{"a/1"}, {"b/1"}}
	film := domain.VenusTimelineWith(in.Music, fillPicked(t, in), nil)
	film.KeepCentre(in)
	edit := func(film domain.VenusTimeline, e domain.VenusEdit) domain.VenusTimeline {
		t.Helper()
		edited, err := film.Edit(e, domain.SourcesOf(in))
		if err != nil {
			t.Fatalf("%+v: %v", e, err)
		}
		return edited.Timeline
	}
	at := func(film domain.VenusTimeline, slot int, beat string, from, to float64) {
		t.Helper()
		if s := film.Shots[slot-1]; s.Beat != beat || s.From != from || s.To != to {
			t.Fatalf("slot %d plays %s at %g–%g, want %s at %g–%g", slot, s.Beat, s.From, s.To, beat, from, to)
		}
	}
	at(edit(film, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 1, Beat: "c/1"}), 1, "c/1", 2, 4)
	// The beat in the middle of the video is c/2, 9–20 s.
	at(edit(film, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: "asset:c"}), 1, "c/2", 8, 10)
	swap := domain.VenusEdit{Kind: domain.VenusReorderParts, From: new(1.0), To: 2}
	swapped := edit(film, swap)
	at(swapped, 1, "b/1", 5, 7)
	at(swapped, 2, "a/1", 2, 6)
	moved := edit(film, domain.VenusEdit{Kind: domain.VenusSetInPoint, Slot: 1, From: new(10.0)})
	at(edit(moved, swap), 2, "a/1", 9, 13)
	encoded, err := json.Marshal(moved.Answer(true, false))
	if err != nil || strings.Contains(string(encoded), "around") || moved.Shots[0].Around == nil {
		t.Fatalf("the film page reads %s, %v", encoded, err)
	}
	if kept, _ := json.Marshal(moved); !strings.Contains(string(kept), `"centre":"seen"`) {
		t.Fatalf("kept as %s", kept)
	}
}

// randomPicks picks in's film by pictures drawn from r: as many beats as
// slots where there are, some repeated or unknown, and more good ones.
func randomPicks(in domain.VenusFillInput, r *rand.Rand) domain.VenusFillInput {
	var beats []string
	for _, beat := range domain.VenusBeats(in) {
		beats = append(beats, beat.Beat)
	}
	r.Shuffle(len(beats), func(i, j int) { beats[i], beats[j] = beats[j], beats[i] })
	in.Pictures = nil
	in.Good = beats[:min(len(beats), in.Music.Slots()+r.IntN(6))]
	picks := slices.Clone(in.Good)
	r.Shuffle(len(picks), func(i, j int) { picks[i], picks[j] = picks[j], picks[i] })
	if r.IntN(4) == 0 {
		picks[0] = picks[len(picks)-1]
	}
	for _, part := range in.Music.Parts {
		n := min(len(part.Slots), len(picks))
		in.Picked = append(in.Picked, picks[:n])
		picks = picks[n:]
	}
	return in
}

// playsMoment checks shot plays the moment it is taken around, a frame of it
// at least where the video goes on.
func playsMoment(t *testing.T, seed int, shot domain.VenusShot) {
	t.Helper()
	if shot.Around == nil {
		return
	}
	if around := *shot.Around; shot.From > around || shot.To < min(around+1.0/domain.FilmRate, shot.SourceDuration)-0.001 {
		t.Fatalf("film %d: %s plays %g–%g of %g s, not %g", seed, shot.Beat, shot.From, shot.To, shot.SourceDuration, around)
	}
}

func overlap(a, b domain.VenusShot) bool {
	return a.AssetID == b.AssetID && a.From < b.To && b.From < a.To
}

// Whatever is picked: a film that is made passes the check, plays every
// moment seen, in the middle of its shot where nothing is in the way, and
// repeats footage only when no good picture is left to put in. So do its
// candidates and what any run of edits makes of it.
func TestAnyPickedFilmPlaysTheMomentsSeen(t *testing.T) {
	made, edits, offered, middles := 0, 0, 0, 0
	for seed := range 400 {
		in, means, r := randomFootage(uint64(seed))
		in = randomPicks(in, r)
		film, err := madeTimeline(in, means)
		if errors.Is(err, domain.ErrVenusTooFew) {
			continue
		}
		if err != nil && !errors.Is(err, domain.ErrVenusStarUnavailable) {
			t.Fatalf("film %d: %v", seed, err)
		}
		if err != nil {
			continue
		}
		made++
		film.KeepCentre(in)
		again, _ := domain.VenusFill(in)
		if !slices.Equal(windows(again.Shots), windows(film.Shots)) || !slices.Equal(beatsOfShots(again.Shots), beatsOfShots(film.Shots)) {
			t.Fatalf("film %d is made two ways", seed)
		}
		played, count := beatsOfShots(film.Shots), map[string]int{}
		for i, shot := range film.Shots {
			count[shot.AssetID]++
			playsMoment(t, seed, shot)
			alone := true
			for k, other := range film.Shots {
				alone = alone && (k == i || other.AssetID != shot.AssetID)
				if k < i && overlap(shot, other) && !slices.Contains(in.Starred, shot.AssetID) && fits(in, film, i) {
					t.Fatalf("film %d: shots %d and %d play the same footage: %+v %+v", seed, k+1, i+1, other, shot)
				}
			}
			half := (shot.End - shot.Start) / 2
			if alone && *shot.Around >= half && *shot.Around+half <= shot.SourceDuration {
				middles++
				if math.Abs((shot.From+shot.To)/2-*shot.Around) > 0.0011 {
					t.Fatalf("film %d: %s at %g–%g is not around %g", seed, shot.Beat, shot.From, shot.To, *shot.Around)
				}
			}
		}
		for _, star := range in.Starred {
			if count[star] == 0 {
				t.Fatalf("film %d plays no %s", seed, star)
			}
		}
		for n, list := range film.Candidates {
			others := false
			for _, c := range list {
				offered++
				playsMoment(t, seed, c)
				good := slices.Contains(in.Good, c.Beat)
				if c.Around == nil || slices.Contains(played, c.Beat) || good && others ||
					slices.ContainsFunc(film.Shots, func(s domain.VenusShot) bool { return overlap(c, s) }) {
					t.Fatalf("film %d: slot %d is offered %+v", seed, n+1, c)
				}
				others = others || !good
			}
		}
		sources := domain.SourcesOf(in)
		for range 16 {
			next, err := film.Edit(randomEdit(film, in, r), sources)
			if err != nil {
				continue
			}
			edits++
			film = next.Timeline
			if film.Centre != domain.VenusCentreSeen || !slices.Equal(film.Good, in.Good) {
				t.Fatalf("film %d lost its centre", seed)
			}
			for _, shot := range film.Shots {
				playsMoment(t, seed, shot)
			}
		}
	}
	if made < 150 || edits < 1000 || offered < 2000 || middles < 300 {
		t.Fatalf("too little tried: %d films, %d edits, %d candidates, %d shots in the middle", made, edits, offered, middles)
	}
}

// fits reports whether a good picture film does not play has room in slot i
// (from 0) clear of its other shots as they are.
func fits(in domain.VenusFillInput, film domain.VenusTimeline, i int) bool {
	for _, beat := range in.Good {
		if slices.Contains(beatsOfShots(film.Shots), beat) {
			continue
		}
		source, ok := domain.SourcesOf(in).Beat(beat)
		length := film.Shots[i].End - film.Shots[i].Start
		if !ok || source.SourceDuration <= length {
			continue
		}
		from := min(max(source.Seen-length/2, 0), source.SourceDuration-length)
		c := domain.VenusShot{AssetID: source.AssetID, From: from, To: from + length}
		if !slices.ContainsFunc(film.Shots, func(s domain.VenusShot) bool { return overlap(c, s) }) {
			return true
		}
	}
	return false
}
