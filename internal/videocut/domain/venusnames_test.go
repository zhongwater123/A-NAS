package domain_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// spaced cuts a text at its spaces. A word may say its part of speech
// (门票/n); otherwise one with a digit is a numeral, 走 a verb, the rest
// nouns.
func spaced(text string) []domain.VenusWord {
	var words []domain.VenusWord
	for w := range strings.FieldsSeq(text) {
		w, pos, tagged := strings.Cut(w, "/")
		switch {
		case tagged:
		case w == "走":
			pos = "v"
		case strings.ContainsAny(w, "0123456789"):
			pos = "m"
		default:
			pos = "n"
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

// #952 P2-8: a portrait film's first part was named 卡, the segmenter
// cutting 门票卡 into 门票 and 卡. One character after a noun ends that
// noun; names and morphemes name nothing.
func TestAPartIsNotNamedByACharacterCutOffANoun(t *testing.T) {
	in := fillInput(t, 20, 20, 20)
	describe(t, in, "v1-0", "门票/n 卡/n 在/p 桌上/s", "手/n 拿/v 门票/n 卡/n")
	describe(t, in, "v2-0", "卡顿/nrt 的/uj 卡其/nr 色/ng", "卡顿/nrt 色/ng")
	whats := domain.VenusBeatWhats(in.Cards)
	shots := []domain.VenusShot{
		{Part: 1, Beat: "v1-0/1"}, {Part: 1, Beat: "v1-0/2"},
		{Part: 2, Beat: "v2-0/1"}, {Part: 2, Beat: "v2-0/2"},
	}
	got := domain.VenusPartLabels(in.Music, shots, whats, spaced)
	if want := []string{"门票卡", "段落 2"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
	// 海 alone is still a name, after a noun too: 沙滩 海 is not 沙滩海.
	describe(t, in, "v3-0", "人/n 在/p 海/n 里/f", "沙滩/n 海/n")
	shots = []domain.VenusShot{{Part: 1, Beat: "v3-0/1"}, {Part: 1, Beat: "v3-0/2"}}
	if got := domain.VenusPartLabels(in.Music, shots, domain.VenusBeatWhats(in.Cards), spaced); got[0] != "海" {
		t.Fatalf("labels %v, want 海 first", got)
	}
}

// #980 review: an end joins a noun proper once, not a place: 门票 卡 票 is
// 门票卡, 桌上 卡 is 桌上; the end left over is no noun.
func TestAnEndJoinsOneNounOnce(t *testing.T) {
	in := fillInput(t, 20, 20, 20)
	describe(t, in, "v4-0", "门票/n 卡/n 票/n", "桌上/s 卡/n")
	shots := []domain.VenusShot{{Part: 1, Beat: "v4-0/1"}, {Part: 2, Beat: "v4-0/2"}}
	got := domain.VenusPartLabels(in.Music, shots, domain.VenusBeatWhats(in.Cards), spaced)
	if want := []string{"门票卡", "桌上"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
	// An end joining nothing counts for nothing: not 卡, twice here.
	describe(t, in, "v5-0", "钱包/n 里/f 的/uj 卡/n", "桌上/s 卡/n")
	shots = []domain.VenusShot{{Part: 1, Beat: "v5-0/1"}, {Part: 1, Beat: "v5-0/2"}}
	if got := domain.VenusPartLabels(in.Music, shots, domain.VenusBeatWhats(in.Cards), spaced); got[0] != "钱包" {
		t.Fatalf("labels %v, want 钱包 first", got)
	}
}
