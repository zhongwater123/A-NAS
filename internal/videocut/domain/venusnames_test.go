package domain_test

import (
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

// partsNamed is a film of as many parts as summaries, named.
func partsNamed(summaries ...string) []string {
	music := domain.VenusMusic{Parts: make([]domain.VenusMusicPart, len(summaries))}
	return domain.VenusPartLabels(music, summaries, spaced)
}

// A part is named by the noun most often in the plan's sentence on it, the
// first among those as often; 段落 N with none. {标签} is the whole plan's
// most often noun, 海 with none (G6).
func TestPartsAreNamedByTheirMostOftenNoun(t *testing.T) {
	summaries := []string{"人 走 沙滩 沙滩 画面", "山 1 山 走 人", "走 2", ""}
	got := partsNamed(summaries...)
	if want := []string{"沙滩", "山", "段落 3", "段落 4"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
	// 人, 沙滩 and 山 twice each: 人 came first.
	if tag := domain.VenusTag(summaries, "走", spaced); tag != "人" {
		t.Fatalf("tag %q, want the first of those as often", tag)
	}
	// The main line counts too, and comes after the parts.
	if tag := domain.VenusTag(summaries, "山 海", spaced); tag != "山" {
		t.Fatalf("tag %q, want the main line counted", tag)
	}
	if tag := domain.VenusTag([]string{"湖"}, "山", spaced); tag != "湖" {
		t.Fatalf("tag %q, want the parts' first", tag)
	}
	if tag := domain.VenusTag(nil, "", spaced); tag != domain.VenusTagDefault {
		t.Fatalf("tag of no plan %q", tag)
	}
	// A film whose plan has fewer sentences than its song has parts.
	music := domain.VenusMusic{Parts: make([]domain.VenusMusicPart, 2)}
	if got := domain.VenusPartLabels(music, []string{"湖"}, spaced); !slices.Equal(got, []string{"湖", "段落 2"}) {
		t.Fatalf("labels %v", got)
	}
}

// A plan speaks of films as much as of what is seen; the former names
// nothing.
func TestWordsOfFilmmakingNameNothing(t *testing.T) {
	if got := partsNamed("开场 开场 全貌 寺院", "高潮 航拍 节奏"); !slices.Equal(got, []string{"寺院", "段落 2"}) {
		t.Fatalf("labels %v", got)
	}
	if tag := domain.VenusTag([]string{"结尾 特写"}, "主线 情绪", spaced); tag != domain.VenusTagDefault {
		t.Fatalf("tag %q", tag)
	}
}

// #952 P2-8: a portrait film's first part was named 卡, the segmenter
// cutting 门票卡 into 门票 and 卡. One character after a noun ends that
// noun; names and morphemes name nothing.
func TestAPartIsNotNamedByACharacterCutOffANoun(t *testing.T) {
	got := partsNamed(
		"门票/n 卡/n 在/p 桌上/s 手/n 拿/v 门票/n 卡/n",
		"卡顿/nrt 的/uj 卡其/nr 色/ng 卡顿/nrt 色/ng",
		"热气/n 球/n 和/c 山谷/n 热气/n 球/n",
		// 海 alone is still a name, after a noun too: 沙滩 海 is not 沙滩海.
		"人/n 在/p 海/n 里/f 沙滩/n 海/n",
	)
	if want := []string{"门票卡", "段落 2", "热气球", "海"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
}

// #980 review: an end joins a noun proper once, not a place: 门票 卡 票 is
// 门票卡, 桌上 卡 is 桌上; the end left over is no noun, nor counts as one.
func TestAnEndJoinsOneNounOnce(t *testing.T) {
	got := partsNamed("门票/n 卡/n 票/n", "桌上/s 卡/n", "钱包/n 里/f 的/uj 卡/n 桌上/s 卡/n")
	if want := []string{"门票卡", "桌上", "钱包"}; !slices.Equal(got, want) {
		t.Fatalf("labels %v, want %v", got, want)
	}
}
