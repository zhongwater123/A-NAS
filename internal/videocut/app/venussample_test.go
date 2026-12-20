package app_test

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// sampleEnv is a store and its root, where the sample is installed (#852 G7).
func sampleEnv(t *testing.T) (*app.Store, string) {
	t.Helper()
	root := t.TempDir()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	return openStore(t, root, newLibrary(), c.now), root
}

// Without a sample installed, its timeline, candidates, videos, export and
// film are not found; it stays in the list (用户 12-05).
func TestASampleNotInstalledIsNotFound(t *testing.T) {
	store, _ := sampleEnv(t)
	ctx, id := t.Context(), app.VenusSampleID
	if _, err := store.VenusTimeline(ctx, "user:alice", id); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("timeline: %v", err)
	}
	if _, err := store.VenusCandidates(ctx, "user:alice", id, 1, false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("candidates: %v", err)
	}
	if _, err := store.VenusProjectAssets(ctx, "user:alice", id); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("videos: %v", err)
	}
	if _, err := store.ExportVenus(ctx, "user:alice", id, "e1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("export: %v", err)
	}
	if _, err := store.OpenVenusFilm(ctx, "user:alice", id); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("film: %v", err)
	}
	list, err := store.VenusProjects(ctx, "user:alice")
	if err != nil || len(list) != 1 || !list[0].Sample {
		t.Fatalf("list = %+v, %v", list, err)
	}
}

// The sample installed reads for every member as it is: its timeline with
// nothing to undo, its slots' candidates, its videos; 导出 changes nothing and
// answers it with its film's size, which downloads as 示例; edits are
// sample_read_only.
func TestTheSampleReadsAsInstalled(t *testing.T) {
	store, root := sampleEnv(t)
	if err := app.WriteDemoSample(filepath.Join(root, app.SampleDir)); err != nil {
		t.Fatal(err)
	}
	ctx, id := t.Context(), app.VenusSampleID
	for _, owner := range []string{"user:alice", "user:bob"} {
		timeline, err := store.VenusTimeline(ctx, owner, id)
		if err != nil {
			t.Fatal(err)
		}
		if timeline.Revision != 1 || timeline.CanUndo || timeline.CanRedo || timeline.Duration != 30 || len(timeline.Parts) != 2 || len(timeline.Shots) != 11 {
			t.Fatalf("%s's timeline = %+v", owner, timeline)
		}
	}
	candidates, err := store.VenusCandidates(ctx, "user:bob", id, 11, false)
	if err != nil || candidates.Slot != 11 || len(candidates.Items) != 3 || candidates.Items[0].Duration != 2 {
		t.Fatalf("candidates = %+v, %v", candidates, err)
	}
	if _, err := store.VenusCandidates(ctx, "user:bob", id, 12, false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("slot 12: %v", err)
	}
	videos, err := store.VenusProjectAssets(ctx, "user:alice", id)
	// Its proxies are installed with it (#910): ready.
	if err != nil || len(videos) != 6 || videos[0].Analysis != "done" || *videos[0].Duration != 20 || videos[0].Proxy != "ready" {
		t.Fatalf("videos = %+v, %v", videos, err)
	}
	if _, err := store.ExportVenus(ctx, "user:alice", id, " "); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("export without a key: %v", err)
	}
	if _, err := store.ExportVenusAtRevision(ctx, alice, id, "sample", new(2)); !errors.Is(err, domain.ErrTimelineConflict) {
		t.Fatalf("wrong sample revision: %v", err)
	}
	if _, err := store.ExportVenusAtRevision(ctx, alice, id, "sample", new(1)); err != nil {
		t.Fatalf("sample revision: %v", err)
	}
	for _, key := range []string{"e1", "e1", "e2"} {
		sample, err := store.ExportVenus(ctx, "user:alice", id, key)
		if err != nil || sample.State != domain.VenusReady || sample.Film == nil || sample.Film.Size == nil || *sample.Film.Size == 0 {
			t.Fatalf("export %s = %+v, %v", key, sample, err)
		}
	}
	if project, err := store.VenusProject(ctx, "user:alice", id); err != nil || project.State != domain.VenusReady {
		t.Fatalf("after exporting: %+v, %v", project, err)
	}
	film, err := store.OpenVenusFilm(ctx, "user:bob", id)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(film.File)
	_ = film.File.Close()
	if err != nil || film.Name != "示例" || !strings.Contains(string(data), "ftyp") {
		t.Fatalf("film %q: %q, %v", film.Name, data, err)
	}
	if _, err := store.UndoVenusTimeline(ctx, "user:alice", id, 1); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("undo: %v", err)
	}
}

// An installed sample is not replaced by the demo; a demo one is written
// again. One that cannot be read as a timeline is an error, not served.
func TestTheDemoSampleKeepsAnInstalledOne(t *testing.T) {
	store, root := sampleEnv(t)
	dir := filepath.Join(root, app.SampleDir)
	if err := app.WriteDemoSample(dir); err != nil {
		t.Fatal(err)
	}
	if err := app.WriteDemoSample(dir); err != nil {
		t.Fatal(err)
	}
	// Installed: no demo mark, and a timeline of its own.
	if err := os.Remove(filepath.Join(dir, "demo")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, app.SampleTimelineFile), []byte(`{"revision":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := app.WriteDemoSample(dir); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, app.SampleTimelineFile)); string(data) != `{"revision":1}` {
		t.Fatalf("the installed sample was replaced: %s", data)
	}
	if _, err := store.VenusTimeline(t.Context(), "user:alice", app.VenusSampleID); !errors.Is(err, app.ErrVenusSample) {
		t.Fatalf("a timeline of no shots: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, app.SampleTimelineFile), []byte(`not json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.VenusTimeline(t.Context(), "user:alice", app.VenusSampleID); !errors.Is(err, app.ErrVenusSample) {
		t.Fatalf("not JSON: %v", err)
	}
}
