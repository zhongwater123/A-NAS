package domain

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

func pictureCard(id, video string, start, end float64, times ...float64) videocutcompute.CatalogCard {
	return videocutcompute.CatalogCard{ID: id, Video: video, Start: start, End: end, Times: times}
}

// The numbers are places in the catalog and in the card, so they say nothing
// of the video; the moment is the beat's first key frame.
func TestVenusPicturesAreTheCatalogsBeats(t *testing.T) {
	in := VenusFillInput{
		Catalog: []string{"v2-0", "gone", "v1-3", "v1-4"},
		Cards: map[string]videocutcompute.CatalogCard{
			"v2-0": pictureCard("v2-0", "asset:b", 0, 4, 1, 3),
			"v1-3": pictureCard("v1-3", "asset:a", 6, 8, 6.5),
			"v1-4": pictureCard("v1-4", "asset:unmeasured", 0, 2, 1),
		},
		Videos: map[string]VenusFillVideo{"asset:a": {Duration: 9, Width: 1080, Height: 1920}, "asset:b": {Duration: 4, Width: 1920, Height: 1080}},
	}
	want := []VenusPicture{
		{ID: "1/1", Beat: "v2-0/1", Video: "asset:b", At: 1, Seconds: 3, Source: 4},
		{ID: "1/2", Beat: "v2-0/2", Video: "asset:b", At: 3, Seconds: 1, Source: 4},
		{ID: "3/1", Beat: "v1-3/1", Video: "asset:a", At: 6.5, Seconds: 2, Source: 9},
	}
	if got := VenusPicturesOf(in); !slices.Equal(got, want) {
		t.Fatalf("VenusPicturesOf() = %+v", got)
	}
}

func numbered(n int) []VenusPicture {
	pictures := make([]VenusPicture, n)
	for i := range pictures {
		pictures[i].ID = fmt.Sprintf("%d/1", i+1)
	}
	return pictures
}

func TestPicturesAreScoredByTheHundredSheets(t *testing.T) {
	for n, want := range map[int][]int{0: nil, 1: {1}, 900: {900}, 901: {900, 1}, 1900: {900, 900, 100}} {
		var got []int
		for _, batch := range VenusPictureBatches(numbered(n)) {
			got = append(got, len(batch))
			if sheets := VenusPictureSheets(batch); len(sheets) > 100 || len(sheets) != (len(batch)+8)/9 {
				t.Errorf("%d pictures on %d sheets", len(batch), len(sheets))
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("%d pictures in batches of %v, want %v", n, got, want)
		}
	}
}

func TestScoresAreEveryPicturesAndNoOthers(t *testing.T) {
	shown := numbered(3)
	for name, c := range map[string]struct {
		answer  string
		reasons []string
	}{
		"right":      {`{"scores":{"1/1":0,"2/1":6.5,"3/1":10}}`, nil},
		"one short":  {`{"scores":{"1/1":8,"2/1":7}}`, []string{"少了这些画面的分数：3/1"}},
		"a null":     {`{"scores":{"1/1":8,"2/1":7,"3/1":null}}`, []string{"少了这些画面的分数：3/1"}},
		"one more":   {`{"scores":{"1/1":8,"2/1":7,"3/1":1,"9/9":3}}`, []string{"没有这些画面，不要给分：9/9"}},
		"off scale":  {`{"scores":{"1/1":-1,"2/1":10.5,"3/1":1}}`, []string{"分数要在 0 到 10 之间：1/1、2/1"}},
		"two wrongs": {`{"scores":{"1/1":11,"2/1":7}}`, []string{"少了这些画面的分数：3/1", "分数要在 0 到 10 之间：1/1"}},
	} {
		scores, reasons := CheckVenusScores(json.RawMessage(c.answer), shown)
		if !slices.Equal(reasons, c.reasons) || (reasons == nil) != (len(scores) == 3) {
			t.Errorf("%s: %v, %q", name, scores, reasons)
		}
	}
	for _, answer := range []string{``, `[]`, `{}`, `{"scores":null}`, `{"scores":{"1/1":"八"}}`, `null`} {
		if _, reasons := CheckVenusScores(json.RawMessage(answer), shown); len(reasons) != 1 {
			t.Errorf("%s: %q", answer, reasons)
		}
	}
	// A long list is counted, and the model's own text cut short.
	if _, reasons := CheckVenusScores(json.RawMessage(`{"scores":{"`+strings.Repeat("长", 500)+`":1}}`), numbered(40)); len(reasons) != 2 ||
		!strings.HasSuffix(reasons[0], " 等 40 个") || len([]rune(reasons[1])) > 40 {
		t.Errorf("a long list: %q", reasons)
	}
}

func TestGroupsNameKeptPicturesOnce(t *testing.T) {
	kept := numbered(4)
	for name, c := range map[string]struct {
		answer  string
		groups  int
		reasons []string
	}{
		"none":          {`{"groups":[]}`, 0, nil},
		"right":         {`{"groups":[["2/1","1/1"],["3/1","4/1"]]}`, 2, nil},
		"alone":         {`{"groups":[["2/1"],[]]}`, 0, nil},
		"not kept":      {`{"groups":[["2/1","7/1"]]}`, 0, []string{"这些画面不在留下的画面里：7/1"}},
		"in two groups": {`{"groups":[["2/1","1/1"],["1/1","4/1"]]}`, 0, []string{"一个画面只能在一组里出现一次：1/1"}},
		"twice in one":  {`{"groups":[["2/1","2/1"]]}`, 0, []string{"一个画面只能在一组里出现一次：2/1"}},
	} {
		groups, reasons := CheckVenusGroups(json.RawMessage(c.answer), kept)
		if len(groups) != c.groups || !slices.Equal(reasons, c.reasons) {
			t.Errorf("%s: %v, %q", name, groups, reasons)
		}
	}
	for _, answer := range []string{``, `{}`, `{"groups":null}`, `{"groups":["1/1"]}`} {
		if _, reasons := CheckVenusGroups(json.RawMessage(answer), kept); len(reasons) != 1 {
			t.Errorf("%s: %q", answer, reasons)
		}
	}
}

func TestPickedAreTheBestFirstWithoutRepeats(t *testing.T) {
	pictures := numbered(6)
	scores := map[string]float64{"1/1": 6, "2/1": 9, "3/1": 5.9, "4/1": 9, "5/1": 0, "6/1": 7}
	kept := VenusKept(pictures, scores)
	if got := idsOf(kept); !slices.Equal(got, []string{"1/1", "2/1", "4/1", "6/1"}) {
		t.Fatalf("kept %v", got)
	}
	// The model keeps the first of a group, whatever the scores say.
	picked := VenusPickedOf(pictures, scores, kept, [][]string{{"1/1", "4/1"}})
	if !slices.Equal(picked.Good, []string{"2/1", "6/1", "1/1"}) || !slices.Equal(picked.Rest, []string{"3/1", "5/1"}) {
		t.Fatalf("picked %+v", picked)
	}
}

func idsOf(pictures []VenusPicture) []string {
	var ids []string
	for _, picture := range pictures {
		ids = append(ids, picture.ID)
	}
	return ids
}

// Past one request's worth, the best 900 are compared, in shooting order.
func TestAtMostOneRequestOfPicturesIsCompared(t *testing.T) {
	pictures := numbered(1000)
	scores := map[string]float64{}
	for i, picture := range pictures {
		scores[picture.ID] = 6
		if i >= 200 {
			scores[picture.ID] = 8
		}
	}
	kept := VenusKept(pictures, scores)
	if len(kept) != 900 || kept[0].ID != "1/1" || kept[99].ID != "100/1" || kept[100].ID != "201/1" || kept[899].ID != "1000/1" {
		t.Fatalf("kept %d from %s", len(kept), kept[0].ID)
	}
	if picked := VenusPickedOf(pictures, scores, kept, nil); len(picked.Good) != 900 || len(picked.Rest) != 0 {
		t.Fatalf("good %d, rest %d", len(picked.Good), len(picked.Rest))
	}
}

// The planner's tests read the same sample.
func TestTheSampleAnswersHold(t *testing.T) {
	data, err := os.ReadFile("testdata/picture-rounds.json")
	if err != nil {
		t.Fatal(err)
	}
	type step struct {
		Pictures []struct{ ID string }
		Kept     []string
	}
	var sample struct {
		Next struct{ Score, Dedup step }
		// Each part's answer is the planner's request.
		Answer struct {
			Score, Dedup struct{ Answer json.RawMessage }
			Rejected     struct{ Reasons []string }
		}
	}
	if err := json.Unmarshal(data, &sample); err != nil {
		t.Fatal(err)
	}
	var shown []VenusPicture
	for _, picture := range sample.Next.Score.Pictures {
		shown = append(shown, VenusPicture{ID: picture.ID})
	}
	scores, reasons := CheckVenusScores(sample.Answer.Score.Answer, shown)
	if reasons != nil {
		t.Fatalf("the scores: %q", reasons)
	}
	kept := VenusKept(shown, scores)
	if !slices.Equal(idsOf(kept), sample.Next.Dedup.Kept) {
		t.Fatalf("kept %v, the sample %v", idsOf(kept), sample.Next.Dedup.Kept)
	}
	groups, reasons := CheckVenusGroups(sample.Answer.Dedup.Answer, kept)
	if reasons != nil {
		t.Fatalf("the groups: %q", reasons)
	}
	if picked := VenusPickedOf(shown, scores, kept, groups); !slices.Equal(picked.Good, []string{"1/1", "3/1"}) {
		t.Fatalf("picked %+v", picked)
	}
	short := strings.Replace(string(sample.Answer.Score.Answer), `"3/1"`, `"1/1"`, 1)
	if _, reasons := CheckVenusScores(json.RawMessage(short), shown); !slices.Equal(reasons, sample.Answer.Rejected.Reasons) {
		t.Fatalf("one short: %q, the sample %q", reasons, sample.Answer.Rejected.Reasons)
	}
}
