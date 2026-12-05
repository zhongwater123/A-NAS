package app_test

import (
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func analyses(project domain.VenusProject) []string {
	var out []string
	for _, file := range project.Files {
		out = append(out, file.Analysis)
	}
	return out
}

// J2 (docs/architecture/venus-generate.md): the sweep reads each given
// video's analysis while the others still upload, so 分析 N/M moves before
// the last video arrives (PRD M5-1); a failed analysis is asked for once
// again, and skipped when it fails again. None of it changes updatedAt.
func TestTheSweepMovesAnalysisOnWhileUploading(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov", "c.mov")
	a, b, c := "asset:k:a.mov", "asset:k:b.mov", "asset:k:c.mov"
	e.lib.set(func() {
		e.lib.states[a] = photos.AnalysisWorking
		e.lib.states[b] = photos.AnalysisFailed
	})
	for file := range 2 {
		if _, err := e.give(project, file); err != nil {
			t.Fatal(err)
		}
	}
	updated := e.project("user:alice", project.ID).Updated
	e.sweepAfter(time.Second)
	got := e.project("user:alice", project.ID)
	if want := []string{"running", "running", "none"}; !slices.Equal(analyses(got), want) || got.Progress.Analysed != 0 {
		t.Fatalf("a working, b failed once: %v, %+v", analyses(got), got.Progress)
	}
	if !slices.Equal(e.lib.retried, []string{b}) {
		t.Fatalf("asked again for %v", e.lib.retried)
	}
	// Asked again, b's analysis is done; so is a's.
	e.lib.set(func() { e.lib.states[a] = photos.AnalysisDone })
	e.sweepAfter(time.Second)
	got = e.project("user:alice", project.ID)
	if want := []string{"done", "done", "none"}; got.State != domain.VenusUploading || !slices.Equal(analyses(got), want) ||
		got.Progress.Analysed != 2 || got.Progress.Uploaded != 2 {
		t.Fatalf("before the last video: %s %v %+v", got.State, analyses(got), got.Progress)
	}
	// c fails, is asked again and fails again: it is skipped.
	e.lib.set(func() { e.lib.states[c] = photos.AnalysisFailed })
	if _, err := e.give(project, 2); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	e.lib.set(func() { e.lib.states[c] = photos.AnalysisFailed })
	e.sweepAfter(time.Second)
	got = e.project("user:alice", project.ID)
	if want := []string{"done", "done", "skipped"}; !slices.Equal(analyses(got), want) || got.Progress.Analysed != 3 || got.Progress.Skipped != 1 {
		t.Fatalf("c failed twice: %v %+v", analyses(got), got.Progress)
	}
	if !slices.Equal(e.lib.retried, []string{b, c}) {
		t.Fatalf("asked again for %v", e.lib.retried)
	}
	if !got.Updated.Equal(updated) {
		t.Fatalf("updatedAt %v, was %v", got.Updated, updated)
	}
}

// A video put in the trash, or gone, while its analysis runs is skipped, as
// the job's own look at its videos does (docs/architecture/venus-generate.md,
// 不停下等成员).
func TestTheSweepSkipsAVideoInTheTrash(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	for file := range 2 {
		e.lib.set(func() { e.lib.states["asset:k:"+project.Files[file].Name] = photos.AnalysisWorking })
		if _, err := e.give(project, file); err != nil {
			t.Fatal(err)
		}
	}
	e.lib.trash("asset:k:a.mov")
	e.sweepAfter(time.Second)
	got := e.project("user:alice", project.ID)
	if want := []string{"skipped", "running"}; !slices.Equal(analyses(got), want) || got.Progress.Skipped != 1 {
		t.Fatalf("a in the trash: %v %+v", analyses(got), got.Progress)
	}
}
