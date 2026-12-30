package domain_test

import (
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

var estimateBase = time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

func at(seconds int) time.Time { return estimateBase.Add(time.Duration(seconds) * time.Second) }

// Uploading: the bytes left at this project's speed, the videos not
// analysed at this project's average, then every generating step.
func TestAnEstimateAddsUploadingAnalysingAndGenerating(t *testing.T) {
	started := at(0)
	in := domain.VenusEstimateInput{State: domain.VenusUploading, Now: at(100), UploadStarted: &started,
		Files: []domain.VenusEstimateFile{
			{Size: 100, Added: at(50), Analysis: "done", Analysed: at(70)},
			{Size: 100, Added: at(60), Analysis: "done", Analysed: at(100)},
			{Size: 300, Analysis: "running"},
		}}
	// 200 bytes in 60 s: 300 more take 90 s. Analyses took 20 s and 30 s
	// (the second from when the first ended): one left, 25 s. The steps'
	// defaults after.
	steps := 0.0
	for _, s := range domain.VenusGeneratingSteps {
		steps += domain.VenusDefaultStepSeconds[s]
	}
	if got, ok := domain.VenusEstimate(in); !ok || got != 90+25+int(steps) {
		t.Fatalf("estimate %d %v, want %d", got, ok, 90+25+int(steps))
	}
	// Before a video is given, none.
	in.Files[0].Added, in.Files[1].Added = time.Time{}, time.Time{}
	if _, ok := domain.VenusEstimate(in); ok {
		t.Fatal("an estimate before a video was given")
	}
	// Queued, none.
	in.State = domain.VenusQueued
	if _, ok := domain.VenusEstimate(in); ok {
		t.Fatal("an estimate while queued")
	}
}

// Generating: the steps done count nothing, the one running what is left of
// it, by this NAS's times where it has them.
func TestGeneratingCountsTheStepsLeft(t *testing.T) {
	in := domain.VenusEstimateInput{State: domain.VenusGenerating, Now: at(100),
		Files:      []domain.VenusEstimateFile{{Size: 1, Added: at(0), Analysis: "done", Analysed: at(10)}},
		LocalSteps: map[string]float64{"venus-pictures": 30, "pick": 500, "arrange": 20},
		Done:       map[string]bool{"venus-song": true, "venus-pictures": true}, Running: "pick", RunningSince: at(50)}
	if got, ok := domain.VenusEstimate(in); !ok || got != 450+20 {
		t.Fatalf("estimate %d %v", got, ok)
	}
	in.RunningSince = at(-1000)
	if got, _ := domain.VenusEstimate(in); got != 20 {
		t.Fatalf("a step past its time counts 0: %d", got)
	}
	// No analysis measured here: this NAS's, then the default.
	in.Files = []domain.VenusEstimateFile{{Size: 1, Added: at(0), Analysis: "running"}}
	in.LocalAnalysis = 40
	if got, _ := domain.VenusEstimate(in); got != 40+20 {
		t.Fatalf("with the NAS's analysis: %d", got)
	}
	in.LocalAnalysis = 0
	if got, _ := domain.VenusEstimate(in); got != domain.VenusDefaultAnalysisSeconds+20 {
		t.Fatalf("with the default analysis: %d", got)
	}
}

// Worked out again every 30 seconds, never above the last counted down; 比
// 预计慢 once 1.5 times the first has passed.
func TestAnEstimateCountsDownAndTurnsSlow(t *testing.T) {
	first, write := domain.VenusNextEstimate(nil, 600, at(0))
	if !write || first.Seconds != 600 || first.First != 600 || !first.Started.Equal(at(0)) {
		t.Fatalf("first %+v %v", first, write)
	}
	if _, write := domain.VenusNextEstimate(&first, 100, at(29)); write {
		t.Fatal("worked out again within 30 s")
	}
	next, write := domain.VenusNextEstimate(&first, 900, at(60))
	if !write || next.Seconds != 540 || next.First != 600 || !next.Started.Equal(at(0)) {
		t.Fatalf("went up: %+v", next)
	}
	if next, _ = domain.VenusNextEstimate(&next, 100, at(90)); next.Seconds != 100 {
		t.Fatalf("down: %+v", next)
	}
	if left, slow := domain.VenusShownEstimate(next, at(120)); left != 70 || slow {
		t.Fatalf("shown %d %v", left, slow)
	}
	if left, slow := domain.VenusShownEstimate(next, at(901)); left != 0 || !slow {
		t.Fatalf("past 1.5 × 600 s: %d %v", left, slow)
	}
	// A first estimate of a few seconds is judged as a minute.
	short, _ := domain.VenusNextEstimate(nil, 5, at(0))
	if _, slow := domain.VenusShownEstimate(short, at(60)); slow {
		t.Fatal("slow a minute after a first estimate of 5 s")
	}
}
