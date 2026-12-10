package domain

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus film's part names and {标签} (docs/specs/venus-cut.md M6-3, M8-1,
// D5; docs/architecture/venus-generate.md G6): worked out once, when the
// film is made, from the descriptions of the cards' beats. A part is named
// by the noun most often in its shots' descriptions, 段落 N where there is
// none; {标签} is the noun most often in all the project's descriptions, 海
// where there is none. Pure: the words come from a segmenter handed in.

// VenusTagDefault is {标签} where the descriptions have no noun (M8-1).
const VenusTagDefault = "海"

// VenusWord is a word of a description and its part of speech, as the
// segmenter tags it (ICTCLAS: n… nouns, s places such as 海边).
type VenusWord struct {
	Text, Pos string
}

// VenusSegmenter cuts a description into words.
type VenusSegmenter func(text string) []VenusWord

// venusNameStop are nouns every description may say and none names a part
// by (author's default).
var venusNameStop = map[string]bool{"画面": true, "镜头": true, "视频": true, "场景": true, "背景": true, "前景": true}

// venusNoun reports whether w is a noun a part may be named by: a noun or a
// place word, with a letter in it, not a stop word. Not a person's name (nr,
// nrt, nrfg) nor a morpheme (ng): the segmenter takes 卡顿 and 卡其 for
// names, and 色 alone for a morpheme (#952 P2-8).
func venusNoun(w VenusWord) bool {
	text := strings.TrimSpace(w.Text)
	if text == "" || venusNameStop[text] || !strings.HasPrefix(w.Pos, "n") && w.Pos != "s" ||
		strings.HasPrefix(w.Pos, "nr") || w.Pos == "ng" {
		return false
	}
	return strings.ContainsFunc(text, unicode.IsLetter)
}

// venusNounEnds are the characters that, as nouns of their own right after
// another noun, are its end: the segmenter cuts 门票卡 into 门票 and 卡, and
// a part was named 卡 (#952 P2-8). Only these: 海 after 沙滩 is a noun of
// its own, not 沙滩海 (#980 review).
const venusNounEnds = "卡票证机器站馆店厅院库单费牌"

// venusNouns are the nouns of one description, in order. An end joins a
// noun proper (n…), once: not a place (桌上 卡) nor a noun it already ended
// (门票卡 票, #980 review). One it cannot join is no noun: a part named 卡
// is what #952 P2-8 was (#980 second review).
func venusNouns(text string, segment VenusSegmenter) []string {
	var nouns []string
	joinable := false // the word before was a noun proper, now the last of nouns
	for _, w := range segment(text) {
		if !venusNoun(w) {
			joinable = false
			continue
		}
		word := strings.TrimSpace(w.Text)
		if utf8.RuneCountInString(word) == 1 && strings.Contains(venusNounEnds, word) {
			if joinable {
				nouns[len(nouns)-1] += word
			}
			joinable = false
			continue
		}
		nouns = append(nouns, word)
		joinable = strings.HasPrefix(w.Pos, "n")
	}
	return nouns
}

// VenusBeatWhats are what each beat of the cards shows, by beat id, from
// each card's description; a card without one says nothing.
func VenusBeatWhats(cards map[string]videocutcompute.CatalogCard) map[string]string {
	whats := map[string]string{}
	for id, card := range cards {
		var about struct {
			Beats []struct {
				What string `json:"what"`
			} `json:"beats"`
		}
		if json.Unmarshal(card.Answer, &about) != nil {
			continue
		}
		for k, beat := range about.Beats {
			whats[BeatID(id, k+1)] = beat.What
		}
	}
	return whats
}

// venusMostNoun is the noun most often in texts, the first to appear among
// those as often; false when there is none.
func venusMostNoun(texts []string, segment VenusSegmenter) (string, bool) {
	counts := map[string]int{}
	var order []string
	for _, text := range texts {
		if strings.TrimSpace(text) == "" {
			continue
		}
		for _, word := range venusNouns(text, segment) {
			if counts[word] == 0 {
				order = append(order, word)
			}
			counts[word]++
		}
	}
	best := ""
	for _, word := range order {
		if best == "" || counts[word] > counts[best] {
			best = word
		}
	}
	return best, best != ""
}

// VenusPartLabels are the film's part names, one a part in order: the noun
// most often in the descriptions of its shots' beats, 段落 N where none.
func VenusPartLabels(music VenusMusic, shots []VenusShot, whats map[string]string, segment VenusSegmenter) []string {
	labels := make([]string, len(music.Parts))
	for p := range music.Parts {
		var texts []string
		for _, shot := range shots {
			if shot.Part == p+1 {
				texts = append(texts, whats[shot.Beat])
			}
		}
		if word, ok := venusMostNoun(texts, segment); ok {
			labels[p] = word
		} else {
			labels[p] = fmt.Sprintf("段落 %d", p+1)
		}
	}
	return labels
}

// VenusTag is {标签}: the noun most often in the descriptions of the
// catalog's beats, in its order; 海 where there is none.
func VenusTag(catalog []string, cards map[string]videocutcompute.CatalogCard, whats map[string]string, segment VenusSegmenter) string {
	var texts []string
	for _, id := range catalog {
		for k := range cards[id].Times {
			texts = append(texts, whats[BeatID(id, k+1)])
		}
	}
	if word, ok := venusMostNoun(texts, segment); ok {
		return word
	}
	return VenusTagDefault
}
