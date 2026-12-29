package domain

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

// filmLengths are a song's lengths of so many slots of two seconds each, in
// parts of eight.
func filmLengths(slots ...int) []VenusLengthMusic {
	var lengths []VenusLengthMusic
	for i, n := range slots {
		music := VenusMusic{Span: VenusSpan{End: float64(2 * n)}}
		for k := range n {
			if k%8 == 0 {
				music.Parts = append(music.Parts, VenusMusicPart{Section: VenusVerse, Start: float64(2 * k)})
			}
			part := &music.Parts[len(music.Parts)-1]
			part.End = float64(2*k + 2)
			part.Slots = append(part.Slots, VenusMusicSlot{Start: float64(2 * k), End: part.End, Bars: 1})
		}
		lengths = append(lengths, VenusLengthMusic{Length: venusLengthOrder[i], Music: music})
	}
	return lengths
}

// filmPictures are n pictures, one a video, the first good of them scored 8
// and the others less and less.
func filmPictures(n, good int) ([]VenusPicture, VenusPicked) {
	pictures := make([]VenusPicture, n)
	scores := map[string]float64{}
	for i := range pictures {
		id := fmt.Sprintf("%d/1", i+1)
		pictures[i] = VenusPicture{ID: id, Beat: "v" + id, Video: fmt.Sprintf("asset:%d", i+1), At: 1, Seconds: 4, Source: 9}
		scores[id] = 8
		if i >= good {
			scores[id] = 5 - float64(i-good)/100
		}
	}
	return pictures, VenusPickedOf(pictures, scores, VenusKept(pictures, scores), nil)
}

// The film is the length its pictures fill: the one asked for, a shorter
// one, the shortest with the best of the others, or shorter still.
func TestAFilmIsAsLongAsItsPicturesFill(t *testing.T) {
	lengths := filmLengths(10, 20, 30)
	for _, test := range []struct {
		all, good      int
		wanted         VenusLength
		length         VenusLength
		slots, given   int
		spare          int
		shortened, few bool
	}{
		{40, 35, VenusFull, VenusFull, 30, 35, 0, false, false},
		{40, 29, VenusFull, VenusMiddle, 20, 29, 0, true, false},
		{40, 9, VenusShort, VenusShort, 9, 9, 0, true, false},
		{40, 5, VenusShort, VenusShort, 8, 8, 3, true, true},
		{6, 5, VenusFull, VenusShort, 6, 6, 1, true, true},
		{6, 6, VenusShort, VenusShort, 6, 6, 0, true, true},
	} {
		pictures, picked := filmPictures(test.all, test.good)
		film := VenusPickedFilmOf(pictures, picked, lengths, test.wanted, nil)
		if film.Length != test.length || film.Music.Slots() != test.slots || len(film.Pictures) != test.given || len(film.Good) != test.good ||
			film.Spare != test.spare || film.Shortened != test.shortened || film.FewGood() != test.few || len(film.Scores) != test.given {
			t.Errorf("%d good of %d for %s: %s of %d slots from %d pictures, %d good, %d spare, shortened %v, few %v", test.good, test.all, test.wanted,
				film.Length, film.Music.Slots(), len(film.Pictures), len(film.Good), film.Spare, film.Shortened, film.FewGood())
		}
	}
}

// A starred video's best picture is good whatever its score, and shown where
// it was shot; each starred video is a row of its own.
func TestAStarredVideosBestPictureStays(t *testing.T) {
	pictures, picked := filmPictures(12, 9)
	pictures[11].Video = "asset:11" // 11/1 and 12/1 are one video's
	film := VenusPickedFilmOf(pictures, picked, filmLengths(10), VenusShort, []string{"asset:11", "asset:2", "asset:gone"})
	if !slices.Equal(film.Good[:2], []string{"1/1", "2/1"}) || film.Good[9] != "11/1" || len(film.Good) != 10 || film.Spare != 0 || film.Shortened {
		t.Fatalf("good %v, spare %d", film.Good, film.Spare)
	}
	if want := [][]string{{"11/1"}, {"2/1"}}; fmt.Sprint(film.Starred) != fmt.Sprint(want) {
		t.Fatalf("starred %v", film.Starred)
	}
	if last := film.Pictures[len(film.Pictures)-1]; last.ID != "11/1" || slices.ContainsFunc(film.Pictures, func(p VenusPicture) bool { return p.ID == "12/1" }) {
		t.Fatalf("pictures %+v", film.Pictures)
	}
}

// The answer to the shared sample's request holds; each thing wrong with one
// is said, in words that say what to change.
func TestAFilmsAnswerIsHeldToItsRequest(t *testing.T) {
	raw, err := os.ReadFile("testdata/picture-rounds.json")
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Film struct {
			Request  struct{ Answer json.RawMessage }
			Rejected struct{ Reasons []string }
		}
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	music := VenusMusic{Span: VenusSpan{End: 5}, Parts: []VenusMusicPart{{End: 5, Slots: []VenusMusicSlot{{End: 2.5, Bars: 1}, {Start: 2.5, End: 5, Bars: 1}}}}}
	given := VenusPickedFilm{Music: music, Starred: [][]string{{"3/1"}}, Good: []string{"1/1", "3/1"},
		Pictures: []VenusPicture{{ID: "1/1", Beat: "v1-0/1"}, {ID: "3/1", Beat: "v3-0/1"}, {ID: "4/1", Beat: "v4-0/1"}}}
	film, reasons := CheckVenusFilm(sample.Film.Request.Answer, given)
	if len(reasons) != 0 || film.Design != "从清晨走到日落。" {
		t.Fatalf("the sample: %+v, %q", film, reasons)
	}
	in := film.Fill(VenusFillInput{})
	if fmt.Sprint(in.Picked) != "[[v1-0/1 v3-0/1]]" || fmt.Sprint(in.Good) != "[v1-0/1 v3-0/1]" || in.Summaries[0] != "出发" || in.Music.Slots() != 2 {
		t.Fatalf("filled from %+v", in)
	}
	shape := "答案要写成"
	long := strings.Repeat("长", 301)
	for _, test := range []struct {
		answer string
		want   []string
	}{
		{`{"parts":[{"summary":"出发","pictures":["3/1"]}]}`, sample.Film.Rejected.Reasons},
		{`{"parts":[{"pictures":["1/1","1/1"]}]}`, []string{"一个画面全片只能用一次，这些用了不止一次：1/1", "星标的第 1 段视频还没有用到，从这些画面里至少用一个：3/1"}},
		{`{"parts":[{"pictures":["3/1","9/9"]}]}`, []string{"这些画面不在留下的画面里：9/9"}},
		{`{"parts":[{"pictures":["1/1","3/1"]},{"pictures":["4/1"]}]}`, []string{"配乐有 1 段，parts 给了 2 段"}},
		{`{"design":"` + long + `","parts":[{"summary":"` + long + `","pictures":["1/1","3/1"]}]}`,
			[]string{"design 有 301 字，不能超过 300 字", "第 1 段的 summary 有 301 字，不能超过 120 字"}},
		{`{"parts":[{"summary":"没有画面"}]}`, []string{shape}},
		{`{"parts":null}`, []string{shape}},
		{`[]`, []string{shape}},
		{``, []string{shape}},
	} {
		_, reasons := CheckVenusFilm(json.RawMessage(test.answer), given)
		if len(reasons) != len(test.want) || !slices.EqualFunc(reasons, test.want, strings.HasPrefix) {
			t.Errorf("%.60s: %q, want %q", test.answer, reasons, test.want)
		}
	}
}
