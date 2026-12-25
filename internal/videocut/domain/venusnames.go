package domain

import (
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A Venus film's part names and {标签} (docs/specs/venus-cut.md M6-3, M8-1,
// D5; docs/architecture/venus-generate.md G6): worked out once, when the
// film is made, from what its plan says: the cards may have no descriptions
// yet. A part is named by the noun most often in the plan's sentence on it,
// 段落 N where there is none; {标签} is the noun most often in the whole
// plan, 海 where there is none. Pure: the words come from a segmenter handed
// in.

// VenusTagDefault is {标签} where the plan has no noun (M8-1).
const VenusTagDefault = "海"

// VenusWord is a word of a text and its part of speech, as the
// segmenter tags it (ICTCLAS: n… nouns, s places such as 海边).
type VenusWord struct {
	Text, Pos string
}

// VenusSegmenter cuts a text into words.
type VenusSegmenter func(text string) []VenusWord

// venusNameStop are nouns that say nothing of what is seen (author's
// default): those of pictures, and those a plan speaks of films with, taken
// from what 21 real plans said.
var venusNameStop = func() map[string]bool {
	stop := map[string]bool{}
	for word := range strings.FieldsSeq(`画面 镜头 视频 场景 背景 前景
		开场 开篇 开头 中段 结尾 收尾 高潮 主线 全片 段落 节奏 情绪 氛围 气氛 铺垫 交代 歌
		全景 大景 中景 近景 远景 特写 航拍 逆光 视角 角度 机位 全貌 细节 空间 动作 动势
		地点 目的 主角 主体 同类 素材 旅程 旅途`) {
		stop[word] = true
	}
	return stop
}()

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
// its own, not 沙滩海 (#980 review). 球 is for 热气球, cut into 热气 and 球.
const venusNounEnds = "卡票证机器站馆店厅院库单费牌球"

// venusNouns are the nouns of one text, in order. An end joins a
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
// most often in what the plan says of the part, 段落 N where none.
func VenusPartLabels(music VenusMusic, summaries []string, segment VenusSegmenter) []string {
	labels := make([]string, len(music.Parts))
	for p := range music.Parts {
		labels[p] = fmt.Sprintf("段落 %d", p+1)
		if p >= len(summaries) {
			continue
		}
		if word, ok := venusMostNoun(summaries[p:p+1], segment); ok {
			labels[p] = word
		}
	}
	return labels
}

// VenusTag is {标签}: the noun most often in what the plan says of the parts
// and in its main line, the parts' first among those as often, since they
// name what is seen; 海 where there is none.
func VenusTag(summaries []string, design string, segment VenusSegmenter) string {
	if word, ok := venusMostNoun(append(slices.Clone(summaries), design), segment); ok {
		return word
	}
	return VenusTagDefault
}
