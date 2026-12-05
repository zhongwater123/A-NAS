package app

import (
	"strings"
	"testing"
)

// The segmenter finds the nouns of a description, places such as 海边 too
// (G6).
func TestTheSegmenterFindsTheNouns(t *testing.T) {
	segment, err := venusSegmenter()
	if err != nil {
		t.Fatal(err)
	}
	nouns := func(text string) []string {
		var out []string
		for _, w := range segment(text) {
			if strings.HasPrefix(w.Pos, "n") || w.Pos == "s" {
				out = append(out, w.Text)
			}
		}
		return out
	}
	if got := strings.Join(nouns("人在海边走"), " "); got != "人 海边" {
		t.Fatalf("人在海边走: %q", got)
	}
	if got := strings.Join(nouns("雨夜车窗上的雨滴"), " "); !strings.Contains(got, "车窗") || !strings.Contains(got, "雨滴") {
		t.Fatalf("雨夜车窗上的雨滴: %q", got)
	}
}

// The worst a film's names cost: 200 videos of 20 cards of 4 beats, each
// described in 45 characters (G6; the PR states what it measures).
func BenchmarkNamingTheWorstFilm(b *testing.B) {
	segment, err := venusSegmenter()
	if err != nil {
		b.Fatal(err)
	}
	what := strings.Repeat("一个穿红色外套的女孩在海边的礁石上看日落", 3)
	what = string([]rune(what)[:45])
	texts := make([]string, 200*20*4)
	for i := range texts {
		texts[i] = what
	}
	for b.Loop() {
		for _, text := range texts {
			_ = segment(text)
		}
	}
}
