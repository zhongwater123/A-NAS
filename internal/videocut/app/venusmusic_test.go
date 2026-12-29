package app_test

import (
	"encoding/json"
	"errors"
	"math"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// stepResult is the result the job of projectID kept for step, "" for none.
func (e *uploadEnv) stepResult(projectID, step string) string {
	e.t.Helper()
	job, _ := e.venusJob(projectID)
	return e.store.Text(e.t, "SELECT IFNULL(MAX(result_json), '') FROM steps WHERE job_id = ? AND name = ? AND state = 'done'", job, step)
}

// The venus-song step cuts the project's song into the film's parts and
// slots, and GET .../song draws the same ones (决策 2).
func TestTheSongStepAndGetSongCutTheSameParts(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context())
	var kept struct {
		Song  domain.VenusSong  `json:"song"`
		Music domain.VenusMusic `json:"music"`
	}
	if err := json.Unmarshal([]byte(e.stepResult(project.ID, app.StepVenusSong)), &kept); err != nil {
		t.Fatalf("venus-song: %v", err)
	}
	structure, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if kept.Song.ID != project.Settings.Song.ID || structure.Song.ID != kept.Song.ID {
		t.Fatalf("songs %s and %s, the project's %s", kept.Song.ID, structure.Song.ID, project.Settings.Song.ID)
	}
	if structure.From != 0 || structure.To != *project.Settings.Song.Duration || kept.Music.Span.End != structure.To {
		t.Fatalf("music %+v did not cover the full recording %v", kept.Music.Span, *project.Settings.Song.Duration)
	}
	if got, want := structure.To-structure.From, *project.Settings.FilmDuration; got != want {
		t.Fatalf("the parts last %g, the film %g", got, want)
	}
	if parts := domain.VenusPartsOf(kept.Music); len(parts) != len(structure.Parts) || len(parts) == 0 ||
		parts[len(parts)-1].Slots[len(parts[len(parts)-1].Slots)-1].Slot != kept.Music.Slots() {
		t.Fatalf("the step's parts %+v, GET's %+v", parts, structure.Parts)
	}
	// The waveform covers the whole film, to the sample at either end.
	if covered := float64(len(structure.Energy)) * structure.EnergyStep; math.Abs(covered-(structure.To-structure.From)) > 2*structure.EnergyStep || covered == 0 {
		t.Fatalf("%d energy samples every %gs for a film of %gs", len(structure.Energy), structure.EnergyStep, structure.To-structure.From)
	}
	// The sample and a project without a song have none.
	if _, err := e.store.VenusSongStructure(t.Context(), "user:alice", app.VenusSampleID); !errors.Is(err, domain.ErrNoSong) {
		t.Fatalf("the sample: %v", err)
	}
}

// A saved timeline can predate the whole-song rule. Its job is the
// authoritative source for playback, just as for export.
func TestCompletedVenusSongRetainsItsSavedSpan(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("project state %s", made.State)
	}
	job, _ := e.venusJob(project.ID)
	e.store.Exec(t, "UPDATE steps SET result_json=json_set(result_json,'$.music.span.start',2,'$.music.span.end',20) WHERE job_id=? AND name=?", job, app.StepVenusSong)
	e.store.Exec(t, "UPDATE venus_projects SET settings_json=json_set(settings_json,'$.filmDuration',18) WHERE id=?", project.ID)
	saved, err := e.store.VenusProject(t.Context(), "user:alice", project.ID)
	if err != nil || saved.Settings.FilmDuration == nil || *saved.Settings.FilmDuration != 18 {
		t.Fatalf("saved duration = %v: %v", saved.Settings.FilmDuration, err)
	}
	got, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID)
	if err != nil || got.From != 2 || got.To != 20 {
		t.Fatalf("saved span = %g..%g: %v", got.From, got.To, err)
	}
	if covered := float64(len(got.Energy)) * got.EnergyStep; math.Abs(covered-18) > 2*got.EnergyStep || covered == 0 {
		t.Fatalf("%d energy samples every %gs for the saved 18s", len(got.Energy), got.EnergyStep)
	}
}

// Without a song it can use, the project fails as service_down (决策 2,
// 歌仍不可用).
func TestASongThatCannotBeUsedFailsAsServiceDown(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.Exec(t, "UPDATE venus_projects SET settings_json = json_remove(settings_json, '$.song') WHERE id = ?", project.ID)
	if failed := e.runVenus(project.ID); failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "service_down"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
	if _, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNoSong) {
		t.Fatalf("GET .../song without a song: %v", err)
	}
}

// An imported song found unusable after generating waits for the server to
// put the song chosen before in its place (#719), without counting, and the
// step then cuts that song.
func TestAnImportedSongBeingReplacedIsWaitedFor(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.Exec(t, `UPDATE venus_projects SET settings_json = json_set(settings_json,
		'$.song', json('{"source":"imported","id":"song:gone","title":"导入的歌","status":"ready"}'), '$.before', 'demo-slow') WHERE id = ?`, project.ID)
	if _, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrSongNotReady) {
		t.Fatalf("GET .../song while replaced: %v", err)
	}
	e.store.RunOnce(t.Context())
	job, state := e.venusJob(project.ID)
	if state != app.JobWaiting || e.store.Text(t, "SELECT wait_reason FROM jobs WHERE id = ?", job) != app.WaitAnalysis ||
		e.store.Count(t, "SELECT attempts FROM jobs WHERE id = ?", job) != 0 {
		t.Fatalf("job %s %s", job, state)
	}
	e.sweepAfter(time.Second) // puts the song before in its place
	e.clock.advance(time.Minute)
	e.store.RunOnce(t.Context())
	var kept struct {
		Song domain.VenusSong `json:"song"`
	}
	if err := json.Unmarshal([]byte(e.stepResult(project.ID, app.StepVenusSong)), &kept); err != nil || kept.Song.ID != "demo-slow" {
		t.Fatalf("venus-song cut %+v, %v", kept.Song, err)
	}
}
