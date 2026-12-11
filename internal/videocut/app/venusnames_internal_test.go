package app

import (
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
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

// #952 P2-8 with the real segmenter: descriptions of cards (公交卡, 门票卡,
// 会员卡) named their part, and {标签}, 卡, the one word they all have once
// cut. #963 shows the song's sections as part names, so {标签} in the
// assistant's first line is where it is still seen: 「找一段有卡的」.
func TestTheRealSegmenterNamesNothingByACharacter(t *testing.T) {
	segment, err := venusSegmenter()
	if err != nil {
		t.Fatal(err)
	}
	music := domain.VenusMusic{Parts: []domain.VenusMusicPart{{}}}
	whats := map[string]string{"a/1": "一张公交卡放在桌上", "a/2": "手里拿着门票卡", "a/3": "钱包里的信用卡和会员卡"}
	shots := []domain.VenusShot{{Part: 1, Beat: "a/1"}, {Part: 1, Beat: "a/2"}, {Part: 1, Beat: "a/3"}}
	if got := domain.VenusPartLabels(music, shots, whats, segment); len(got) != 1 || got[0] == "卡" {
		t.Fatalf("labels %v", got)
	}
	cards := map[string]videocutcompute.CatalogCard{"a": {Times: []float64{1, 2, 3}}}
	if got := domain.VenusTag([]string{"a"}, cards, whats, segment); got == "卡" {
		t.Fatalf("tag %q", got)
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

// A panic in the segmenter leaves the film unnamed, 段落 N and 海, as a
// segmenter that cannot load does, and does not end anas-api.
func TestAPanickingSegmenterLeavesTheFilmUnnamed(t *testing.T) {
	was := newVenusSegmenter
	t.Cleanup(func() { newVenusSegmenter = was })
	s := &Store{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	in := domain.VenusFillInput{}
	newVenusSegmenter = func() (domain.VenusSegmenter, error) { panic("index out of range") }
	labels, tag := s.venusNames(t.Context(), &jobRun{}, in, nil)
	if labels != nil || tag != domain.VenusTagDefault {
		t.Fatalf("names = %v %q", labels, tag)
	}
}
