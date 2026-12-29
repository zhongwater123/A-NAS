package domain

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
)

// Picking a Venus film's shots by their pictures
// (docs/specs/venus-pick-by-pictures.md, 方案 3 and 技术设计): one picture a
// beat, its first key frame, which the model scores and then groups by what
// repeats. The rules of the two answers are here; asking for them, the
// frames and keeping the answers are app's (app/venuspictures.go).

const (
	// VenusSheetPictures is how many pictures one sheet shows.
	VenusSheetPictures = 9
	// VenusBatchPictures is how many pictures one request to the model may
	// hold: fifty sheets. The model took a request of 28 MB and refused one
	// of 35, and base64 makes a sheet a third larger, so that fifty of
	// VenusSheetBytes are some 27 MB.
	VenusBatchPictures = 50 * VenusSheetPictures
	// VenusSheetBytes is the most a sheet's JPEG may have.
	VenusSheetBytes = 400_000
	// VenusGoodScore is the least score a picture stays with. It is not
	// lowered when few pictures reach it.
	VenusGoodScore = 6.0
	venusMostScore = 10.0
	// VenusBlurredScore is the most a blurred picture has, as the scoring
	// rules say of 不清晰 (ai/anas_videocut/prompts/venus-score.md).
	VenusBlurredScore = 5.0
	// venusNamed is how many pictures a reason names before it only counts.
	venusNamed = 30
)

// VenusPicture is a beat as the model sees it: the frame at At, the beat's
// first key frame. ID is what the model and the planner call it, 段/拍: the
// card's place in the catalog and the beat's in the card, both from 1.
// Seconds is how long the beat lasts and Source its whole video. Beat, Video
// and ObjectID, the content of the video, never leave VideoCut.
type VenusPicture struct {
	ID, Beat, Video, ObjectID string
	At, Seconds, Source       float64
}

// VenusPicturesOf are the pictures of the catalog's beats in shooting order:
// the same beats filling takes clips from, whatever their orientation. The
// catalog already leaves out the cards of poor quality and keeps every card
// of the starred videos. ObjectID is left empty: filling does not know it.
func VenusPicturesOf(in VenusFillInput) []VenusPicture {
	place := make(map[string]int, len(in.Catalog))
	for i, card := range in.Catalog {
		place[card] = i + 1
	}
	clips, _ := venusClips(in)
	pictures := make([]VenusPicture, 0, len(clips))
	for _, clip := range clips {
		card, n, ok := SplitBeat(clip.beat)
		if !ok {
			continue
		}
		pictures = append(pictures, VenusPicture{ID: BeatID(strconv.Itoa(place[card]), n), Beat: clip.beat, Video: clip.video,
			At: in.Cards[card].Times[n-1], Seconds: clip.end - clip.start, Source: in.Videos[clip.video].Duration})
	}
	return pictures
}

// VenusPictureBatches are the pictures as they are scored, in shooting
// order, one request each.
func VenusPictureBatches(pictures []VenusPicture) [][]VenusPicture {
	return slices.Collect(slices.Chunk(pictures, VenusBatchPictures))
}

// VenusPictureSheets are the pictures sheet by sheet, in their order.
func VenusPictureSheets(pictures []VenusPicture) [][]VenusPicture {
	return slices.Collect(slices.Chunk(pictures, VenusSheetPictures))
}

// CheckVenusScores reads the answer to a scoring request: every picture
// scored, none that was not shown, each from 0 to 10. The reasons say what
// is wrong in words the model can act on; none means the scores hold.
func CheckVenusScores(answer json.RawMessage, shown []VenusPicture) (map[string]float64, []string) {
	var said struct {
		// Pointers, so that a null is not a 0.
		Scores map[string]*float64 `json:"scores"`
	}
	if err := json.Unmarshal(answer, &said); err != nil || said.Scores == nil {
		return nil, []string{`答案要写成 {"scores": {"编号": 分数, …}}，分数是数字`}
	}
	scores := make(map[string]float64, len(shown))
	var missing, outside []string
	for _, picture := range shown {
		score, ok := said.Scores[picture.ID]
		switch {
		case !ok || score == nil:
			missing = append(missing, picture.ID)
		case *score < 0 || *score > venusMostScore:
			outside = append(outside, picture.ID)
		default:
			scores[picture.ID] = *score
		}
		delete(said.Scores, picture.ID)
	}
	unknown := slices.Sorted(maps.Keys(said.Scores))
	var reasons []string
	reasons = appendNamed(reasons, "少了这些画面的分数", missing)
	reasons = appendNamed(reasons, "没有这些画面，不要给分", unknown)
	reasons = appendNamed(reasons, "分数要在 0 到 10 之间", outside)
	if len(reasons) > 0 {
		return nil, reasons
	}
	return scores, nil
}

// CapBlurred scores the pictures named, which are blurred, at most
// VenusBlurredScore.
func CapBlurred(scores map[string]float64, blurred []string) {
	for _, id := range blurred {
		scores[id] = min(scores[id], VenusBlurredScore)
	}
}

// VenusKept are the pictures that stay by their scores, in shooting order.
// Past what one request can hold, those with the highest scores stay: every
// picture kept is compared with every other.
func VenusKept(pictures []VenusPicture, scores map[string]float64) []VenusPicture {
	kept := bestFirst(pictures, scores, func(score float64) bool { return score >= VenusGoodScore })
	if len(kept) > VenusBatchPictures {
		kept = kept[:VenusBatchPictures]
	}
	stays := make(map[string]bool, len(kept))
	for _, picture := range kept {
		stays[picture.ID] = true
	}
	var ordered []VenusPicture
	for _, picture := range pictures {
		if stays[picture.ID] {
			ordered = append(ordered, picture)
		}
	}
	return ordered
}

// CheckVenusGroups reads the answer to a deduplication request: groups of
// pictures that repeat, the one to keep first. Each picture is among those
// kept by their scores and in one group at most.
func CheckVenusGroups(answer json.RawMessage, kept []VenusPicture) ([][]string, []string) {
	var said struct {
		Groups *[][]string `json:"groups"`
	}
	if err := json.Unmarshal(answer, &said); err != nil || said.Groups == nil {
		return nil, []string{`答案要写成 {"groups": [["留下的编号", "重复的编号", …], …]}，没有重复的画面时 groups 是空的列表`}
	}
	stays := make(map[string]bool, len(kept))
	for _, picture := range kept {
		stays[picture.ID] = true
	}
	groups := [][]string{}
	seen := map[string]bool{}
	var unknown, twice []string
	for _, group := range *said.Groups {
		for _, id := range group {
			switch {
			case !stays[id]:
				unknown = append(unknown, id)
			case seen[id]:
				twice = append(twice, id)
			}
			seen[id] = true
		}
		if len(group) > 1 {
			groups = append(groups, group)
		}
	}
	var reasons []string
	reasons = appendNamed(reasons, "这些画面不在留下的画面里", unknown)
	reasons = appendNamed(reasons, "一个画面只能在一组里出现一次", twice)
	if len(reasons) > 0 {
		return nil, reasons
	}
	return groups, nil
}

// VenusPicked is what the two answers say of the pictures, by their IDs.
// Good are those that stay, repeats left out; Rest are those scored below
// VenusGoodScore, which fill only the shortest film when Good cannot. Both
// have the highest scores first, equal ones in shooting order. A repeat is
// in neither: a film short of pictures does not show one twice.
type VenusPicked struct {
	Scores     map[string]float64
	Good, Rest []string
}

// VenusPickedOf puts the scores of all the pictures, those kept by them and
// the groups of repeats among those together.
func VenusPickedOf(pictures []VenusPicture, scores map[string]float64, kept []VenusPicture, groups [][]string) VenusPicked {
	repeats := map[string]bool{}
	for _, group := range groups {
		for _, id := range group[1:] {
			repeats[id] = true
		}
	}
	picked := VenusPicked{Scores: scores}
	for _, picture := range bestFirst(kept, scores, func(float64) bool { return true }) {
		if !repeats[picture.ID] {
			picked.Good = append(picked.Good, picture.ID)
		}
	}
	for _, picture := range bestFirst(pictures, scores, func(score float64) bool { return score < VenusGoodScore }) {
		picked.Rest = append(picked.Rest, picture.ID)
	}
	return picked
}

// bestFirst are the pictures whose score take takes, the highest first,
// equal ones in the order given.
func bestFirst(pictures []VenusPicture, scores map[string]float64, take func(float64) bool) []VenusPicture {
	var taken []VenusPicture
	for _, picture := range pictures {
		if take(scores[picture.ID]) {
			taken = append(taken, picture)
		}
	}
	slices.SortStableFunc(taken, func(a, b VenusPicture) int { return cmp.Compare(scores[b.ID], scores[a.ID]) })
	return taken
}

// appendNamed adds a reason that names the pictures it is about, when there
// are any. The names may be the model's own text, so each is cut short.
func appendNamed(reasons []string, why string, ids []string) []string {
	if len(ids) == 0 {
		return reasons
	}
	named := make([]string, 0, min(len(ids), venusNamed))
	for _, id := range ids[:min(len(ids), venusNamed)] {
		runes := []rune(id)
		named = append(named, string(runes[:min(len(runes), 16)]))
	}
	text := why + "：" + strings.Join(named, "、")
	if len(ids) > venusNamed {
		text += fmt.Sprintf(" 等 %d 个", len(ids))
	}
	return append(reasons, text)
}
