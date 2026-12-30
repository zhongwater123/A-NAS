package app

import (
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The package's tests make many films, and each film loads the segmenter,
// which takes seconds under the race detector: together they passed go
// test's ten minutes (#1485). They share one, a text at a time, since a
// segmenter is for one goroutine. venusSegmenter still loads its own.
func init() {
	load := sync.OnceValues(venusSegmenter)
	var mu sync.Mutex
	newVenusSegmenter = func() (domain.VenusSegmenter, error) {
		segment, err := load()
		if err != nil {
			return nil, err
		}
		return func(text string) []domain.VenusWord {
			mu.Lock()
			defer mu.Unlock()
			return segment(text)
		}, nil
	}
}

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
	segment, err := newVenusSegmenter()
	if err != nil {
		t.Fatal(err)
	}
	music := domain.VenusMusic{Parts: []domain.VenusMusicPart{{}}}
	summaries := []string{"一张公交卡放在桌上，手里拿着门票卡，再接钱包里的信用卡和会员卡"}
	if got := domain.VenusPartLabels(music, summaries, segment); len(got) != 1 || got[0] == "卡" {
		t.Fatalf("labels %v", got)
	}
	if got := domain.VenusTag(summaries, "", segment); got == "卡" {
		t.Fatalf("tag %q", got)
	}
	// A plan of balloons: cut into 热气 and 球.
	if got := domain.VenusTag([]string{"用热气球升空开场，航拍热气球群"}, "以热气球为主线", segment); got != "热气球" {
		t.Fatalf("tag %q, want 热气球", got)
	}
}

// The worst a film's names cost: a plan of twelve parts of 120 characters
// and a main line of 300 (G6).
func BenchmarkNamingTheWorstFilm(b *testing.B) {
	segment, err := venusSegmenter()
	if err != nil {
		b.Fatal(err)
	}
	what := strings.Repeat("一个穿红色外套的女孩在海边的礁石上看日落", 3)
	what = strings.Repeat(what, 5)
	summaries := slices.Repeat([]string{string([]rune(what)[:120])}, 12)
	for b.Loop() {
		_ = domain.VenusTag(summaries, string([]rune(what)[:300]), segment)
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
	labels, tag := s.venusNames(t.Context(), &jobRun{}, in, "")
	if labels != nil || tag != domain.VenusTagDefault {
		t.Fatalf("names = %v %q", labels, tag)
	}
}
