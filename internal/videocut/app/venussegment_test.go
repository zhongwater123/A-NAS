package app

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func TestVenusWholeSongExportLimit(t *testing.T) {
	data, err := os.ReadFile("../../ffmpegworker/testdata/long-segment.json")
	if err != nil {
		t.Fatal(err)
	}
	var want ffmpegworker.SegmentRequest
	if err := json.Unmarshal(data, &want); err != nil {
		t.Fatal(err)
	}
	frames := domain.MaxVenusFilmFrames
	last := domain.VenusSegment{Offset: frames - domain.FilmRate, Frames: domain.FilmRate}
	if got := venusSegmentRequest(last, false, frames); got != want {
		t.Fatalf("worker expects %+v, got %+v", want, got)
	}
	first := domain.VenusSegment{Frames: domain.FilmRate}
	if venusSegmentRequest(first, false, 150*domain.FilmRate).LongFilm || !venusSegmentRequest(first, false, 150*domain.FilmRate+1).LongFilm {
		t.Fatal("only long films must request a reduced rate, from the first segment")
	}
}
