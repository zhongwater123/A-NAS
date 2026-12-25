package app_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// newVenusJobEnv is an upload env whose store runs jobs (#852), with the
// demo catalog installed: a project starts with its default song.
func newVenusJobEnv(t *testing.T) *uploadEnv {
	t.Helper()
	return newVenusJobEnvWith(t, &planner{}, &compute{})
}

// newVenusJobEnvWith is newVenusJobEnv with its own planner and compute
// Worker.
func newVenusJobEnvWith(t *testing.T, plans app.Planner, worker app.Compute) *uploadEnv {
	t.Helper()
	return newVenusJobEnvSearching(t, plans, worker, nil)
}

// newVenusJobEnvSearching is newVenusJobEnvWith whose photo library
// searches windows with search (nil for none).
func newVenusJobEnvSearching(t *testing.T, plans app.Planner, worker app.Compute, search app.WindowSearch) *uploadEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	lib := newLibrary()
	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	store, err := app.Open(context.Background(), root, app.Options{Grants: lib, JobCompute: worker, Editing: &editing{},
		Planner: plans, Now: c.now, Plans: 1, WindowSearch: search})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	store.UseMusic(music{})
	if stand, ok := plans.(interface {
		useFilms(film func(ctx context.Context, jobID string) (json.RawMessage, error))
	}); ok {
		stand.useFilms(store.AnyVenusFilm)
	}
	return &uploadEnv{venusEnv: &venusEnv{t: t, store: store, clock: c}, lib: lib, root: root, keys: map[string]string{}}
}

// generating is alice's project of names with every video given.
func (e *uploadEnv) generating(key string, names ...string) domain.VenusProject {
	e.t.Helper()
	project := e.uploadingAs(key, names...)
	for i := range names {
		if _, err := e.give(project, i); err != nil {
			e.t.Fatal(err)
		}
	}
	return e.project("user:alice", project.ID)
}

// venusJob is project's latest job and its state, "" for none.
func (e *uploadEnv) venusJob(projectID string) (string, string) {
	e.t.Helper()
	id := e.store.Text(e.t, "SELECT IFNULL(MAX(id), '') FROM jobs WHERE venus_project_id = ? AND created_at = (SELECT MAX(created_at) FROM jobs WHERE venus_project_id = ?)",
		projectID, projectID)
	if id == "" {
		return "", ""
	}
	return id, e.store.Text(e.t, "SELECT state FROM jobs WHERE id = ?", id)
}

func (e *uploadEnv) jobAssets(jobID string) string {
	e.t.Helper()
	return e.store.Text(e.t, "SELECT IFNULL(group_concat(pair, ' '), '') FROM (SELECT asset_id || '=' || object_id AS pair FROM job_assets WHERE job_id = ? ORDER BY asset_id)", jobID)
}

// runVenus runs the jobs due, letting time pass while one waits to be tried
// again, until projectID is no longer generating.
func (e *uploadEnv) runVenus(projectID string) domain.VenusProject {
	e.t.Helper()
	for range 30 {
		if project := e.project("user:alice", projectID); project.State != domain.VenusGenerating {
			return project
		}
		if !e.store.RunOnce(e.t.Context()) {
			e.clock.advance(3 * time.Minute)
		}
	}
	e.t.Fatalf("project %s still generating: %+v", projectID, e.project("user:alice", projectID))
	return domain.VenusProject{}
}

// The job is built in the transaction that makes the project generating,
// once the last video is kept: its snapshot holds every selected video, the
// last one too, by its content, and the stars (决策 1, 注意先后).
func TestTheJobIsBuiltWithEverySelectedVideoOnceTheLastArrives(t *testing.T) {
	e := newVenusJobEnv(t)
	for _, name := range []string{"a.mov", "b.mov", "c.mov"} {
		e.lib.add("asset:k:"+name, "user:alice", "object:"+name, 2)
	}
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 2), localFile("c.mov", 2))
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID,
		[]app.VenusSelection{choose(project.Files[1].ID, nil, yes()), choose(project.Files[2].ID, no(), nil)}); err != nil {
		t.Fatal(err)
	}
	project, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "generate:k")
	if err != nil {
		t.Fatal(err)
	}
	e.keys[project.ID] = "k"
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	if job, _ := e.venusJob(project.ID); job != "" {
		t.Fatalf("a job before the last video: %s", job)
	}
	if _, err := e.give(project, 1); err != nil {
		t.Fatal(err)
	}
	job, state := e.venusJob(project.ID)
	if state != app.JobQueued || e.store.Text(t, "SELECT kind FROM jobs WHERE id = ?", job) != app.KindVenus {
		t.Fatalf("job %s %s", job, state)
	}
	if got, want := e.jobAssets(job), "asset:k:a.mov=object:a.mov asset:k:b.mov=object:b.mov"; got != want {
		t.Fatalf("snapshot %q, want %q", got, want)
	}
	if got := e.store.Text(t, "SELECT json_extract(settings_json, '$.venus.starred[0]') || ' ' || json_extract(settings_json, '$.venus.aspect') FROM jobs WHERE id = ?", job); got != "asset:k:b.mov 16:9" {
		t.Fatalf("settings: %s", got)
	}
	// The first release's /jobs neither shows nor stops it: the project is
	// how a Venus job is seen and tried again (round 1, S2).
	for name, call := range map[string]func() error{
		"Job":    func() error { _, err := e.store.Job(t.Context(), "user:alice", job); return err },
		"Cancel": func() error { _, err := e.store.Cancel(t.Context(), "user:alice", job); return err },
		"Retry":  func() error { _, err := e.store.Retry(t.Context(), "user:alice", job); return err },
		"Replan": func() error { _, err := e.store.Replan(t.Context(), "user:alice", job); return err },
	} {
		if err := call(); !errors.Is(err, domain.ErrNotFound) {
			t.Errorf("%s of a Venus job: %v", name, err)
		}
	}
	if _, state := e.venusJob(project.ID); state != app.JobQueued || e.store.Count(t, "SELECT cancel_requested FROM jobs WHERE id = ?", job) != 0 {
		t.Fatalf("after /jobs: %s", state)
	}
}

// Resumed with every video given meanwhile, the job's snapshot holds them
// all, those given while interrupted too: the job is built once ResumeVenus
// kept the project (changeVenusThen).
func TestAResumedProjectsJobHoldsTheVideosGivenWhileInterrupted(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	if _, err := e.give(project, 1); err != nil {
		t.Fatal(err)
	}
	if job, _ := e.venusJob(project.ID); job != "" {
		t.Fatalf("a job while interrupted: %s", job)
	}
	if resumed, err := e.store.ResumeVenus(t.Context(), "user:alice", project.ID); err != nil || resumed.State != domain.VenusGenerating {
		t.Fatalf("resume = %s, %v", resumed.State, err)
	}
	job, state := e.venusJob(project.ID)
	if got, want := e.jobAssets(job), "asset:k:a.mov=object:a.mov asset:k:b.mov=object:b.mov"; state != app.JobQueued || got != want {
		t.Fatalf("job %s %s, snapshot %q", job, state, got)
	}
}

// Every place that leaves a project's place starts the one queued longest
// with its job, in the same transaction: deleting, removing an account, the
// sweep and failing (决策 1). The queue goes by queued_at, not updatedAt.
func TestEachYieldStartsTheQueuedProjectWithItsJob(t *testing.T) {
	e := newVenusJobEnv(t)
	first := e.generating("k1", "a.mov")
	firstJob, _ := e.venusJob(first.ID)
	e.clock.advance(time.Second)
	// bob's project queues next, then alice's.
	e.lib.add("asset:k2:b.mov", "user:bob", "object:b.mov", 2)
	bob := e.create("user:bob", "k2", localFile("b.mov", 2))
	bob, err := e.store.GenerateVenus(t.Context(), "user:bob", bob.ID, "generate:k2")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.AddVenusAsset(t.Context(), "user:bob", "bob", bob.ID, bob.ID+":b.mov", "asset:k2:b.mov", bob.Files[0].ID); err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Second)
	third := e.generating("k3", "c.mov")
	if third.State != domain.VenusQueued {
		t.Fatalf("third: %s", third.State)
	}
	if job, _ := e.venusJob(third.ID); job != "" {
		t.Fatalf("a queued project has a job: %s", job)
	}
	// A write that changed the third's updatedAt does not move it ahead.
	e.store.Exec(t, "UPDATE venus_projects SET updated_at = '2026-11-01T00:00:00Z' WHERE id = ?", third.ID)

	// Deleting the one generating stops its job and starts bob's.
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", first.ID); err != nil {
		t.Fatal(err)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM jobs WHERE id = ?", firstJob); n != 0 {
		t.Fatal("the deleted project's job is left")
	}
	if state := e.store.Text(t, "SELECT state FROM venus_projects WHERE id = ?", bob.ID); state != "generating" {
		t.Fatalf("bob's after the delete: %s", state)
	}
	if job, state := e.venusJob(bob.ID); state != app.JobQueued {
		t.Fatalf("bob's job %s %s", job, state)
	}
	// Removing bob's account starts alice's third.
	if err := e.store.RemoveAccount(t.Context(), "user:bob"); err != nil {
		t.Fatal(err)
	}
	if job, state := e.venusJob(third.ID); e.project("user:alice", third.ID).State != domain.VenusGenerating || state != app.JobQueued {
		t.Fatalf("third after bob's account: %s, job %s %s", e.project("user:alice", third.ID).State, job, state)
	}
	// Left generating without a job, as before jobs were built: the sweep
	// builds it.
	e.store.Exec(t, "DELETE FROM jobs WHERE venus_project_id = ?", third.ID)
	e.sweepAfter(time.Second)
	if _, state := e.venusJob(third.ID); state != app.JobQueued {
		t.Fatalf("the sweep built no job: %q", state)
	}
	// A project queued while none generates, as a place left some other
	// way: the sweep starts it with its job.
	fourth := e.generating("k4", "d.mov")
	e.store.Exec(t, "UPDATE venus_projects SET state = 'queued', queued_at = '2026-11-01T00:00:00Z' WHERE id = ?", third.ID)
	e.store.Exec(t, "DELETE FROM jobs WHERE venus_project_id = ?", third.ID)
	if fourth.State != domain.VenusQueued {
		t.Fatalf("fourth: %s", fourth.State)
	}
	e.sweepAfter(time.Second)
	if _, state := e.venusJob(third.ID); e.project("user:alice", third.ID).State != domain.VenusGenerating || state != app.JobQueued {
		t.Fatalf("the sweep did not start the third: %q", state)
	}
	// Failing starts the next: the third's video is gone, so it fails.
	updated := e.project("user:alice", fourth.ID).Updated
	e.lib.trash("asset:k3:c.mov")
	failed := e.runVenus(third.ID)
	if failed.State != domain.VenusFailed || failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "too_few_assets"}) {
		t.Fatalf("third: %s %+v", failed.State, failed.Failure)
	}
	// Failing is the server's progress, not the member's change.
	if !failed.Updated.Equal(time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("failing changed updatedAt: %v", failed.Updated)
	}
	if _, state := e.venusJob(third.ID); state != app.JobFailed {
		t.Fatalf("the third's job: %s", state)
	}
	fourth = e.project("user:alice", fourth.ID)
	if _, state := e.venusJob(fourth.ID); fourth.State != domain.VenusGenerating || state != app.JobQueued || !fourth.Updated.Equal(updated) {
		t.Fatalf("fourth after the third failed: %s, job %s, updated %v was %v", fourth.State, state, fourth.Updated, updated)
	}
	// Retrying too few videos keeps the saved job and waits its turn.
	oldJob, _ := e.venusJob(third.ID)
	retried, err := e.store.RetryVenus(t.Context(), "user:alice", third.ID)
	if job, _ := e.venusJob(third.ID); err != nil || retried.State != domain.VenusQueued || job != oldJob {
		t.Fatalf("retry: state %s, job %q want %q, err %v", retried.State, job, oldJob, err)
	}
}

func TestVenusBackToPrepareUsesChangedInputsAndKeepsUploadedAssets(t *testing.T) {
	const owner = "user:alice"
	for _, change := range []string{"none", "aspect", "file"} {
		t.Run(change, func(t *testing.T) {
			e := newVenusJobEnv(t)
			project := e.generating("recover", "a.mov")
			oldJob, _ := e.venusJob(project.ID)
			e.store.Exec(t, "UPDATE jobs SET state = 'failed' WHERE id = ?", oldJob)
			e.store.Exec(t, "UPDATE venus_projects SET state = 'failed', failure_step = 'generate', failure_reason = 'too_few_assets' WHERE id = ?", project.ID)
			for range 2 {
				pending, err := e.store.PrepareVenus(t.Context(), owner, project.ID)
				if err != nil || pending.State != domain.VenusPending || pending.Failure != nil || pending.Files[0].AssetID != "asset:recover:a.mov" {
					t.Fatalf("prepare: %+v, %v", pending, err)
				}
			}
			if change == "aspect" {
				aspect := domain.VenusPortrait
				if _, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{Aspect: &aspect}); err != nil {
					t.Fatal(err)
				}
			}
			if change == "file" {
				e.lib.add("asset:recover:b.mov", owner, "object:b.mov", 2)
				e.add(owner, project.ID, localFile("b.mov", 2))
			}
			making, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "recover:again")
			if err != nil || making.Progress.Uploaded != 1 {
				t.Fatalf("start again: %+v, %v", making, err)
			}
			if change == "file" {
				if making.State != domain.VenusUploading {
					t.Fatalf("missing new upload: %s", making.State)
				}
				if _, err := e.give(making, 1); err != nil {
					t.Fatal(err)
				}
			} else if making.State != domain.VenusGenerating {
				t.Fatalf("the existing upload should be reused: %s", making.State)
			}
			next, state := e.venusJob(project.ID)
			if state != app.JobQueued || (next == oldJob) != (change == "none") {
				t.Fatalf("job %q (%s), previous %q", next, state, oldJob)
			}
			want := "asset:recover:a.mov=object:a.mov"
			if change == "file" {
				want += " asset:recover:b.mov=object:b.mov"
			}
			if got := e.jobAssets(next); got != want {
				t.Fatalf("snapshot %q, want %q", got, want)
			}
		})
	}
}

func TestVenusPrepareAfterAnalysisFailureRetriesOnlySelectedSkippedAssets(t *testing.T) {
	const owner = "user:alice"
	e := newVenusJobEnv(t)
	project := e.generating("again", "a.mov", "b.mov")
	oldJob, _ := e.venusJob(project.ID)
	e.store.Exec(t, "UPDATE jobs SET state = 'failed' WHERE id = ?", oldJob)
	e.store.Exec(t, "UPDATE venus_projects SET state = 'failed', failure_step = 'analysis', failure_reason = 'corrupt_file' WHERE id = ?", project.ID)
	e.store.Exec(t, "UPDATE venus_files SET analysis = 'skipped' WHERE project_id = ? AND asset_id = 'asset:again:a.mov'", project.ID)
	e.store.Exec(t, "UPDATE venus_files SET analysis = 'done' WHERE project_id = ? AND asset_id = 'asset:again:b.mov'", project.ID)
	e.lib.set(func() {
		e.lib.states["asset:again:a.mov"] = photos.AnalysisFailed
		e.lib.states["asset:again:b.mov"] = photos.AnalysisDone
	})
	if _, err := e.store.PrepareVenus(t.Context(), owner, project.ID); err != nil {
		t.Fatal(err)
	}
	aspect := domain.VenusPortrait
	if _, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{Aspect: &aspect}); err != nil {
		t.Fatal(err)
	}
	retried, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "analysis-again")
	if err != nil || retried.State != domain.VenusGenerating || retried.Progress.Uploaded != 2 {
		t.Fatalf("regenerate: %+v, %v", retried, err)
	}
	if got := analyses(retried); got[0] != "running" || got[1] != "done" {
		t.Fatalf("analysis after restart: %v", got)
	}
	if len(e.lib.retried) != 1 || e.lib.retried[0] != "asset:again:a.mov" {
		t.Fatalf("forced analyses: %v", e.lib.retried)
	}
}

func TestVenusProgressFollowsJobAndVNASRound(t *testing.T) {
	const owner = "user:alice"
	e := newVenusJobEnv(t)
	project := e.generating("stages", "a.mov")
	job, _ := e.venusJob(project.ID)
	check := func(want string, percent *int) {
		t.Helper()
		got := e.project(owner, project.ID).Progress
		if got.Stage != want || (got.Percent == nil) != (percent == nil) || percent != nil && *got.Percent != *percent {
			t.Fatalf("stage %q and percent %v, want %q and %v", got.Stage, got.Percent, want, percent)
		}
	}
	check("", nil)
	e.store.Exec(t, "UPDATE jobs SET step = 'venus-pictures', state = 'running' WHERE id = ?", job)
	check("picking", nil)
	e.store.Exec(t, "UPDATE jobs SET step = 'pick', state = 'waiting', wait_reason = 'vnas' WHERE id = ?", job)
	check("waiting_vnas", nil)
	e.store.Exec(t, `INSERT INTO steps(job_id, name, input_key, state, started_at)
		SELECT id, 'pick', 'current-key', 'running', created_at FROM jobs WHERE id = ?`, job)
	e.store.Exec(t, `INSERT INTO rounds(id, job_id, owner_user_id, attempt_token, state, claimed_at, epoch, input_key)
		SELECT 'round:test', id, owner_user_id, 'attempt:test', 'started', created_at, plan_epoch, 'old-key' FROM jobs WHERE id = ?`, job)
	check("waiting_vnas", nil)
	e.store.Exec(t, "UPDATE rounds SET input_key = 'current-key' WHERE job_id = ?", job)
	// The round scores and compares the pictures, then opens a conversation.
	check("picking", nil)
	e.store.Exec(t, "UPDATE rounds SET run_ref = 'conversation:1' WHERE job_id = ?", job)
	check("planning", nil)
	e.store.Exec(t, "UPDATE jobs SET wait_reason = 'photos' WHERE id = ?", job)
	check("", nil)
	e.store.Exec(t, "UPDATE rounds SET state = 'ended' WHERE job_id = ?", job)
	e.store.Exec(t, "UPDATE jobs SET wait_reason = 'vnas' WHERE id = ?", job)
	e.store.Exec(t, "UPDATE venus_projects SET filled_slots = 1, total_slots = 2 WHERE id = ?", project.ID)
	check("waiting_vnas", nil)
	e.store.Exec(t, "UPDATE jobs SET step = 'arrange', wait_reason = 'analysis' WHERE id = ?", job)
	check("", nil)
	e.store.Exec(t, "UPDATE jobs SET state = 'running' WHERE id = ?", job)
	check("", nil)
	e.store.Exec(t, "UPDATE jobs SET wait_reason = '' WHERE id = ?", job)
	e.store.Exec(t, "UPDATE venus_projects SET filled_slots = NULL, total_slots = NULL WHERE id = ?", project.ID)
	check("arranging", nil)
	e.store.Exec(t, "UPDATE venus_projects SET filled_slots = 1, total_slots = 2 WHERE id = ?", project.ID)
	check("arranging", new(50))
}

// Every selected video's analysis failed twice: the project fails in the
// analysis as a corrupt file, its job failed and never needing the member
// (P2). Tried again, the videos are analysed again and the same job goes
// on; the retry is the member's change.
func TestEveryAnalysisFailingFailsAsACorruptFileAndARetryAnalysesAgain(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	// The album can hold two assets pointing to one original. Its measured
	// description calls and cards belong to the object only once.
	b := e.lib.videos["asset:k:b.mov"]
	b.object = e.lib.videos["asset:k:a.mov"].object
	e.lib.videos["asset:k:b.mov"] = b
	e.lib.measured = func(_ string, since time.Time) *photos.MontageAnalysisMetrics {
		return &photos.MontageAnalysisMetrics{Cards: 3, DescriptionCalls: 4, DescriptionRetries: 1, DescriptionMillis: 80, MeasuredSince: &since}
	}
	e.lib.windows = func(_ string, windows []photos.DescriptionWindow) *photos.MontageAnalysisMetrics {
		if len(windows) != 2 {
			t.Fatalf("work lost a file's attempt window: %v", windows)
		}
		return &photos.MontageAnalysisMetrics{MeasuredWindows: true, Cards: 3, DescriptionCalls: 6, DescriptionRetries: 2, DescriptionMillis: 120}
	}
	fail := func() {
		e.lib.set(func() {
			e.lib.states["asset:k:a.mov"] = photos.AnalysisFailed
			e.lib.states["asset:k:b.mov"] = photos.AnalysisFailed
		})
	}
	fail()
	for i := range 2 {
		if _, err := e.give(project, i); err != nil {
			t.Fatal(err)
		}
	}
	e.sweepAfter(time.Second) // asked again
	fail()
	e.sweepAfter(time.Second) // skipped
	job, _ := e.venusJob(project.ID)
	failed := e.runVenus(project.ID)
	if failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "analysis", Reason: "corrupt_file"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
	if _, state := e.venusJob(project.ID); state != app.JobFailed {
		t.Fatalf("job: %s", state)
	}
	e.clock.advance(time.Minute)
	retried, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID)
	if err != nil || retried.State != domain.VenusGenerating || retried.Failure != nil || !retried.Updated.After(failed.Updated) {
		t.Fatalf("retry = %s %+v %v, updated %v", retried.State, retried.Failure, err, retried.Updated)
	}
	if got := analyses(retried); got[0] != "running" || got[1] != "running" {
		t.Fatalf("analysis after the retry: %v", got)
	}
	if again, state := e.venusJob(project.ID); again != job || state != app.JobQueued {
		t.Fatalf("the job after the retry: %s %s, was %s", again, state, job)
	}
	if n := e.store.Count(t, "SELECT failure_retries FROM venus_projects WHERE id = ?", project.ID); n != 1 {
		t.Fatalf("retries %d", n)
	}
	if e.lib.retried[len(e.lib.retried)-1] != "asset:k:b.mov" {
		t.Fatalf("not analysed again: %v", e.lib.retried)
	}
	checked := map[string]int{}
	for _, row := range eventsCSV(t, e.root) {
		if row["project_id"] != project.ID {
			continue
		}
		switch row["name"] {
		case "analysis.file":
			if row["data.skipped"] == "true" && row["data.retried"] == "true" {
				checked["skipped after retry"]++
			}
		case "analysis.done":
			if row["data.skippedFiles"] == "2" && row["data.cards"] == "3" && row["data.apiMillis"] == "120" &&
				row["data.apiCalls"] == "6" && row["data.apiRetries"] == "2" {
				checked["analysis failed"]++
			}
		case "generate.fail":
			if row["data.step"] == "analysis" && row["data.reason"] == "corrupt_file" && row["data.durationMs"] != "" {
				checked["generate failed"]++
			}
		case "generate.start":
			if row["data.retry"] == "true" {
				checked["generation retried"]++
			}
		}
	}
	if checked["skipped after retry"] != 2 || checked["analysis failed"] != 1 || checked["generate failed"] != 1 || checked["generation retried"] != 1 {
		t.Fatalf("workflow after failure and retry: %v", checked)
	}
	e.sweepAfter(time.Second)
	for _, row := range eventsCSV(t, e.root) {
		if row["name"] == "analysis.file" && row["data.skipped"] == "false" && row["data.durationMs"] != "1000" {
			t.Fatalf("retry duration includes time before the retry: %v", row)
		}
	}
}

// A missing local model fails the project as service_down.
func TestAMissingModelFailsAsServiceDown(t *testing.T) {
	e := newVenusJobEnv(t)
	e.lib.set(func() { e.lib.states["asset:k:a.mov"] = photos.AnalysisUnavailable })
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	if failed := e.runVenus(project.ID); failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "service_down"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
}

// The photo library not reached: the job waits, and these waits add up to
// 15 minutes before the project fails as service_down, as U1's do (the
// user's 2026-12-05 decision, round 1 S1). Waiting counts no attempt.
func TestThePhotoLibraryNotReachedFailsAfterFifteenMinutes(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.lib.setDown(true)
	e.store.RunOnce(t.Context())
	job, state := e.venusJob(project.ID)
	if state != app.JobWaiting || e.store.Text(t, "SELECT wait_reason FROM jobs WHERE id = ?", job) != app.WaitPhotos {
		t.Fatalf("job %s %s", job, state)
	}
	for range 14 {
		e.clock.advance(time.Minute)
		e.store.RunOnce(t.Context())
	}
	if got := e.project("user:alice", project.ID); got.State != domain.VenusGenerating ||
		e.store.Count(t, "SELECT attempts FROM jobs WHERE id = ?", job) != 0 {
		t.Fatalf("after 14 minutes: %s", got.State)
	}
	e.clock.advance(time.Minute)
	e.store.RunOnce(t.Context())
	if got := e.project("user:alice", project.ID); got.Failure == nil || *got.Failure != (domain.VenusFailure{Step: "generate", Reason: "service_down"}) {
		t.Fatalf("after 15 minutes: %s %+v", got.State, got.Failure)
	}
}

// broken stands in for a compute Worker whose catalog fails every time.
type broken struct{ *compute }

func (broken) Catalog(context.Context, videocutcompute.CatalogRequest) ([]string, error) {
	return nil, errors.New("the VideoCut compute worker is not available: killed")
}

// Any other fault is tried again, and after the last attempt the project
// fails as busy.
func TestFaultsFailAsBusyAfterTheLastAttempt(t *testing.T) {
	e := newVenusJobEnvWith(t, &planner{}, broken{&compute{}})
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	if failed := e.runVenus(project.ID); failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "busy"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
	if n := e.store.Count(t, "SELECT attempts FROM jobs WHERE venus_project_id = ?", project.ID); n != 3 {
		t.Fatalf("attempts %d", n)
	}
}

// From the third failure on, the server logs a warning with the project,
// the step, the reason and the job's last error (PRD M5-3, 并记日志).
func TestTheThirdFailureIsLoggedAsAWarning(t *testing.T) {
	var logs strings.Builder
	var mu sync.Mutex
	e := newVenusJobEnvWith(t, &planner{}, &compute{})
	e.store.SetLogger(slog.New(slog.NewTextHandler(writerFunc(func(p []byte) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return logs.Write(p)
	}), nil)))
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.lib.setDown(true)
	warned := func() bool {
		mu.Lock()
		defer mu.Unlock()
		return strings.Contains(logs.String(), "failed again after two retries")
	}
	for try := range 3 {
		if try > 0 {
			if _, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID); err != nil {
				t.Fatal(err)
			}
		}
		if failed := e.runVenus(project.ID); failed.State != domain.VenusFailed {
			t.Fatalf("try %d: %s", try, failed.State)
		}
		if got := warned(); got != (try == 2) {
			t.Fatalf("after failure %d, warned %v", try+1, got)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), "photo grant socket") {
		t.Fatalf("the warning: %s", logs.String())
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

// Tried again while another project generates, a failed project queues
// behind it, its job left failed until its turn, when the same job goes on.
func TestARetryQueuesBehindTheProjectGenerating(t *testing.T) {
	e := newVenusJobEnv(t)
	first := e.generating("k1", "a.mov")
	e.sweepAfter(time.Second)
	e.lib.setDown(true)
	e.runVenus(first.ID)
	e.lib.setDown(false)
	job, _ := e.venusJob(first.ID)
	second := e.generating("k2", "b.mov")
	if second.State != domain.VenusGenerating {
		t.Fatalf("second: %s", second.State)
	}
	retried, err := e.store.RetryVenus(t.Context(), "user:alice", first.ID)
	if err != nil || retried.State != domain.VenusQueued {
		t.Fatalf("retry = %s, %v", retried.State, err)
	}
	if _, state := e.venusJob(first.ID); state != app.JobFailed {
		t.Fatalf("queued, its job is %s", state)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", second.ID); err != nil {
		t.Fatal(err)
	}
	if again, state := e.venusJob(first.ID); again != job || state != app.JobQueued || e.store.Count(t, "SELECT attempts FROM jobs WHERE id = ?", job) != 0 {
		t.Fatalf("at its turn: job %s %s, was %s", again, state, job)
	}
}

// J1: a project generating whose videos were given before their content
// was kept gets it from the sweep, and then its job, in the same sweep;
// one the photo library says is gone is skipped. None of it changes
// updatedAt.
func TestTheSweepFillsInOldVideosContentAndBuildsTheJob(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov", "b.mov")
	updated := project.Updated
	e.store.Exec(t, "DELETE FROM jobs WHERE venus_project_id = ?", project.ID)
	e.store.Exec(t, "UPDATE venus_files SET object_id = '', analysis = 'done' WHERE project_id = ?", project.ID)
	e.lib.trash("asset:k:b.mov")
	e.sweepAfter(time.Second)
	job, state := e.venusJob(project.ID)
	if got, want := e.jobAssets(job), "asset:k:a.mov=object:a.mov asset:k:b.mov="; state != app.JobQueued || got != want {
		t.Fatalf("job %s %s, snapshot %q", job, state, got)
	}
	got := e.project("user:alice", project.ID)
	if analyses(got)[1] != "skipped" || !got.Updated.Equal(updated) {
		t.Fatalf("after the sweep: %v, updated %v was %v", analyses(got), got.Updated, updated)
	}
}

// J1: while the photo library cannot be asked for old videos' content, a
// project generating waits for it, and fails as service_down after 15
// minutes, leaving its place; tried again once the library answers, its
// job is built.
func TestOldVideosTheLibraryCannotBeAskedForFailAfterFifteenMinutes(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov")
	queued := e.generating("k2", "b.mov")
	e.store.Exec(t, "DELETE FROM jobs WHERE venus_project_id = ?", project.ID)
	e.store.Exec(t, "UPDATE venus_files SET object_id = '' WHERE project_id = ?", project.ID)
	e.lib.setDown(true)
	sweep := func(d time.Duration) {
		e.clock.advance(d)
		_ = e.store.SweepVenus(t.Context()) // the library is down: it says so
	}
	sweep(time.Second)
	if job, _ := e.venusJob(project.ID); job != "" || e.project("user:alice", project.ID).State != domain.VenusGenerating {
		t.Fatalf("a job without the content: %s", job)
	}
	sweep(14 * time.Minute)
	if state := e.project("user:alice", project.ID).State; state != domain.VenusGenerating {
		t.Fatalf("before 15 minutes: %s", state)
	}
	sweep(time.Minute)
	failed := e.project("user:alice", project.ID)
	if failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "service_down"}) {
		t.Fatalf("after 15 minutes: %s %+v", failed.State, failed.Failure)
	}
	if _, state := e.venusJob(queued.ID); e.project("user:alice", queued.ID).State != domain.VenusGenerating || state != app.JobQueued {
		t.Fatalf("the queued one did not start: %q", state)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", queued.ID); err != nil {
		t.Fatal(err)
	}
	e.lib.setDown(false)
	if _, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	if _, state := e.venusJob(project.ID); state != app.JobQueued {
		t.Fatalf("after the retry: %q", state)
	}
}

// trashingPlanner puts a video in the trash as the first plan is made: after
// the analysis was read and before the film is.
type trashingPlanner struct {
	*planner
	once  sync.Once
	trash func()
}

func (p *trashingPlanner) Pick(ctx context.Context, input domain.PlanInput) (json.RawMessage, error) {
	defer p.once.Do(p.trash)
	return p.planner.Pick(ctx, input)
}

// A video put in the trash after the analysis was read is skipped, and the
// film is planned and made again without it: none of its shots is in the
// film made (#837 review, Codex P1).
func TestAVideoTrashedWhileTheFilmIsPlannedIsNotInTheFilm(t *testing.T) {
	plans := &trashingPlanner{planner: &planner{}}
	e := newVenusJobEnvWith(t, plans, &compute{})
	trashed := "asset:k1:b.mov"
	plans.trash = func() { e.lib.trash(trashed) }
	project := e.generating("k1", "a.mov", "b.mov", "c.mov", "d.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	var kept domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", project.ID)), &kept); err != nil {
		t.Fatal(err)
	}
	for _, shot := range kept.Shots {
		if shot.AssetID == trashed {
			t.Fatalf("a shot of the video in the trash: %+v", shot)
		}
	}
	if got := analyses(e.project("user:alice", project.ID)); got[1] != "skipped" {
		t.Fatalf("analyses %v", got)
	}
}

func TestUnavailableStarStopsGenerationUntilReanalysis(t *testing.T) {
	e := newVenusJobEnv(t)
	const owner = "user:alice"
	for _, name := range []string{"a.mov", "b.mov"} {
		e.lib.add("asset:k:"+name, owner, "object:"+name, 2)
	}
	p := e.create(owner, "k", localFile("a.mov", 2), localFile("b.mov", 2))
	_, err := e.store.SelectVenusFiles(t.Context(), owner, p.ID, []app.VenusSelection{choose(p.Files[0].ID, nil, yes())})
	if err != nil {
		t.Fatal(err)
	}
	p, err = e.store.GenerateVenus(t.Context(), owner, p.ID, "generate:k")
	if err != nil {
		t.Fatal(err)
	}
	e.keys[p.ID] = "k"
	fail := func() {
		e.lib.set(func() {
			e.lib.states["asset:k:a.mov"] = photos.AnalysisFailed
			e.lib.states["asset:k:b.mov"] = photos.AnalysisDone
		})
	}
	fail()
	for i := range 2 {
		if _, err := e.give(p, i); err != nil {
			t.Fatal(err)
		}
	}
	e.sweepAfter(time.Second)
	fail()
	e.sweepAfter(time.Second)
	failed := e.runVenus(p.ID)
	if failed.Failure == nil || failed.Failure.Step != "analysis" || failed.Failure.Reason != "corrupt_file" || !failed.Files[0].Starred {
		t.Fatalf("lost star: %+v", failed)
	}
	retried, err := e.store.RetryVenus(t.Context(), owner, p.ID)
	if err != nil || !retried.Files[0].Starred || analyses(retried)[0] != "running" {
		t.Fatalf("retry: %v %+v", err, retried)
	}
}
