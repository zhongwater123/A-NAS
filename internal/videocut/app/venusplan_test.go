package app_test

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// vnas stands in for the member's VNAS as a Venus job meets it: off (no
// planning grant), planning (a round under way), failed (its rounds ran
// out), or answering, as the planner stand-in does.
type vnas struct {
	planner
	mu    sync.Mutex
	state string
	input domain.PlanInput
}

func (v *vnas) set(state string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.state = state
}

func (v *vnas) refusal() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	switch v.state {
	case "off":
		return fmt.Errorf("%w: %s", domain.ErrPlanPending, app.DetailVNASOff)
	case "planning":
		return fmt.Errorf("%w: %s", domain.ErrPlanPending, app.DetailPlanning)
	case "failed":
		return domain.ErrPlanFailed
	}
	return nil
}

func (v *vnas) Pick(ctx context.Context, input domain.PlanInput) (json.RawMessage, error) {
	if err := v.refusal(); err != nil {
		return nil, err
	}
	v.mu.Lock()
	v.input = input
	v.mu.Unlock()
	return v.planner.Pick(ctx, input)
}

// The planning of a Venus job reads its song's music and its own settings,
// one 方案, and the steps keep what it handed back.
func TestAVenusJobPlansFromItsSongsMusic(t *testing.T) {
	v := &vnas{}
	e := newVenusJobEnvWith(t, v, &compute{})
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context())
	if e.stepResult(project.ID, app.StepOutline) == "" || e.stepResult(project.ID, app.StepShots) == "" {
		t.Fatal("the planning steps kept nothing")
	}
	var music struct {
		Seconds float64 `json:"seconds"`
		Parts   []struct {
			Level string       `json:"level"`
			Slots [][2]float64 `json:"slots"`
		} `json:"parts"`
	}
	if err := json.Unmarshal(v.input.Music, &music); err != nil || len(music.Parts) == 0 || music.Seconds != *project.Settings.FilmDuration {
		t.Fatalf("music %s, %v", v.input.Music, err)
	}
	if v.input.Settings.Venus == nil || v.input.Plan != 1 {
		t.Fatalf("input %+v", v.input)
	}
}

// Waiting for VNAS adds up, whether it is off, has not taken the round or
// cannot be reached: 15 minutes in all fail the project as service_down
// (U1). A round being planned is not waiting for VNAS.
func TestWaitingForVNASFailsAfterFifteenMinutesInAll(t *testing.T) {
	v := &vnas{state: "off"}
	e := newVenusJobEnvWith(t, v, &compute{})
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context())
	job, state := e.venusJob(project.ID)
	if state != app.JobWaiting || e.store.Text(t, "SELECT wait_reason FROM jobs WHERE id = ?", job) != app.WaitVNAS {
		t.Fatalf("job %s %s", job, state)
	}
	tick := func(minutes int) {
		for range minutes {
			e.clock.advance(time.Minute)
			e.store.RunOnce(t.Context())
		}
	}
	tick(10) // off: 10 minutes
	v.set("planning")
	tick(10) // the minute up to the round counts: 11
	v.set("off")
	tick(4) // 14
	if got := e.project("user:alice", project.ID); got.State != domain.VenusGenerating {
		t.Fatalf("after 14 minutes: %s %+v", got.State, got.Failure)
	}
	tick(1)
	if got := e.project("user:alice", project.ID); got.Failure == nil || *got.Failure != (domain.VenusFailure{Step: "generate", Reason: "service_down"}) {
		t.Fatalf("after 15 minutes: %s %+v", got.State, got.Failure)
	}
	if e.store.Count(t, "SELECT COUNT(*) FROM jobs WHERE id = ? AND state = 'failed' AND vnas_since IS NULL", job) != 1 {
		t.Fatal("the job is not failed with its wait closed")
	}
	// Tried again, the wait counts from none.
	if _, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	if n := e.store.Count(t, "SELECT CAST(vnas_waited AS INTEGER) FROM jobs WHERE id = ?", job); n != 0 {
		t.Fatalf("waited %d s after the retry", n)
	}
}

// slowCatalog stands in for a compute Worker whose catalog takes ten
// minutes of the store's clock.
type slowCatalog struct {
	*compute
	clock *clock
}

func (s slowCatalog) Catalog(ctx context.Context, request videocutcompute.CatalogRequest) ([]string, error) {
	s.clock.advance(10 * time.Minute)
	return s.compute.Catalog(ctx, request)
}

// Only the time between two runs is waiting: a wait ends as the job runs
// again, so the ten minutes its steps then take are not counted as waiting
// for the photo library (round 2, N2).
func TestTheTimeStepsTakeIsNotWaiting(t *testing.T) {
	v := &vnas{state: "off"}
	worker := slowCatalog{compute: &compute{}}
	e := newVenusJobEnvWith(t, v, &worker)
	worker.clock = e.clock
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.lib.setDown(true)
	e.store.RunOnce(t.Context()) // waits for the photo library
	job, _ := e.venusJob(project.ID)
	e.clock.advance(time.Minute)
	e.lib.setDown(false)
	e.store.RunOnce(t.Context()) // the catalog takes 10 minutes, then it waits for VNAS
	if got := e.store.Text(t, "SELECT wait_reason FROM jobs WHERE id = ?", job); got != app.WaitVNAS {
		t.Fatalf("waits for %q", got)
	}
	if n := e.store.Count(t, "SELECT CAST(photos_waited AS INTEGER) FROM jobs WHERE id = ?", job); n != 60 {
		t.Fatalf("waited %d s for the photo library, not the minute between the runs", n)
	}
}

// The time the service was stopped is not waiting: at start, a wait still
// open goes on from then (round 2, N2).
func TestTheTimeTheServiceWasStoppedIsNotWaiting(t *testing.T) {
	v := &vnas{state: "off"}
	e := newVenusJobEnvWith(t, v, &compute{})
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context()) // waits for VNAS
	job, _ := e.venusJob(project.ID)
	e.clock.advance(time.Hour) // stopped for an hour
	if err := e.store.RecoverJobs(t.Context()); err != nil {
		t.Fatal(err)
	}
	since, err := time.Parse(time.RFC3339Nano, e.store.Text(t, "SELECT vnas_since FROM jobs WHERE id = ?", job))
	if err != nil || !since.Equal(e.clock.now()) {
		t.Fatalf("the wait goes on from %v, %v", since, err)
	}
	e.clock.advance(time.Minute)
	e.store.RunOnce(t.Context())
	if got := e.project("user:alice", project.ID); got.State != domain.VenusGenerating {
		t.Fatalf("after an hour stopped and a minute: %s %+v", got.State, got.Failure)
	}
	if n := e.store.Count(t, "SELECT CAST(vnas_waited AS INTEGER) FROM jobs WHERE id = ?", job); n != 60 {
		t.Fatalf("waited %d s", n)
	}
}

// The planning's rounds ran out: the project fails as busy (决策 1).
func TestPlanningThatFailsFailsTheProjectAsBusy(t *testing.T) {
	v := &vnas{state: "failed"}
	e := newVenusJobEnvWith(t, v, &compute{})
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	if failed := e.runVenus(project.ID); failed.Failure == nil || *failed.Failure != (domain.VenusFailure{Step: "generate", Reason: "busy"}) {
		t.Fatalf("failed: %s %+v", failed.State, failed.Failure)
	}
}

// junk stands in for a compute Worker whose catalog leaves out every card
// of the videos named.
type junk struct {
	*compute
	videos []string
}

func (j junk) Catalog(ctx context.Context, request videocutcompute.CatalogRequest) ([]string, error) {
	var ids []string
	for _, card := range request.Cards {
		if !slices.Contains(j.videos, card.Video) {
			ids = append(ids, card.ID)
		}
	}
	return ids, nil
}

// A starred video goes into the film though its cards are judged junk (P3,
// PRD M3-3); an unstarred one's junk stays out.
func TestAStarredVideosCardsStayInTheCatalog(t *testing.T) {
	e := newVenusJobEnvWith(t, &planner{}, junk{compute: &compute{}, videos: []string{"asset:k:b.mov", "asset:k:c.mov"}})
	for _, name := range []string{"a.mov", "b.mov", "c.mov"} {
		e.lib.add("asset:k:"+name, "user:alice", "object:"+name, 2)
	}
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 2), localFile("c.mov", 2))
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(project.Files[1].ID, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	project, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "generate:k")
	if err != nil {
		t.Fatal(err)
	}
	e.keys[project.ID] = "k"
	for i := range 3 {
		if _, err := e.give(project, i); err != nil {
			t.Fatal(err)
		}
	}
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context())
	catalog := e.stepResult(project.ID, "catalog")
	var kept struct {
		Cards   map[string]videocutcompute.CatalogCard `json:"cards"`
		Catalog []string                               `json:"catalog"`
	}
	if err := json.Unmarshal([]byte(catalog), &kept); err != nil {
		t.Fatal(err)
	}
	var videos []string
	for _, id := range kept.Catalog {
		if video := kept.Cards[id].Video; !slices.Contains(videos, video) {
			videos = append(videos, video)
		}
	}
	slices.Sort(videos)
	if got := strings.Join(videos, " "); got != "asset:k:a.mov asset:k:b.mov" {
		t.Fatalf("the catalog's videos: %s", got)
	}
}
