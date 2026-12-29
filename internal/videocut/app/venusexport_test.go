package app_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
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
}

func newExportEnv(t *testing.T) *exportEnv {
	lib := newLibrary()
	return exportWithGrants(t, lib, lib)
}
func exportWithGrants(t *testing.T, lib *library, grants app.Grants) *exportEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	edit, plans := &editing{}, &planner{}
	store, err := app.Open(context.Background(), root, app.Options{Grants: grants, JobCompute: &compute{}, Editing: edit,
		Planner: plans, Now: c.now, Plans: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	store.UseMusic(music{})
	plans.useFilms(store.AnyVenusFilm)
	return &exportEnv{uploadEnv: &uploadEnv{venusEnv: &venusEnv{t: t, store: store, clock: c}, lib: lib, keys: map[string]string{}}, editing: edit}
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

// change edits id's timeline, as the film page does, which takes an
// exported project back to ready.
func (e *exportEnv) change(id string) {
	e.t.Helper()
	timeline, err := e.store.VenusTimeline(e.t.Context(), "user:alice", id)
	if err != nil {
		e.t.Fatal(err)
	}
	// A new in point for the first shot whose video is longer than it.
	slot := 0
	for i, shot := range timeline.Shots {
		if shot.SourceDuration > shot.End-shot.Start {
			slot = i + 1
			break
		}
	}
	if slot == 0 {
		e.t.Fatal("no shot's video is longer than the shot")
	}
	from := 0.0
	if _, err := e.store.EditVenusTimeline(e.t.Context(), "user:alice", id, timeline.Revision,
		domain.VenusEdit{Kind: domain.VenusSetInPoint, Slot: slot, From: &from}); err != nil {
		e.t.Fatalf("editing %s: %v", id, err)
	}
	if state := e.project("user:alice", id).State; state != domain.VenusReady {
		e.t.Fatalf("edited: %s", state)
	}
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
// project's name. The same request again changes nothing. Exporting again
// unchanged answers the film there is without rendering it again (the
// user's decision of 12-11); once edited, with the film gone or made by an
// older renderer, it renders, and the new film takes the last one's place.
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
	at, blended, shown := 0, 0, timeline.Answer(false, false).Shots
	for i, request := range requests {
		// A shot starts half its transition earlier, as the film page is told.
		shot, early := shown[i], 0
		if (shot.Transition != nil) != (request.Transition != nil) {
			t.Fatalf("segment %d: %+v for %+v", i+1, request, shot)
		}
		if shot.Transition != nil {
			blended++
			early = int(math.Round(shot.Transition.Duration * 15))
			if request.Transition.Kind != shot.Transition.Kind || request.Transition.Frames != 2*early {
				t.Fatalf("segment %d comes in by %+v, not %+v", i+1, request.Transition, shot.Transition)
			}
		}
		if request.Offset != at || request.Offset+early != int(math.Round(shot.Start*30)) || request.Portrait || request.Cropped != shot.Fitted || request.Slow != 0 ||
			math.Abs(request.Start-max(0, shot.From-float64(early-request.Hold)/30)) > 1e-9 {
			t.Fatalf("segment %d: %+v for %+v", i+1, request, shot)
		}
		if fade := request.FadeFrames; (i == len(requests)-1) != (fade > 0) {
			t.Fatalf("segment %d fades %d frames", i+1, fade)
		}
		at += request.Frames
	}
	if blended == 0 {
		t.Fatal("no shot has a transition")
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
	// The film names the release that rendered it; a test's store has none.
	if got := e.store.Text(t, "SELECT film_render FROM venus_projects WHERE id = ?", project.ID); got != "venus-film/dev" {
		t.Fatalf("film_render %q", got)
	}
	// Again, unchanged: the film there is, nothing rendered or queued.
	e.clock.advance(time.Minute)
	reused := e.export(project.ID, "e2")
	if reused.State != domain.VenusExported || reused.ExportProgress != nil || reused.Film == nil || reused.Film.ExportedAt == nil ||
		!reused.Film.ExportedAt.Equal(*exported.Film.ExportedAt) || !reused.Updated.Equal(exported.Updated) {
		t.Fatalf("exporting again unchanged: %+v %+v", reused.VenusSummary, reused.Film)
	}
	if e.store.ExportOnce(t.Context()) || len(e.requests()) != len(timeline.Shots) {
		t.Fatalf("rendered again unchanged: %d segments", len(e.requests()))
	}
	// rerenders exports again as requestKey, and the export renders a
	// segment for each of shots shots and exports the project.
	rerenders := func(requestKey, why string, shots int) {
		t.Helper()
		before := len(e.requests())
		if again := e.export(project.ID, requestKey); again.State != domain.VenusExporting || again.Film == nil {
			t.Fatalf("exporting again %s: %+v", why, again.VenusSummary)
		}
		e.store.ExportOnce(t.Context())
		if got := len(e.requests()) - before; got != shots || e.project("user:alice", project.ID).State != domain.VenusExported {
			t.Fatalf("exported again %s: %d segments for %d shots", why, got, shots)
		}
	}
	// Its film gone, it renders again.
	if err := os.Remove(e.store.FilmPath(project.ID)); err != nil {
		t.Fatal(err)
	}
	rerenders("e3", "without the film", len(timeline.Shots))
	// Its film made by another release, as before an upgrade, it renders
	// again; the film this release made is answered as it is.
	e.store.Exec(t, "UPDATE venus_projects SET film_render = 'venus-film/v0' WHERE id = ?", project.ID)
	rerenders("e4", "a film an older renderer made", len(timeline.Shots))
	if reused := e.export(project.ID, "e5"); reused.State != domain.VenusExported {
		t.Fatalf("exporting again what the renderer there is made: %s", reused.State)
	}
	// Edited: the new film takes the last one's place. The key of an export
	// answered unchanged, made again first, repeats that answer and renders
	// nothing (VideoCutRequestKey, #1088 review).
	e.change(project.ID)
	if replayed := e.export(project.ID, "e2"); replayed.State != domain.VenusReady || e.store.ExportOnce(t.Context()) {
		t.Fatalf("replaying the unchanged export after an edit: %s", replayed.State)
	}
	rerenders("e6", "edited", len(e.timeline(project.ID).Shots))
	entries, err := os.ReadDir(filepath.Dir(e.store.FilmPath(project.ID)))
	if err != nil || len(entries) != 1 {
		t.Fatalf("films: %v %v", entries, err)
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
	// for an edited timeline's; the film before stays until one replaces it.
	e.change(project.ID)
	asset := e.timeline(project.ID).Shots[0].AssetID
	e.lib.mu.Lock()
	changed := e.lib.videos[asset]
	changed.object = "object:other"
	e.lib.videos[asset] = changed
	e.lib.mu.Unlock()
	fail("e6", domain.VenusExportRenderFailed, 0, nothing, nothing)
	if film, err := os.ReadFile(e.store.FilmPath(project.ID)); err != nil || string(film) != "film" {
		t.Fatalf("the film before: %q %v", film, err)
	}
}

// Only rendering needs the FFmpeg Worker: without it the film kept
// unchanged is still given, and one to render is refused (#1088 review).
func TestAnUnchangedFilmIsGivenWithoutTheWorker(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	e.export(project.ID, "e1")
	e.store.ExportOnce(t.Context())
	e.store.SetEditing(nil)
	if got := e.export(project.ID, "e2"); got.State != domain.VenusExported || got.Film == nil {
		t.Fatalf("unchanged without the Worker: %s %+v", got.State, got.Film)
	}
	e.change(project.ID)
	if _, err := e.store.ExportVenus(t.Context(), "user:alice", project.ID, "e3"); !errors.Is(err, domain.ErrJobsUnavailable) {
		t.Fatalf("edited without the Worker: %v", err)
	}
	if got := e.project("user:alice", project.ID).State; got != domain.VenusReady {
		t.Fatalf("refused: %s", got)
	}
}

// An exported film rendered again because an older renderer made it, and
// failing, leaves the project ready with the film before still to
// download (#1088 review).
func TestAFailedRenderOfAnUnchangedFilmKeepsTheFilmBefore(t *testing.T) {
	e := newExportEnv(t)
	project := e.ready("k1")
	e.export(project.ID, "e1")
	e.store.ExportOnce(t.Context())
	e.store.Exec(t, "UPDATE venus_projects SET film_render = 'venus-film/v0' WHERE id = ?", project.ID)
	e.editing.failSegment = 1
	if again := e.export(project.ID, "e2"); again.State != domain.VenusExporting {
		t.Fatalf("an older renderer's film: %s", again.State)
	}
	e.store.ExportOnce(t.Context())
	got := e.project("user:alice", project.ID)
	if got.State != domain.VenusReady || got.ExportFailure == nil || got.ExportFailure.Reason != domain.VenusExportRenderFailed ||
		got.Film == nil || got.Film.ExportedAt == nil || e.film(project.ID) != "film" {
		t.Fatalf("failed: %s %+v %+v", got.State, got.ExportFailure, got.Film)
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
	e.change(project.ID)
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
	// Without the Worker a project there is not is not found, as with it;
	// one to render is refused (TestAnUnchangedFilmIsGivenWithoutTheWorker).
	plain := newVenusEnv(t)
	if _, err := plain.store.ExportVenus(t.Context(), "user:alice", "project:any", "e5"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("without the Worker: %v", err)
	}
}

func TestExportVenusAtRevision(t *testing.T) {
	e := newExportEnv(t)
	ctx := t.Context()
	id := e.ready("pinned").ID
	ask := func(key string, revision int) (domain.VenusProject, error) {
		return e.store.ExportVenusAtRevision(ctx, alice, id, key, &revision)
	}
	if _, err := ask("invalid", 0); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("invalid base: %v", err)
	}
	e.change(id)
	if _, err := ask("render", 1); !errors.Is(err, domain.ErrTimelineConflict) || e.store.ExportOnce(ctx) {
		t.Fatalf("stale request queued: %v", err)
	}
	// A refusal does not consume the request key.
	if got, err := ask("render", 2); err != nil || got.State != domain.VenusExporting || !e.store.ExportOnce(ctx) {
		t.Fatalf("current request: %s, %v", got.State, err)
	}
	if _, err := ask("reuse", 1); !errors.Is(err, domain.ErrTimelineConflict) {
		t.Fatalf("stale request reused the new film: %v", err)
	}
	if got, err := ask("reuse", 2); err != nil || got.State != domain.VenusExported || e.store.ExportOnce(ctx) {
		t.Fatalf("cache: %s, %v", got.State, err)
	}
	e.change(id)
	for _, key := range []string{"render", "reuse"} {
		if got, err := ask(key, 2); err != nil || got.State != domain.VenusReady || e.store.ExportOnce(ctx) {
			t.Fatalf("replay %s: %s, %v", key, got.State, err)
		}
	}
	if got := e.export(id, "legacy"); got.State != domain.VenusExporting {
		t.Fatalf("legacy export: %s", got.State)
	}
}
