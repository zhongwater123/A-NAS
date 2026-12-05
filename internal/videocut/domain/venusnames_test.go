package domain_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// spaced cuts a text at its spaces, a word ending in a digit a numeral and
// 走 a verb, the rest nouns.
func spaced(text string) []domain.VenusWord {
	var words []domain.VenusWord
	for w := range strings.FieldsSeq(text) {
		pos := "n"
		switch {
		case w == "走":
			pos = "v"
		case strings.ContainsAny(w, "0123456789"):
			pos = "m"
		}
		words = append(words, domain.VenusWord{Text: w, Pos: pos})
	}
	return words
}

func describe(t *testing.T, in domain.VenusFillInput, card string, whats ...string) {
	t.Helper()
	type beat struct {
		What string `json:"what"`
	}
	beats := make([]beat, len(whats))
	for i, w := range whats {
		beats[i] = beat{w}
	}
	raw, err := json.Marshal(map[string]any{"beats": beats})
	if err != nil {
		t.Fatal(err)
	}
	c := in.Cards[card]
	c.Answer = raw
	in.Cards[card] = c
}

// A part is named by the noun most often in its shots' descriptions, the
// first among those as often; 段落 N with none. {标签} is the project's most
// often noun, 海 with none (G6).
func TestPartsAreNamedByTheirMostOftenNoun(t *testing.T) {
	in := fillInput(t, 20, 20, 20)
	describe(t, in, "v1-0", "人 走 沙滩", "沙滩 画面")
	describe(t, in, "v2-0", "山 1", "山 走")
	describe(t, in, "v3-0", "走", "走 2")
	whats := domain.VenusBeatWhats(in.Cards)
	if whats["v1-0/2"] != "沙滩 画面" || whats["v3-0/1"] != "走" {
		t.Fatalf("whats %v", whats)
	}
	shots := []domain.VenusShot{
		{Part: 1, Beat: "v1-0/1"}, {Part: 1, Beat: "v1-0/2"},
		{Part: 2, Beat: "v2-0/1"}, {Part: 2, Beat: "v1-0/1"}, {Part: 2, Beat: "v2-0/2"},
		{Part: 3, Beat: "v3-0/1"}, {Part: 3, Beat: "v3-0/2"},
	}
	in.Music.Parts = append(in.Music.Parts, in.Music.Parts[0])
	got := domain.VenusPartLabels(in.Music, shots, whats, spaced)
	if want := []string{"沙滩", "山", "段落 3"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
	if tag := domain.VenusTag(in.Catalog, in.Cards, whats, spaced); tag != "沙滩" && tag != "山" {
		t.Fatalf("tag %q", tag)
	}
	// 沙滩 and 山 twice each: 沙滩 came first.
	if tag := domain.VenusTag(in.Catalog, in.Cards, whats, spaced); tag != "沙滩" {
		t.Fatalf("tag %q, want the first of those as often", tag)
	}
	if tag := domain.VenusTag(in.Catalog, in.Cards, map[string]string{}, spaced); tag != domain.VenusTagDefault {
		t.Fatalf("tag of no descriptions %q", tag)
	}
}
