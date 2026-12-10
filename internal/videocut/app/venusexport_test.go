package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// exportEnv is a store that generates and exports Venus films (#886), with
// the FFmpeg Worker's stand-in at hand.
type exportEnv struct {
	*uploadEnv
	editing *editing
	root    string
}

func newExportEnv(t *testing.T) *exportEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	lib, edit := newLibrary(), &editing{}
	store, err := app.Open(context.Background(), root, app.Options{Grants: lib, JobCompute: &compute{}, Editing: edit,
		Planner: &planner{}, Now: c.now, Plans: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	store.UseMusic(music{})
	return &exportEnv{uploadEnv: &uploadEnv{venusEnv: &venusEnv{t: t, store: store, clock: c}, lib: lib, keys: map[string]string{}}, editing: edit, root: root}
}

// ready is alice's project of two videos with its film made.
func (e *exportEnv) ready(key string) domain.VenusProject {
	e.t.Helper()
	project := e.generating(key, key+"-a.mov", key+"-b.mov")
	e.sweepAfter(time.Second)
	made := e.runVenus(project.ID)
	if made.State != domain.VenusReady {
		e.t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	return made
}

func (e *exportEnv) export(id, key string) domain.VenusProject {
	e.t.Helper()
	project, err := e.store.ExportVenus(e.t.Context(), "user:alice", id, key)
	if err != nil {
		e.t.Fatalf("ExportVenus(%s, %s) = %v", id, key, err)
	}
	return project
}

func (e *exportEnv) timeline(id string) domain.VenusTimeline {
	e.t.Helper()
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(e.t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", id)), &timeline); err != nil {
		e.t.Fatal(err)
	}
	return timeline
}

func (e *exportEnv) keepTimeline(id string, timeline domain.VenusTimeline) {
	e.t.Helper()
	encoded, err := json.Marshal(timeline)
	if err != nil {
		e.t.Fatal(err)
	}
	e.store.Exec(e.t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), id)
}

func (e *exportEnv) requests() []ffmpegworker.SegmentRequest {
	e.editing.mu.Lock()
	defer e.editing.mu.Unlock()
	return append([]ffmpegworker.SegmentRequest(nil), e.editing.requests...)
}

func (e *exportEnv) film(id string) string {
	e.t.Helper()
	film, err := e.store.OpenVenusFilm(e.t.Context(), "user:alice", id)
	if err != nil {
		e.t.Fatalf("OpenVenusFilm(%s) = %v", id, err)
	}
	defer func() { _ = film.File.Close() }()
	body, err := io.ReadAll(film.File)
	if err != nil {
		e.t.Fatal(err)
	}
	return string(body)
}

// 导出 renders the timeline as it is (M9-1): one segment a shot from its
// video, one after another from the film's first frame, the last fading to
// black, then the film of them with the song from where the film's span
// starts; the project is exported with the film to download, by the
// project's name. The same request again changes nothing; exporting again
// puts a new film in the last one's place.
func TestAnExportRendersTheTimelineIntoAFilmToDownload(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	if _, err := e.store.OpenVenusFilm(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a film before the first export: %v", err)
	}
	e.clock.advance(time.Minute)
	asked := e.export(project.ID, "e1")
	if asked.State != domain.VenusExporting || asked.ExportProgress == nil || asked.ExportProgress.Percent != 0 ||
		asked.ExportProgress.Queued || asked.ExportFailure != nil || !asked.Updated.Equal(e.clock.now()) {
		t.Fatalf("asked: %+v %+v", asked.VenusSummary, asked.ExportProgress)
	}
	if again := e.export(project.ID, "e1"); again.State != domain.VenusExporting {
		t.Fatalf("again: %s", again.State)
	}
	if !e.store.ExportOnce(t.Context()) {
		t.Fatal("no export was due")
	}
	if e.store.ExportOnce(t.Context()) {
		t.Fatal("an export was due again")
	}
	timeline := e.timeline(project.ID)
	requests := e.requests()
	if len(requests) != len(timeline.Shots) || len(requests) < 2 {
		t.Fatalf("%d segments for %d shots", len(requests), len(timeline.Shots))
	}
	at := 0
	for i, request := range requests {
		shot := timeline.Shots[i]
		if request.Offset != at || request.Start != shot.From || request.Portrait || request.Cropped != shot.Fitted || request.Slow != 0 {
			t.Fatalf("segment %d: %+v for %+v", i+1, request, shot)
		}
		if fade := request.FadeFrames; (i == len(requests)-1) != (fade > 0) {
			t.Fatalf("segment %d fades %d frames", i+1, fade)
		}
		at += request.Frames
	}
	if at != int(math.Round(timeline.Duration*30)) || e.editing.assembled.Frames != at {
		t.Fatalf("%d frames for %.3f seconds, assembled %d", at, timeline.Duration, e.editing.assembled.Frames)
	}
	exported := e.project("user:alice", project.ID)
	if exported.State != domain.VenusExported || exported.ExportProgress != nil || exported.ExportFailure != nil || exported.Film == nil ||
		exported.Film.ExportedAt == nil || exported.Film.Size == nil || *exported.Film.Size != int64(len("film")) ||
		math.Abs(exported.Film.Duration-timeline.Duration) > 0.1 {
		t.Fatalf("exported: %+v %+v", exported.VenusSummary, exported.Film)
	}
	// The server's work is not the member's change.
	if !exported.Updated.Equal(asked.Updated) {
		t.Fatalf("updated at %v, asked at %v", exported.Updated, asked.Updated)
	}
	film, err := e.store.OpenVenusFilm(t.Context(), "user:alice", project.ID)
	if err != nil || film.Name != project.Name {
		t.Fatalf("film %q: %v", film.Name, err)
	}
	_ = film.File.Close()
	if got := e.film(project.ID); got != "film" {
		t.Fatalf("film %q", got)
	}
	if _, err := e.store.OpenVenusFilm(t.Context(), "user:bob", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob: %v", err)
	}
	// Again: the new film takes the last one's place.
	if again := e.export(project.ID, "e2"); again.State != domain.VenusExporting || again.Film == nil {
		t.Fatalf("exporting again: %+v", again.VenusSummary)
	}
	e.store.ExportOnce(t.Context())
	if len(e.requests()) != 2*len(timeline.Shots) || e.project("user:alice", project.ID).State != domain.VenusExported {
		t.Fatal("not exported again")
	}
	entries, err := os.ReadDir(filepath.Dir(e.store.FilmPath(project.ID)))
	if err != nil || len(entries) != 1 {
		t.Fatalf("films: %v %v", entries, err)
	}
}

// Retiring a song hides it from the catalog and leaves started works with
// exactly the same audio and analysis across a service restart.
func TestARetiredSongStillPlaysAndExportsWithTheOriginalTiming(t *testing.T) {
	e := newExportEnv(t)
	const owner = "user:alice"
	retired := "demo-nature"
	create := func(key string, generate bool) domain.VenusProject {
		t.Helper()
		project := e.create(owner, key, localFile(key+"-a.mov", 2), localFile(key+"-b.mov", 3))
		if _, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{BuiltinSong: &retired}); err != nil {
			t.Fatal(err)
		}
		if !generate {
			return project
		}
		if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, key+"-generate"); err != nil {
			t.Fatal(err)
		}
		e.keys[project.ID] = key
		for i, file := range project.Files {
			e.lib.add("asset:"+key+":"+file.Name, owner, "object:"+file.Name, 2)
			if _, err := e.give(project, i); err != nil {
				t.Fatal(err)
			}
		}
		return e.project(owner, project.ID)
	}

	made := create("made", true)
	e.sweepAfter(time.Second)
	if project := e.runVenus(made.ID); project.State != domain.VenusReady {
		t.Fatalf("first film: %s %+v", project.State, project.Failure)
	}
	e.export(made.ID, "e1")
	if !e.store.ExportOnce(t.Context()) || e.project(owner, made.ID).State != domain.VenusExported {
		t.Fatal("first export failed")
	}
	before := e.timeline(made.ID)
	assembled := e.editing.assembled
	pending := create("unfinished", true)
	draft := create("draft", false)
	structure, err := e.store.VenusSongStructure(t.Context(), owner, pending.ID)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(e.root, app.CatalogDir)
	original, err := os.ReadFile(filepath.Join(dir, retired+".wav"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, app.CatalogFile)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var catalog domain.VenusCatalogFile
	if err := json.Unmarshal(data, &catalog); err != nil {
		t.Fatal(err)
	}
	for i, song := range catalog.Songs {
		if song.ID == retired {
			catalog.Songs = append(catalog.Songs[:i], catalog.Songs[i+1:]...)
			break
		}
	}
	data, err = json.Marshal(catalog)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, retired+".wav")); err != nil {
		t.Fatal(err)
	}

	store, err := app.Open(t.Context(), e.root, app.Options{Grants: e.lib, JobCompute: &compute{}, Editing: e.editing,
		Planner: &planner{}, Now: e.clock.now, Plans: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	e.store = store
	store.SetRoom(true)
	store.UseMusic(music{})
	active, err := store.VenusCatalog()
	if err != nil || len(active.Songs) != 3 {
		t.Fatalf("replacement catalog: %+v %v", active, err)
	}
	if _, err := store.OpenCatalogSong(retired); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("retired track still in the catalog: %v", err)
	}
	if _, err := store.SetVenusSettings(t.Context(), owner, draft.ID, app.VenusSettingsChange{BuiltinSong: &retired}); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("retired track is selectable on a draft: %v", err)
	}
	if song := e.project(owner, draft.ID).Settings.Song; song.ID != retired || song.Status != domain.VenusSongUnusable {
		t.Fatalf("draft state does not allow the preparation page to fall back: %+v", song)
	}

	audio, err := store.OpenVenusSong(t.Context(), owner, made.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = audio.File.Close() }()
	body, err := io.ReadAll(audio.File)
	if err != nil || sha256.Sum256(body) != sha256.Sum256(original) {
		t.Fatalf("preview changed the original audio: %v", err)
	}
	if _, err := store.OpenVenusSong(t.Context(), "user:bob", made.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member's retired track: %v", err)
	}

	afterStructure, err := store.VenusSongStructure(t.Context(), owner, pending.ID)
	if err != nil || !reflect.DeepEqual(afterStructure, structure) {
		t.Fatalf("unfinished project lost the original analysis: %v", err)
	}
	e.sweepAfter(time.Second)
	if project := e.runVenus(pending.ID); project.State != domain.VenusReady {
		t.Fatalf("generation did not finish: %s %+v", project.State, project.Failure)
	}
	e.export(made.ID, "e2")
	if !store.ExportOnce(t.Context()) || e.project(owner, made.ID).State != domain.VenusExported {
		t.Fatal("re-export after replacement failed")
	}
	if e.editing.songSHA != sha256.Sum256(original) || e.editing.assembled != assembled ||
		!reflect.DeepEqual(e.timeline(made.ID), before) {
		t.Fatal("re-export changed the soundtrack bytes, assembly timing or kept timeline")
	}
}

func TestRecoveryKeepsTheRetiredOriginalSongAndJob(t *testing.T) {
	e := newExportEnv(t)
	const owner = "user:alice"
	project := e.generating("recover", "a.mov")
	oldJob, _ := e.venusJob(project.ID)
	e.store.Exec(t, "UPDATE jobs SET state = 'failed' WHERE id = ?", oldJob)
	e.store.Exec(t, "UPDATE venus_projects SET state = 'failed', failure_step = 'generate', failure_reason = 'too_few_assets' WHERE id = ?", project.ID)
	if _, err := e.store.PrepareVenus(t.Context(), owner, project.ID); err != nil {
		t.Fatal(err)
	}

	replaceCatalog(t, e.venusEnv, e.root, func(catalog string) string {
		return strings.ReplaceAll(catalog, "\"demo-fast\"", "\"demo-quick\"")
	})
	prepared := e.project(owner, project.ID)
	if !prepared.PreparingAfterFailure || prepared.Settings.Song.ID != "demo-fast" || prepared.Settings.Song.Status != domain.VenusSongReady {
		t.Fatalf("recovery did not keep the retired original: %+v", prepared)
	}
	audio, err := e.store.OpenVenusSong(t.Context(), owner, project.ID)
	if err != nil || audio.Tag != "catalog-demo-fast" {
		t.Fatalf("original recovery audio: %s, %v", audio.Tag, err)
	}
	_ = audio.File.Close()
	resumed, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "again")
	job, _ := e.venusJob(project.ID)
	if err != nil || resumed.State != domain.VenusGenerating || resumed.PreparingAfterFailure ||
		resumed.Settings.Song.ID != "demo-fast" || oldJob != job {
		t.Fatalf("same inputs did not resume the existing job: %+v, job %q want %q, err %v", resumed, job, oldJob, err)
	}
}

// A portrait film is rendered on its side; a shot of the other orientation
// is cropped about the centre (M4-2), and one slowed down is slowed by the
// inverse of its speed, however slow (PRD 3.1).
func TestAPortraitFilmCropsTheShotsOfTheOtherOrientation(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	e.store.Exec(t, "UPDATE venus_projects SET settings_json = json_set(settings_json, '$.aspect', '9:16') WHERE id = ?", project.ID)
	timeline := e.timeline(project.ID)
	timeline.Shots[0].Fitted, timeline.Shots[0].Speed = true, 0.001
	timeline.Shots[1].Fitted, timeline.Shots[1].Speed = false, 0.5
	e.keepTimeline(project.ID, timeline)
	e.export(project.ID, "e1")
	e.store.ExportOnce(t.Context())
	requests := e.requests()
	if len(requests) != len(timeline.Shots) || !requests[0].Cropped || math.Abs(requests[0].Slow-1000) > 1e-9 ||
		requests[1].Cropped || requests[1].Slow != 2 {
		t.Fatalf("segments %+v", requests)
	}
	for i, request := range requests {
		if !request.Portrait || request.Blurred {
			t.Fatalf("segment %d: %+v", i+1, request)
		}
	}
	if state := e.project("user:alice", project.ID).State; state != domain.VenusExported {
		t.Fatalf("portrait: %s", state)
	}
}

// An export that fails leaves the project ready again with why (M9-4):
// 渲染失败 for what the FFmpeg Worker could not render, a video changed since
// or a film that does not check; 服务繁忙 for the Worker not reached; 空间不足
// for no room. Retries count the failures in a row before, without limit,
// and an export that succeeds starts them again. The film before stays.
func TestAFailedExportIsReadyAgainWithWhy(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	fail := func(key, want string, retries int, set func(), unset func()) {
		t.Helper()
		set()
		e.export(project.ID, key)
		e.store.ExportOnce(t.Context())
		unset()
		got := e.project("user:alice", project.ID)
		if got.State != domain.VenusReady || got.ExportFailure == nil || got.ExportFailure.Reason != want ||
			got.ExportFailure.Retries != retries || !got.ExportFailure.At.Equal(e.clock.now()) || got.ExportProgress != nil {
			t.Fatalf("%s: %s %+v", key, got.State, got.ExportFailure)
		}
	}
	nothing := func() {}
	fail("e1", domain.VenusExportRenderFailed, 0, func() { e.editing.failSegment = 1 }, nothing)
	fail("e2", domain.VenusExportBusy, 1, func() { e.editing.segmentErr = ffmpegworker.ErrBusy }, func() { e.editing.segmentErr = nil })
	fail("e3", domain.VenusExportNoSpace, 2, func() { e.store.SetRoom(false) }, func() { e.store.SetRoom(true) })
	fail("e4", domain.VenusExportRenderFailed, 3, func() { e.editing.badFilm = true }, func() { e.editing.badFilm = false })
	// Asked again, the failure is told no more.
	if again := e.export(project.ID, "e5"); again.ExportFailure != nil {
		t.Fatalf("exporting again: %+v", again.ExportFailure)
	}
	e.store.ExportOnce(t.Context())
	if got := e.project("user:alice", project.ID); got.State != domain.VenusExported || got.ExportFailure != nil {
		t.Fatalf("after the failures: %s %+v", got.State, got.ExportFailure)
	}
	// A video changed in the library since the film was made is not taken
	// for it; the film before stays to download.
	asset := e.timeline(project.ID).Shots[0].AssetID
	e.lib.mu.Lock()
	changed := e.lib.videos[asset]
	changed.object = "object:other"
	e.lib.videos[asset] = changed
	e.lib.mu.Unlock()
	fail("e6", domain.VenusExportRenderFailed, 0, nothing, nothing)
	if got := e.project("user:alice", project.ID); got.Film == nil || got.Film.ExportedAt == nil || e.film(project.ID) != "film" {
		t.Fatalf("the film before: %+v", got.Film)
	}
}

// Exports go one at a time (PRD 3.4): one asked for while another renders
// is queued, at 0, until its turn. The one rendering counts its shots, and
// its estimate is the time they took spread over those left.
func TestExportsGoOneAtATime(t *testing.T) {
	e := newExportEnv(t)
	first, second := e.ready("k1"), e.ready("k2")
	e.export(first.ID, "e1")
	var queued *domain.VenusExportProgress
	var rendering *domain.VenusExportProgress
	segments := 0
	e.editing.onSegment = func(context.Context) error {
		segments++
		switch segments {
		case 1:
			queued = e.export(second.ID, "e2").ExportProgress
			e.clock.advance(10 * time.Second)
		case 2:
			rendering = e.project("user:alice", first.ID).ExportProgress
		}
		return nil
	}
	e.store.ExportOnce(t.Context())
	e.editing.onSegment = nil
	if queued == nil || !queued.Queued || queued.Percent != 0 || queued.RemainingSeconds != nil {
		t.Fatalf("queued %+v", queued)
	}
	shots := len(e.timeline(first.ID).Shots)
	if rendering == nil || rendering.Queued || rendering.Percent != 100/shots || rendering.RemainingSeconds == nil ||
		*rendering.RemainingSeconds != 10*(shots-1) {
		t.Fatalf("rendering %+v of %d shots", rendering, shots)
	}
	if got := e.project("user:alice", second.ID); got.State != domain.VenusExporting || got.ExportProgress == nil || got.ExportProgress.Queued {
		t.Fatalf("its turn: %s %+v", got.State, got.ExportProgress)
	}
	e.store.ExportOnce(t.Context())
	for _, id := range []string{first.ID, second.ID} {
		if state := e.project("user:alice", id).State; state != domain.VenusExported {
			t.Fatalf("%s: %s", id, state)
		}
	}
}

// Deleting a project stops its export at the next shot, without a film or
// a failure; its film goes with it, and the sweep removes any left.
func TestDeletingAProjectStopsItsExport(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	shots := len(e.timeline(project.ID).Shots)
	e.export(project.ID, "e1")
	e.store.ExportOnce(t.Context())
	e.export(project.ID, "e2")
	e.editing.onSegment = func(context.Context) error {
		return e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID)
	}
	e.store.ExportOnce(t.Context())
	if n := len(e.requests()); n != shots+1 {
		t.Fatalf("%d segments for %d shots and one more", n, shots)
	}
	if _, err := os.Stat(e.store.FilmPath(project.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the film stays: %v", err)
	}
	if e.store.ExportOnce(t.Context()) {
		t.Fatal("a deleted project's export is due")
	}
	// A film left by a project gone with its account.
	if err := os.WriteFile(e.store.FilmPath("project:gone"), []byte("film"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := e.store.SweepFilms(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(e.store.FilmPath("project:gone")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("an orphan film stays: %v", err)
	}
}

// An export the service stopped in renders again from its first shot when
// it starts.
func TestAnExportStoppedWithTheServiceRendersAgain(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	e.export(project.ID, "e1")
	ctx, stop := context.WithCancel(t.Context())
	e.editing.onSegment = func(context.Context) error {
		stop()
		return context.Canceled
	}
	e.store.ExportOnce(ctx)
	e.editing.onSegment = nil
	if got := e.project("user:alice", project.ID); got.State != domain.VenusExporting || got.ExportFailure != nil {
		t.Fatalf("stopped: %s %+v", got.State, got.ExportFailure)
	}
	if err := e.store.RestartExports(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := e.project("user:alice", project.ID).ExportProgress; got == nil || got.Percent != 0 || got.Queued {
		t.Fatalf("restarted: %+v", got)
	}
	e.store.ExportOnce(t.Context())
	if got := e.project("user:alice", project.ID); got.State != domain.VenusExported {
		t.Fatalf("again: %s", got.State)
	}
}

// Only a project whose film is made exports, once at a time; another
// member's is not found; the sample's film is not made yet (#852, G7); a
// store without the FFmpeg Worker cannot export.
func TestWhatCannotBeExported(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	generating := e.generating("k0", "a.mov", "b.mov")
	if _, err := e.store.ExportVenus(t.Context(), "user:alice", generating.ID, "e0"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("generating %s: %v", generating.State, err)
	}
	e.export(project.ID, "e1")
	if _, err := e.store.ExportVenus(t.Context(), "user:alice", project.ID, "e2"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("exporting: %v", err)
	}
	if _, err := e.store.ExportVenus(t.Context(), "user:alice", project.ID, " "); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("no key: %v", err)
	}
	if _, err := e.store.ExportVenus(t.Context(), "user:bob", project.ID, "e3"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob: %v", err)
	}
	if _, err := e.store.ExportVenus(t.Context(), "user:alice", app.VenusSampleID, "e4"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("sample: %v", err)
	}
	if _, err := e.store.OpenVenusFilm(t.Context(), "user:alice", app.VenusSampleID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("sample's film: %v", err)
	}
	plain := newVenusEnv(t)
	if _, err := plain.store.ExportVenus(t.Context(), "user:alice", "project:any", "e5"); !errors.Is(err, domain.ErrJobsUnavailable) {
		t.Fatalf("without the Worker: %v", err)
	}
}
