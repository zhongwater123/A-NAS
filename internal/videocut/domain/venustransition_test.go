package domain_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// transitionShot is a shot of video in part, taken minutes after noon (none
// when negative).
func transitionShot(start, end float64, part int, video string, minutes int) domain.VenusShot {
	shot := domain.VenusShot{Part: part, Start: start, End: end, AssetID: video, From: 5, To: 5 + end - start, Speed: 1}
	if minutes >= 0 {
		at := time.Date(2026, 12, 28, 12, minutes, 0, 0, time.UTC)
		shot.TakenAt = &at
	}
	return shot
}

// Each shot comes in by the rules the user approved on 12-28: the chorus by
// a flash, another new part by a wipe, one place going on (the same video,
// or taken within 20 minutes) by a straight cut, anything else by a
// dissolve. The kept timeline has none of it.
func TestEachShotComesInByTheRules(t *testing.T) {
	timeline := domain.VenusTimeline{Duration: 16.4,
		Parts: []domain.VenusPart{{Index: 1, Section: domain.VenusVerse}, {Index: 2, Section: domain.VenusChorus}, {Index: 3, Section: domain.VenusVerse}},
		Shots: []domain.VenusShot{
			transitionShot(0, 2, 1, "a", 0),
			transitionShot(2, 4, 1, "a", -1),
			transitionShot(4, 6, 1, "b", 0), // the one before has no time
			transitionShot(6, 8, 1, "c", 19),
			transitionShot(8, 10, 1, "d", 39), // 20 minutes on
			transitionShot(10, 12, 2, "d", 39),
			transitionShot(12, 14, 3, "e", 40),
			transitionShot(14, 14.4, 3, "f", 0), // too short to hold one
			transitionShot(14.4, 16.4, 3, "g", 40),
		}}
	dissolve := &domain.VenusTransition{Kind: domain.VenusDissolve, Duration: 14.0 / 30}
	want := []*domain.VenusTransition{nil, nil, dissolve, nil, dissolve, {Kind: domain.VenusFlash, Duration: 0.4},
		{Kind: domain.VenusWipe, Duration: 14.0 / 30}, nil, nil}
	for i, shot := range timeline.Answer(false, false).Shots {
		if !reflect.DeepEqual(shot.Transition, want[i]) {
			t.Errorf("shot %d comes in by %+v, want %+v", i+1, shot.Transition, want[i])
		}
		if timeline.Shots[i].Transition != nil {
			t.Errorf("shot %d: the kept timeline was changed", i+1)
		}
	}
}

// A transition is half before the cut and half after, and the film is as
// long as without it: the shot before ends early, the next starts early,
// blended with what the one before goes on to show. Where its video has
// nothing that early, the first picture holds.
func TestATransitionTakesNoTimeOfTheFilm(t *testing.T) {
	slow := transitionShot(4, 6, 1, "c", -1)
	slow.From, slow.Speed, slow.Fitted = 0.05, 0.5, true
	timeline := domain.VenusTimeline{Duration: 8, Parts: []domain.VenusPart{{Index: 1}, {Index: 2, Section: domain.VenusChorus}},
		Shots: []domain.VenusShot{transitionShot(0, 2, 1, "a", -1), transitionShot(2, 4, 1, "b", -1), slow, transitionShot(6, 8, 2, "c", -1)}}
	segments, frames, err := domain.VenusSegments(timeline)
	if err != nil || frames != 240 {
		t.Fatalf("%d frames, %v", frames, err)
	}
	at := 0
	for i, segment := range segments {
		if segment.Offset != at {
			t.Errorf("segment %d starts at frame %d, not %d", i+1, segment.Offset, at)
		}
		at += segment.Frames
	}
	if at != frames {
		t.Errorf("the segments have %d frames of %d", at, frames)
	}
	near := func(what string, got, want float64) {
		t.Helper()
		if d := got - want; d > 1e-9 || d < -1e-9 {
			t.Errorf("%s = %v, want %v", what, got, want)
		}
	}
	// The second starts 7 frames early, over the first's pictures from there.
	near("the second's start", segments[1].Start, 5-7.0/30)
	if from := segments[1].Transition; from == nil || from.Kind != domain.VenusDissolve || from.AssetID != "a" || from.Frames != 14 {
		t.Fatalf("the second comes in from %+v", from)
	}
	near("the first's pictures", segments[1].Transition.Start, 5+53.0/30)
	// The second's own pictures go on where its segment ends, early start and all.
	near("the second's pictures", segments[2].Transition.Start, 5+53.0/30)
	// Slowed to half, 0.05 s of video is 3 frames: 4 of the 7 hold.
	near("the third's start", segments[2].Start, 0)
	if segments[2].Hold != 4 || segments[2].Frames != 60+7-6 {
		t.Errorf("the third: %+v", segments[2])
	}
	from := segments[3].Transition
	if from == nil || from.Kind != domain.VenusFlash || from.Frames != 12 || from.Slow != 2 || !from.Cropped {
		t.Fatalf("the fourth comes in from %+v", from)
	}
	near("the third's pictures", from.Start, 0.05+54.0/60)
}
