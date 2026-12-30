package domain_test

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// tagFootage is a work of n videos of ten seconds, "v1" on, each one card of
// two beats: "v1/1" from its start, "v1/2" from second 5. The film plays the
// first beats of the videos played, two seconds each, the first shot v1's.
func tagFootage(n int, played ...int) *domain.VenusFootage {
	f := &domain.VenusFootage{In: domain.VenusFillInput{Cards: map[string]videocutcompute.CatalogCard{}, Videos: map[string]domain.VenusFillVideo{}},
		Usable: map[string]bool{}, Scores: map[string]float64{}, Repeats: map[string]bool{}, Means: map[string][]float32{}}
	for i := range n {
		id := fmt.Sprintf("v%d", i+1)
		f.In.Cards[id] = videocutcompute.CatalogCard{ID: id, Video: id, Start: 0, End: 10, Times: []float64{1, 5}}
		f.In.Catalog = append(f.In.Catalog, id)
		f.In.Videos[id] = domain.VenusFillVideo{Duration: 10, Width: 1920, Height: 1080}
		f.Usable[id] = true
	}
	f.Film.Centre = domain.VenusCentreSeen
	for i, video := range played {
		id := fmt.Sprintf("v%d", video)
		f.Film.Shots = append(f.Film.Shots, domain.VenusShot{Slot: i + 1, Part: 1, Start: float64(2 * i), End: float64(2*i + 2), Beat: id + "/1",
			AssetID: id, SourceDuration: 10, From: 0, To: 2, Speed: 1, Around: new(1.0)})
	}
	return f
}

// hitsOf are the first beats of the videos given as a tag's.
func hitsOf(videos ...int) []domain.VenusTagHit {
	var hits []domain.VenusTagHit
	for _, v := range videos {
		hits = append(hits, domain.VenusTagHit{Beat: fmt.Sprintf("v%d/1", v), Score: .8, At: 1})
	}
	return hits
}

func beatsOf(items []domain.VenusCandidate) string {
	var beats []string
	for _, item := range items {
		beats = append(beats, item.Beat)
	}
	return strings.Join(beats, " ")
}

func upTo(from, to int) []int {
	var out []int
	for i := from; i <= to; i++ {
		out = append(out, i)
	}
	return out
}

func shownTags(tags []domain.VenusFootageTag) (first, more string) {
	var a, b []string
	for _, tag := range tags {
		if tag.First {
			a = append(a, fmt.Sprintf("%s%d", tag.Name, tag.Count))
		} else {
			b = append(b, fmt.Sprintf("%s%d", tag.Name, tag.Count))
		}
	}
	return strings.Join(a, " "), strings.Join(b, " ")
}

// The words are the spec's: 17 tags of 87 phrases. A search is for a tag only
// when it is the tag's name or a synonym and nothing else; the page's tests
// read the same sample.
func TestTheWordsOfTheTags(t *testing.T) {
	if phrases := domain.VenusTagPhrases(); len(phrases) != 87 || !slices.Contains(phrases, "三文鱼生鱼片") {
		t.Fatalf("%d phrases", len(phrases))
	}
	raw, err := os.ReadFile("testdata/venus-tags.json")
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Searches []struct{ Text, Tag string }
	}
	if err := json.Unmarshal(raw, &sample); err != nil || len(sample.Searches) == 0 {
		t.Fatalf("sample: %v", err)
	}
	for _, search := range sample.Searches {
		if tag, ok := domain.VenusTagOf(search.Text); tag != search.Tag || ok != (search.Tag != "") {
			t.Errorf("%q is %q, %v; want %q", search.Text, tag, ok, search.Tag)
		}
	}
}

// A picture has a tag when any of its phrases finds it on the search's own
// line for a picture alone, some 0.704, whatever describes it; and has as
// many tags as it is like. A phrase that did not pass the gate is not given.
func TestWhichPicturesATagHas(t *testing.T) {
	f := tagFootage(3)
	card := f.In.Cards["v3"]
	card.Answer = json.RawMessage(`{"scene":"海边"}`)
	f.In.Cards["v3"] = card
	windows := map[string][][2]float64{}
	for _, id := range f.In.Catalog {
		for at := 0.0; at < 10; at += 2 {
			windows[id] = append(windows[id], [2]float64{at, at + 2})
		}
	}
	hit := func(video string, start, score float64) domain.VenusWindowHit {
		return domain.VenusWindowHit{Video: video, Start: start, End: start + 2, Score: score}
	}
	hits := domain.VenusTagHits(domain.VenusSearchInput{In: f.In, Windows: windows}, map[string][]domain.VenusWindowHit{
		"虾":    {hit("v1", 6, .75), hit("v2", 0, .705), hit("v3", 0, .70)},
		"火锅":   {hit("v1", 8, .78)},
		"海边沙滩": {hit("v1", 6, .72), hit("v3", 0, .73)},
	})
	want := map[string][]domain.VenusTagHit{
		"美食": {{Beat: "v1/2", Score: .78, At: 9}, {Beat: "v2/1", Score: .705, At: 1}},
		"海":  {{Beat: "v3/1", Score: .73, At: 1}, {Beat: "v1/2", Score: .72, At: 7}},
	}
	if len(hits) != len(want) || !slices.Equal(hits["美食"], want["美食"]) || !slices.Equal(hits["海"], want["海"]) {
		t.Fatalf("tags %+v, want %+v", hits, want)
	}
}

// Tags show by how many videos have them, most first, four beside 精选; a
// video counts once, a repeat and a video that cannot be used not at all.
func TestTagsShowByTheirVideos(t *testing.T) {
	f := tagFootage(12, 1)
	for i := range 12 {
		f.Scores[fmt.Sprintf("v%d/1", i+1)] = float64(i) // 7 and more: v8 to v12
		f.Scores[fmt.Sprintf("v%d/2", i+1)] = 9
	}
	hits := map[string][]domain.VenusTagHit{
		"公路": hitsOf(upTo(1, 9)...), "森林": hitsOf(upTo(1, 8)...), "船": hitsOf(upTo(1, 7)...), "建筑": hitsOf(upTo(1, 6)...),
		"日落": hitsOf(upTo(1, 5)...), "瀑布": hitsOf(upTo(1, 3)...), "夜景": append(hitsOf(2, 3, 4, 5), domain.VenusTagHit{Beat: "v2/2", Score: .9, At: 6}),
	}
	f.Repeats["v9/1"], f.Usable["v7"] = true, false
	first, more := shownTags(f.Tags(hits))
	// v7 is left out of 公路, 森林 and 船; v9/1 repeats; 瀑布 has only two
	// videos the film does not use.
	if first != "精选11 公路7 森林7 建筑6 船6" || more != "日落5 夜景4" {
		t.Fatalf("shown %q, more %q", first, more)
	}
	// Turning to another shot moves nothing: only the film's own use counts.
	if tags := f.Tags(nil); len(tags) != 1 || tags[0].Name != "精选" || !tags[0].First {
		t.Fatalf("without hits: %+v", tags)
	}
	f.Scores = nil
	if tags := f.Tags(nil); tags == nil || len(tags) != 0 {
		t.Fatalf("a work with no scores: %+v", tags)
	}
}

// 人物 and 美食 are among the first four once more than three videos have
// them, in their place by number, though the film uses them all; with three
// they are as any other tag.
func TestPeopleAndFoodShowAtOnce(t *testing.T) {
	f := tagFootage(12, 1, 2, 3, 4)
	hits := map[string][]domain.VenusTagHit{
		"公路": hitsOf(upTo(1, 12)...), "森林": hitsOf(upTo(1, 11)...), "船": hitsOf(upTo(1, 10)...), "建筑": hitsOf(upTo(1, 9)...),
		"美食": hitsOf(1, 2, 3, 4), "人物": hitsOf(upTo(1, 11)...),
	}
	if first, more := shownTags(f.Tags(hits)); first != "公路12 人物11 森林11 美食4" || more != "船10 建筑9" {
		t.Fatalf("shown %q, more %q", first, more)
	}
	hits["美食"] = hitsOf(5, 6, 7)
	if first, more := shownTags(f.Tags(hits)); first != "公路12 人物11 森林11 船10" || more != "建筑9 美食3" {
		t.Fatalf("three videos of food: shown %q, more %q", first, more)
	}
	hits["美食"] = hitsOf(1, 6, 7)
	if first, more := shownTags(f.Tags(hits)); strings.Contains(first+more, "美食") {
		t.Fatalf("two of the three used, and still shown: %q, more %q", first, more)
	}
}

// Of 雪山 and 山, and of 海 and 湖, only the one with more videos shows. A
// search for the other still gives its own.
func TestOnlyOneOfTwinTagsShows(t *testing.T) {
	f := tagFootage(8, 1)
	hits := map[string][]domain.VenusTagHit{"雪山": hitsOf(2, 3, 4), "山": hitsOf(2, 3, 4, 5), "海": hitsOf(4, 5, 6), "湖": hitsOf(6, 7, 8)}
	if first, more := shownTags(f.Tags(hits)); first != "山4 海3" || more != "" {
		t.Fatalf("shown %q, more %q", first, more)
	}
	if got := beatsOf(f.Tagged(1, "雪山", hits)); got != "v2/1 v3/1 v4/1" {
		t.Fatalf("雪山 = %s", got)
	}
}

// A tag's pictures: those of videos the film does not use first, then of its
// orientation, then the best scored, then the most like the tag. One a
// video, all of them; never the shot's own video nor what was deleted from
// it. A beat the film plays shows only where its video has no other.
func TestThePicturesOfATag(t *testing.T) {
	f := tagFootage(12, 1, 2, 3)
	upright := f.In.Videos["v4"]
	upright.Width, upright.Height = upright.Height, upright.Width
	f.In.Videos["v4"] = upright
	f.Scores = map[string]float64{"v2/1": 9, "v3/1": 9, "v3/2": 4, "v4/1": 9, "v5/1": 5, "v6/1": 8, "v7/1": 5, "v8/1": 3, "v8/2": 7, "v10/1": 9}
	f.Repeats["v10/1"] = true
	f.Film.Blocked = [][]string{{"v11/1"}}
	hits := map[string][]domain.VenusTagHit{"美食": append(hitsOf(1, 2, 3, 4, 5, 6, 8, 9, 10, 11), domain.VenusTagHit{Beat: "v3/2", Score: .72, At: 6},
		domain.VenusTagHit{Beat: "v7/1", Score: .9, At: 1}, domain.VenusTagHit{Beat: "v8/2", Score: .71, At: 9.5})}
	items := f.Tagged(1, "美食", hits)
	// v6 8, v8 by its better beat 7, v7 before v5 at 5, v9 without a score;
	// the upright v4; then the film's v2, whose only beat it plays, and v3 by
	// the one it does not.
	if got := beatsOf(items); got != "v6/1 v8/2 v7/1 v5/1 v9/1 v4/1 v2/1 v3/2" {
		t.Fatalf("美食 = %s", got)
	}
	// Around the frame the tag was found at, inside the video.
	if at := items[1]; at.At == nil || *at.At != 9.5 || at.From != 8 || at.To != 10 || at.Duration != 2 || at.Fitted || !items[5].Fitted {
		t.Fatalf("v8/2 = %+v", at)
	}
	// 精选 is of every picture scored 7 or more, around the frame scored.
	best := f.Tagged(1, "精选", nil)
	if got := beatsOf(best); got != "v6/1 v8/2 v4/1 v2/1 v3/1" {
		t.Fatalf("精选 = %s", got)
	}
	if best[1].At != nil || best[1].From != 4 || best[1].To != 6 {
		t.Fatalf("v8/2 in 精选 = %+v", best[1])
	}
	// No tag that shows opens empty, whichever shot is adjusted.
	for slot := range f.Film.Shots {
		for _, tag := range f.Tags(hits) {
			if len(f.Tagged(slot+1, tag.Name, hits)) == 0 {
				t.Errorf("shot %d: %s is empty", slot+1, tag.Name)
			}
		}
	}
}

// A shot's candidates: the good pictures not in the film first, the most
// like the shot among them first; repeats and low scores only make up six.
func TestTheCandidatesMostLikeAShot(t *testing.T) {
	f := tagFootage(12, 1, 2)
	for i := 3; i <= 9; i++ {
		// The larger the number the more alike.
		f.Means[fmt.Sprintf("v%d/1", i)] = []float32{float32(i), 10}
		f.Scores[fmt.Sprintf("v%d/1", i)] = 8
	}
	f.Means["v1/1"], f.Means["v2/2"] = []float32{1, 0}, []float32{100, 10}
	f.Scores["v2/2"] = 8
	f.Film.Good = []string{"v1/1", "v2/1", "v2/2", "v3/1", "v4/1", "v5/1", "v6/1"}
	f.Repeats["v7/1"] = true // the film is of v7's scene already: not good
	f.Scores["v8/1"] = 5
	f.Means["v10/1"] = []float32{50, 10} // the most alike, never scored
	items, ok := f.Alike(1)
	// v3 to v6 are good and unused; v2 is good but its video is in the film;
	// then the others by likeness, those with a score first.
	if got := beatsOf(items); !ok || got != "v6/1 v5/1 v4/1 v3/1 v2/2 v9/1" {
		t.Fatalf("alike = %s, %v", got, ok)
	}
	if items[0].At != nil || items[0].From != 0 || items[0].To != 2 {
		t.Fatalf("v6/1 = %+v", items[0])
	}
	// Deleted from the shot, or no longer usable: never there.
	f.Film.Blocked = [][]string{{"v6/1", "v6/2"}}
	f.Usable["v5"] = false
	if items, _ = f.Alike(1); beatsOf(items) != "v4/1 v3/1 v2/2 v9/1 v8/1 v7/1" {
		t.Fatalf("without v5 and v6: %s", beatsOf(items))
	}
	// Another orientation comes after the film's own, before the video used.
	upright := f.In.Videos["v4"]
	upright.Width, upright.Height = upright.Height, upright.Width
	f.In.Videos["v4"] = upright
	if items, _ = f.Alike(1); !strings.HasPrefix(beatsOf(items), "v3/1 v4/1 v2/2") {
		t.Fatalf("v4 upright: %s", beatsOf(items))
	}
	// Moved to the end of its video, the shot shows its second beat.
	f.Film.Shots[0].From, f.Film.Shots[0].To = 7, 9
	if _, ok := f.Alike(1); ok {
		t.Fatal("ranked by a beat whose picture is not known")
	}
	f.Means["v1/2"] = []float32{0, 1}
	if items, ok = f.Alike(1); !ok || !strings.HasPrefix(beatsOf(items), "v3/1 v4/1") {
		t.Fatalf("by the second beat: %s, %v", beatsOf(items), ok)
	}
}
