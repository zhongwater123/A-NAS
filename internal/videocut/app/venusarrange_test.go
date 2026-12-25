package app_test

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// A Venus job runs to its end: arranging writes the timeline's first
// revision, one shot a slot, ends the job and makes the project ready, and
// the project queued longest starts with its job in the same transaction
// (决策 1 收尾, 决策 4). Being made is the server's progress: updatedAt stays.
func TestAVenusJobArrangesTheFilmAndLeavesItsPlace(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov", "b.mov")
	queued := e.generating("k2", "c.mov")
	if queued.State != domain.VenusQueued {
		t.Fatalf("second: %s", queued.State)
	}
	e.sweepAfter(time.Second)
	made := e.runVenus(project.ID)
	if made.State != domain.VenusReady || made.Progress.Percent != nil || !made.Updated.Equal(project.Updated) {
		t.Fatalf("made: %s %+v, updated %v was %v", made.State, made.Progress, made.Updated, project.Updated)
	}
	job, state := e.venusJob(project.ID)
	if state != app.JobDone {
		t.Fatalf("job %s %s", job, state)
	}
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", project.ID)), &timeline); err != nil {
		t.Fatal(err)
	}
	structure, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	slots := 0
	for _, part := range structure.Parts {
		slots += len(part.Slots)
	}
	if timeline.Revision != 1 || len(timeline.Shots) != slots || len(timeline.Candidates) != slots || timeline.Duration != structure.To-structure.From {
		t.Fatalf("timeline: revision %d, %d shots for %d slots, %g s", timeline.Revision, len(timeline.Shots), slots, timeline.Duration)
	}
	for _, shot := range timeline.Shots {
		if shot.Anchor || shot.Speed <= 0 || shot.Speed > 1 || (shot.AssetID != "asset:k1:a.mov" && shot.AssetID != "asset:k1:b.mov") {
			t.Fatalf("shot %+v", shot)
		}
	}
	if n := e.store.Count(t, "SELECT filled_slots FROM venus_projects WHERE id = ?", project.ID); n != slots {
		t.Fatalf("filled %d of %d", n, slots)
	}
	if _, state := e.venusJob(queued.ID); e.project("user:alice", queued.ID).State != domain.VenusGenerating || state != app.JobQueued {
		t.Fatalf("the queued one after the first was made: %q", state)
	}
}

// timelineOf is a project's timeline as kept.
func (e *uploadEnv) timelineOf(projectID string) domain.VenusTimeline {
	e.t.Helper()
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(e.t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", projectID)), &timeline); err != nil {
		e.t.Fatal(err)
	}
	return timeline
}

// Each slot keeps its candidates with the timeline: at most eight, none in
// the film, each the slot's shot from another clip (决策 5).
func TestTheTimelineKeepsEachSlotsCandidates(t *testing.T) {
	e := newVenusJobEnv(t)
	// A full song uses the intro as well. Leave room for alternate shots.
	project := e.generating("k", "a.mov", "b.mov", "c.mov", "d.mov", "e.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	timeline := e.timelineOf(project.ID)
	inFilm := map[string]bool{}
	for _, shot := range timeline.Shots {
		inFilm[shot.Beat] = true
	}
	some := 0
	for n, list := range timeline.Candidates {
		if len(list) > domain.VenusCandidatesKept {
			t.Fatalf("slot %d: %d candidates", n+1, len(list))
		}
		some += len(list)
		for _, c := range list {
			for _, shot := range timeline.Shots {
				if c.AssetID == shot.AssetID && c.From < shot.To && shot.From < c.To {
					t.Fatalf("slot %d: candidate %+v overlaps shot %+v", n+1, c, shot)
				}
			}
			if c.Slot != n+1 || c.Start != timeline.Shots[n].Start || c.End != timeline.Shots[n].End {
				t.Fatalf("slot %d: candidate %+v", n+1, c)
			}
		}
	}
	if some == 0 {
		t.Fatalf("no candidates though %d of 20 beats are in the film", len(inFilm))
	}
	// Each part named by a noun of its shots' descriptions (海, 船, 人 or
	// 手), {标签} the one most often, the first among those as often (G6).
	for _, part := range timeline.Parts {
		if !slices.Contains([]string{"海", "船", "人", "手"}, part.Label) {
			t.Fatalf("part %d named %q", part.Index, part.Label)
		}
	}
	if got := e.project("user:alice", project.ID); got.Tag != "海" {
		t.Fatalf("tag %q", got.Tag)
	}
}

// pickingQueries plans as planner does, its outline asking for 海.
type pickingQueries struct{ *planner }

func (p pickingQueries) Pick(ctx context.Context, input domain.PlanInput) (json.RawMessage, error) {
	if _, err := p.planner.Pick(ctx, input); err != nil {
		return nil, err
	}
	return json.RawMessage(`{"parts":[{"scenes":[{"query":"海","cards":[]}]}]}`), nil
}

// blockingSearch holds a search until released.
type blockingSearch struct {
	asked, release chan struct{}
	once           sync.Once
}

func (s *blockingSearch) SearchWindows(ctx context.Context, _ string, texts []string, _ int) ([][]photos.WindowMatch, error) {
	s.once.Do(func() { close(s.asked) })
	select {
	case <-s.release:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return make([][]photos.WindowMatch, len(texts)), nil
}

// runAll runs a store's jobs in the background until none is due after
// done is closed.
func (e *uploadEnv) runAll(done <-chan struct{}) <-chan struct{} {
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		for range 60 {
			if !e.store.RunOnce(context.Background()) {
				select {
				case <-done:
					return
				default:
				}
				e.clock.advance(3 * time.Minute)
			}
		}
	}()
	return finished
}

// While the candidates ask the photo library, nothing holds the database:
// another write goes through (决策 4, arrange 的事务).
func TestSearchingForCandidatesHoldsNoWrite(t *testing.T) {
	search := &blockingSearch{asked: make(chan struct{}), release: make(chan struct{})}
	e := newVenusJobEnvSearching(t, pickingQueries{&planner{}}, &compute{}, search)
	project := e.generating("k", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	finished := e.runAll(search.release)
	select {
	case <-search.asked:
	case <-time.After(10 * time.Second):
		t.Fatal("the candidates never searched")
	}
	e.store.Exec(t, "UPDATE venus_projects SET filled_slots = 0 WHERE id = ?", project.ID)
	close(search.release)
	<-finished
	if made := e.project("user:alice", project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
}

// A project deleted while its candidates are searched for keeps nothing:
// the last transaction writes no timeline.
func TestAProjectDeletedWhileSearchingKeepsNothing(t *testing.T) {
	search := &blockingSearch{asked: make(chan struct{}), release: make(chan struct{})}
	e := newVenusJobEnvSearching(t, pickingQueries{&planner{}}, &compute{}, search)
	project := e.generating("k", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	finished := e.runAll(search.release)
	select {
	case <-search.asked:
	case <-time.After(10 * time.Second):
		t.Fatal("the candidates never searched")
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	close(search.release)
	<-finished
	if n := e.store.Count(t, "SELECT COUNT(*) FROM venus_timelines WHERE project_id = ?", project.ID); n != 0 {
		t.Fatal("a timeline was written")
	}
}

// The sweep gives a project generating its estimate, without changing
// updatedAt; a job held up past 1.5 times its first estimate is 比预计慢
// (M5-1); a project queued has none (G8, 决策 7).
func TestAProjectHeldUpPastItsEstimateIsSlow(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov", "b.mov")
	queued := e.generating("k2", "c.mov")
	e.sweepAfter(time.Second)
	got := e.project("user:alice", project.ID)
	if got.Progress.RemainingSeconds == nil || *got.Progress.RemainingSeconds <= 0 || got.Progress.Slow || !got.Updated.Equal(project.Updated) {
		t.Fatalf("generating: %+v, updated %v was %v", got.Progress, got.Updated, project.Updated)
	}
	if q := e.project("user:alice", queued.ID); q.Progress.RemainingSeconds != nil || q.Progress.Slow {
		t.Fatalf("queued: %+v", q.Progress)
	}
	first := *got.Progress.RemainingSeconds
	// Ten seconds on, it counts down without being worked out again.
	e.clock.advance(10 * time.Second)
	if later := e.project("user:alice", project.ID); *later.Progress.RemainingSeconds != max(first-10, 0) {
		t.Fatalf("10 s on: %d, first %d", *later.Progress.RemainingSeconds, first)
	}
	// The job held up: half as long again as estimated has passed.
	e.sweepAfter(time.Duration(float64(max(first, 60))*1.5)*time.Second + time.Second)
	if slow := e.project("user:alice", project.ID); !slow.Progress.Slow || *slow.Progress.RemainingSeconds != 0 {
		t.Fatalf("held up: %+v", slow.Progress)
	}
	// Made, it shows no estimate.
	if made := e.runVenus(project.ID); made.Progress.RemainingSeconds != nil || made.Progress.Slow {
		t.Fatalf("made: %+v", made.Progress)
	}
}

// Tried again hours after it failed in planning, a project's estimate still
// counts the step it goes on with in full, though that step keeps when it
// first started; and once made, its steps' times, which hold those hours,
// do not count in the NAS's averages (G8, review round 1 M1).
func TestARetryHoursLaterNeitherShortensTheEstimateNorSkewsTheAverages(t *testing.T) {
	plans := &planner{unknow: true}
	e := newVenusJobEnvWith(t, plans, &compute{})
	project := e.generating("k1", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if failed := e.runVenus(project.ID); failed.Failure == nil || failed.Failure.Reason != "busy" {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM steps s JOIN jobs j ON j.id = s.job_id WHERE j.venus_project_id = ? AND s.name = 'pick' AND s.state = 'running'", project.ID); n != 1 {
		t.Fatalf("the planning step left running: %d", n)
	}
	e.clock.advance(5 * time.Hour)
	plans.mu.Lock()
	plans.unknow = false
	plans.mu.Unlock()
	if _, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	least := int(domain.VenusDefaultStepSeconds["pick"] + domain.VenusDefaultStepSeconds["shots"] + domain.VenusDefaultStepSeconds["arrange"])
	got := e.project("user:alice", project.ID)
	// The planning step has run for the second the sweep came after, not
	// five hours.
	if got.Progress.RemainingSeconds == nil || *got.Progress.RemainingSeconds < least-1 || got.Progress.Slow {
		t.Fatalf("tried again: %+v, want at least %d s", got.Progress, least-1)
	}
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	// The next project is estimated as if the NAS had never planned: not by
	// a planning step of five hours.
	next := e.generating("k2", "c.mov", "d.mov")
	e.sweepAfter(time.Second)
	if got := e.project("user:alice", next.ID); got.Progress.RemainingSeconds == nil || *got.Progress.RemainingSeconds > 3600 {
		t.Fatalf("the next project: %+v", got.Progress)
	}
}

// Clips lasting less than half the film fail it as too_few_assets (PRD 3.1).
func TestTooFewClipsFailAsTooFewAssets(t *testing.T) {
	plans := &planner{}
	e := newVenusJobEnvWith(t, plans, &compute{})
	project := e.generating("k", "a.mov")
	e.wantsLongFilm(project.ID)
	e.sweepAfter(time.Second)
	if failed := e.runVenus(project.ID); failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "too_few_assets"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM venus_timelines WHERE project_id = ?", project.ID); n != 0 {
		t.Fatal("a timeline was written")
	}
	// Known before the planning: VNAS was not asked (#952 a).
	if plans.picks != 0 || plans.shots != 0 {
		t.Fatalf("planned %d picks, %d shots for too few clips", plans.picks, plans.shots)
	}
}

// While arranging, 生成中 shows how far it is; before, no percent.
func TestThePercentShowsOnceArrangingStarts(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov", "b.mov")
	if got := e.project("user:alice", project.ID); got.Progress.Percent != nil {
		t.Fatalf("before arranging: %d", *got.Progress.Percent)
	}
	e.store.Exec(t, "UPDATE jobs SET step = 'arrange', state = 'running' WHERE venus_project_id = ?", project.ID)
	e.store.Exec(t, "UPDATE venus_projects SET filled_slots = 3, total_slots = 9 WHERE id = ?", project.ID)
	if got := e.project("user:alice", project.ID); got.Progress.Percent == nil || *got.Progress.Percent != 33 {
		t.Fatalf("3 of 9 slots: %v", got.Progress.Percent)
	}
}
