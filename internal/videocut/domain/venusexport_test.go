package domain_test

import (
	"math"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func exportShot(start, end, from, speed float64, fitted bool) domain.VenusShot {
	return domain.VenusShot{Start: start, End: end, AssetID: "asset:a", From: from, To: from + (end-start)*speed, Speed: speed, Fitted: fitted}
}

// A timeline is rendered one segment a shot, from the shot's from, its frames
// from its start's to its end's rounded to the nearest frame so that the
// shots meet; a shot slowed down is slowed by the inverse of its speed,
// without a bound (PRD 3.1), and one of another orientation is cropped.
func TestATimelineIsRenderedOneSegmentAShot(t *testing.T) {
	timeline := domain.VenusTimeline{Duration: 4.5, Shots: []domain.VenusShot{
		exportShot(0, 1.517, 3, 1, false),
		exportShot(1.517, 3.033, 0, 0.001, true),
		exportShot(3.033, 4.5, 7.25, 0.5, false),
	}}
	segments, frames, err := domain.VenusSegments(timeline)
	if err != nil {
		t.Fatal(err)
	}
	want := []domain.VenusSegment{
		{AssetID: "asset:a", Start: 3, Frames: 46, Offset: 0},
		{AssetID: "asset:a", Start: 0, Frames: 45, Offset: 46, Slow: 1000, Cropped: true},
		{AssetID: "asset:a", Start: 7.25, Frames: 44, Offset: 91, Slow: 2},
	}
	if frames != 135 || !reflect.DeepEqual(segments, want) {
		t.Fatalf("%d frames, %+v", frames, segments)
	}
}

// What the FFmpeg Worker cannot render is not rendered at all.
func TestATimelineTheWorkerCannotRenderIsRefused(t *testing.T) {
	ok := func() domain.VenusTimeline {
		return domain.VenusTimeline{Duration: 4, Shots: []domain.VenusShot{exportShot(0, 2, 0, 1, false), exportShot(2, 4, 0, 1, false)}}
	}
	cases := map[string]func(*domain.VenusTimeline){
		"no shots":                  func(tl *domain.VenusTimeline) { tl.Shots = nil },
		"a gap":                     func(tl *domain.VenusTimeline) { tl.Shots[1].Start = 2.1 },
		"not from the start":        func(tl *domain.VenusTimeline) { tl.Shots[0].Start = 0.1 },
		"an empty shot":             func(tl *domain.VenusTimeline) { tl.Shots[1].End = 2 },
		"sped up":                   func(tl *domain.VenusTimeline) { tl.Shots[0].Speed = 2 },
		"no speed":                  func(tl *domain.VenusTimeline) { tl.Shots[0].Speed = 0 },
		"not a number":              func(tl *domain.VenusTimeline) { tl.Shots[0].From = math.NaN() },
		"before its video":          func(tl *domain.VenusTimeline) { tl.Shots[0].From = -1 },
		"no video":                  func(tl *domain.VenusTimeline) { tl.Shots[0].AssetID = "" },
		"shorter than the timeline": func(tl *domain.VenusTimeline) { tl.Duration = 4.5 },
		"a shot over 12 seconds": func(tl *domain.VenusTimeline) {
			tl.Shots[1].End, tl.Duration = 14.1, 14.1
		},
		"a film over 150 seconds": func(tl *domain.VenusTimeline) {
			tl.Shots = nil
			for i := range 16 {
				tl.Shots = append(tl.Shots, exportShot(float64(i)*10, float64(i+1)*10, 0, 1, false))
			}
			tl.Duration = 160
		},
	}
	for name, change := range cases {
		timeline := ok()
		change(&timeline)
		if _, _, err := domain.VenusSegments(timeline); err == nil {
			t.Errorf("%s: rendered", name)
		}
	}
	if _, frames, err := domain.VenusSegments(ok()); err != nil || frames != 120 {
		t.Fatalf("ok: %d %v", frames, err)
	}
}

// A portrait film is 1080 × 1920, any other 1920 × 1080.
func TestAPortraitFilmIsOnItsSide(t *testing.T) {
	if w, h := domain.FilmSize(domain.VenusPortrait); w != 1080 || h != 1920 {
		t.Fatalf("portrait %d×%d", w, h)
	}
	if w, h := domain.FilmSize(domain.VenusLandscape); w != 1920 || h != 1080 {
		t.Fatalf("landscape %d×%d", w, h)
	}
}
