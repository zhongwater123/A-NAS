package domain

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

// The last question of a round that picks a Venus film by its pictures
// (docs/specs/venus-pick-by-pictures.md, 方案 4 and 5): how long a film the
// pictures kept can fill, which of them the member's VNAS picks from, and
// what its answer has to hold. Asking and keeping are app's
// (app/venusfilm.go).

// Limits of a film's answer, in characters; the prompt
// (ai/anas_videocut/prompts/venus-film.md) says the same.
const (
	venusDesignRunes  = 300
	venusSummaryRunes = 120
)

// VenusPickedFilm is what a film is cut from: the length the pictures fill with
// its music, the pictures the model was given with their scores, and, once
// it answered, those it picked. The answer taken is kept whole, so that the
// steps after it and the pages of a film made read what was settled then
// and work none of it out again.
type VenusPickedFilm struct {
	// Model gave the scores, and is asked for the film.
	Model  string      `json:"model"`
	Length VenusLength `json:"length"`
	Music  VenusMusic  `json:"music"`
	// Shortened: the film is shorter than the length asked for. Spare is
	// how many of its shots take a picture scored below VenusGoodScore.
	Shortened bool `json:"shortened,omitempty"`
	Spare     int  `json:"spare,omitempty"`
	// Pictures are those the model picks from, in shooting order; Good the
	// IDs of those kept, the best first, the best one of each starred video
	// among them whatever its score. The spare ones are only in Pictures.
	Pictures []VenusPicture     `json:"pictures"`
	Good     []string           `json:"good"`
	Scores   map[string]float64 `json:"scores"`
	// Starred are the IDs of each starred video's pictures: the film shows
	// one of each at least.
	Starred [][]string `json:"starred,omitempty"`
	// Design and Parts are the answer.
	Design string          `json:"design,omitempty"`
	Parts  []VenusFilmPart `json:"parts,omitempty"`
}

// VenusFilmPart is what the model picked for a part: one picture a slot, in
// the order they play.
type VenusFilmPart struct {
	Summary  string   `json:"summary"`
	Pictures []string `json:"pictures"`
}

// VenusPickedFilmOf settles the length pictures fill, for a film of wanted,
// and which of them the model picks from. starred are the starred videos,
// each once.
func VenusPickedFilmOf(pictures []VenusPicture, picked VenusPicked, lengths []VenusLengthMusic, wanted VenusLength, starred []string) VenusPickedFilm {
	best := bestFirst(pictures, picked.Scores, func(float64) bool { return true })
	good := map[string]bool{}
	// One request holds so many, those of the starred videos too.
	for _, id := range picked.Good[:min(len(picked.Good), VenusBatchPictures-len(starred))] {
		good[id] = true
	}
	stars := 0
	for _, video := range starred {
		own := slices.DeleteFunc(slices.Clone(best), func(picture VenusPicture) bool { return picture.Video != video })
		if len(own) == 0 {
			continue
		}
		stars++
		// Its best one; of several as good, one kept already.
		top := picked.Scores[own[0].ID]
		if !slices.ContainsFunc(own, func(picture VenusPicture) bool { return picked.Scores[picture.ID] == top && good[picture.ID] }) {
			good[own[0].ID] = true
		}
	}
	rest := slices.DeleteFunc(slices.Clone(picked.Rest), func(id string) bool { return good[id] })
	fitted := VenusFit(lengths, wanted, len(good), len(rest), stars)
	film := VenusPickedFilm{Length: fitted.Length, Music: fitted.Music, Shortened: fitted.Shortened, Spare: fitted.Spare, Scores: map[string]float64{}}
	for _, picture := range best {
		if good[picture.ID] {
			film.Good = append(film.Good, picture.ID)
		}
	}
	rest = rest[:min(fitted.Spare, len(rest))]
	for _, picture := range pictures {
		if good[picture.ID] || slices.Contains(rest, picture.ID) {
			film.Pictures = append(film.Pictures, picture)
			film.Scores[picture.ID] = picked.Scores[picture.ID]
		}
	}
	for _, video := range starred {
		var row []string
		for _, picture := range film.Pictures {
			if picture.Video == video {
				row = append(row, picture.ID)
			}
		}
		if len(row) > 0 {
			film.Starred = append(film.Starred, row)
		}
	}
	return film
}

// FewGood reports whether the good pictures did not fill even the shortest
// film: others make up the rest, or it is shorter still for want of any.
func (f VenusPickedFilm) FewGood() bool {
	return f.Spare > 0 || f.Shortened && f.Music.Span.Seconds() < venusShortMin
}

// CheckVenusFilm reads the answer to film's request: a picture for each
// slot of each part, all of them given and none twice, one at least of each
// starred video, and no text too long. The reasons say what is wrong in
// words the model can act on; none means the film returned holds the answer.
func CheckVenusFilm(answer json.RawMessage, film VenusPickedFilm) (VenusPickedFilm, []string) {
	var said struct {
		Design string `json:"design"`
		Parts  *[]struct {
			Summary  string    `json:"summary"`
			Pictures *[]string `json:"pictures"`
		} `json:"parts"`
	}
	shape := `答案要写成 {"design": "主线", "parts": [{"summary": "这一段", "pictures": ["编号", …]}, …]}`
	if err := json.Unmarshal(answer, &said); err != nil || said.Parts == nil {
		return film, []string{shape}
	}
	given := make(map[string]bool, len(film.Pictures))
	for _, picture := range film.Pictures {
		given[picture.ID] = true
	}
	var reasons, unknown, twice []string
	if n := utf8.RuneCountInString(said.Design); n > venusDesignRunes {
		reasons = append(reasons, fmt.Sprintf("design 有 %d 字，不能超过 %d 字", n, venusDesignRunes))
	}
	if len(*said.Parts) != len(film.Music.Parts) {
		reasons = append(reasons, fmt.Sprintf("配乐有 %d 段，parts 给了 %d 段", len(film.Music.Parts), len(*said.Parts)))
	}
	film.Design, film.Parts = strings.TrimSpace(said.Design), nil
	used := map[string]bool{}
	for i, part := range *said.Parts {
		if part.Pictures == nil {
			return film, []string{shape}
		}
		if n := utf8.RuneCountInString(part.Summary); n > venusSummaryRunes {
			reasons = append(reasons, fmt.Sprintf("第 %d 段的 summary 有 %d 字，不能超过 %d 字", i+1, n, venusSummaryRunes))
		}
		if i < len(film.Music.Parts) {
			if want, got := len(film.Music.Parts[i].Slots), len(*part.Pictures); want != got {
				reasons = append(reasons, fmt.Sprintf("第 %d 段要 %d 个画面，给了 %d 个", i+1, want, got))
			}
		}
		for _, id := range *part.Pictures {
			switch {
			case !given[id]:
				unknown = append(unknown, id)
			case used[id]:
				twice = append(twice, id)
			}
			used[id] = true
		}
		film.Parts = append(film.Parts, VenusFilmPart{Summary: strings.TrimSpace(part.Summary), Pictures: *part.Pictures})
	}
	reasons = appendNamed(reasons, "这些画面不在留下的画面里", unknown)
	reasons = appendNamed(reasons, "一个画面全片只能用一次，这些用了不止一次", twice)
	for i, row := range film.Starred {
		if !slices.ContainsFunc(row, func(id string) bool { return used[id] }) {
			reasons = appendNamed(reasons, fmt.Sprintf("星标的第 %d 段视频还没有用到，从这些画面里至少用一个", i+1), row)
		}
	}
	return film, reasons
}

// Fill puts the film into in, what its slots are filled from: its music,
// the beats picked, those kept, and the sentence on each part.
func (f VenusPickedFilm) Fill(in VenusFillInput) VenusFillInput {
	beats := make(map[string]string, len(f.Pictures))
	for _, picture := range f.Pictures {
		beats[picture.ID] = picture.Beat
	}
	in.Music = f.Music
	in.Picked, in.Good, in.Summaries = nil, nil, nil
	for _, part := range f.Parts {
		picked := make([]string, len(part.Pictures))
		for i, id := range part.Pictures {
			picked[i] = beats[id]
		}
		in.Picked = append(in.Picked, picked)
		in.Summaries = append(in.Summaries, part.Summary)
	}
	for _, id := range f.Good {
		in.Good = append(in.Good, beats[id])
	}
	return in
}
