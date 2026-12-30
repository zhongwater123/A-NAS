package app_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The styles closed on 2026-12-30 (docs/decisions/2026-12-30-venus-styles-not-open.md):
// what a project that chose one before does now.

// choseBefore keeps style as project's, as a member chose it while it was open.
func (e *uploadEnv) choseBefore(projectID, style string) {
	e.t.Helper()
	e.store.Exec(e.t, "UPDATE venus_projects SET settings_json = json_set(settings_json, '$.style', ?) WHERE id = ?", style, projectID)
}

// asked are the planning fields job was started with.
func (e *uploadEnv) asked(job string) domain.JobSettings {
	e.t.Helper()
	var settings domain.JobSettings
	if err := json.Unmarshal([]byte(e.store.Text(e.t, "SELECT settings_json FROM jobs WHERE id = ?", job)), &settings); err != nil {
		e.t.Fatal(err)
	}
	return settings
}

func TestAProjectOfAClosedStyleIsPlannedAsSmart(t *testing.T) {
	for _, style := range []string{"people", "scenery", "chronological"} {
		t.Run(style, func(t *testing.T) {
			e := newVenusJobEnv(t)
			project := e.uploadingAs("k", "a.mov")
			e.choseBefore(project.ID, style)
			if _, err := e.give(project, 0); err != nil {
				t.Fatal(err)
			}
			job, _ := e.venusJob(project.ID)
			if got := e.asked(job); got.Ask != "" || got.Chronological || got.Venus == nil {
				t.Fatalf("the job asks %+v", got)
			}
			// The project keeps what the member chose.
			if kept := e.project("user:alice", project.ID).Settings.Style; kept != style {
				t.Fatalf("the project's style is %s", kept)
			}
			// The log says the style it is planned by.
			for _, row := range eventsCSV(t, e.root) {
				if row["name"] == "generate.start" && row["data.style"] != "smart" {
					t.Fatalf("generate.start: %v", row)
				}
			}
		})
	}
}

// A job started while its style was open goes on with what it started with;
// failed and tried again, it plans as 智能推荐. Done, it is not touched.
func TestAJobOfAClosedStyleIsPlannedAsSmartOnlyOnceTriedAgain(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k", "a.mov", "b.mov")
	e.choseBefore(project.ID, "people")
	job, _ := e.venusJob(project.ID)
	before := domain.VenusStylePlanning(domain.VenusSettings{Style: "people"})
	e.store.Exec(t, "UPDATE jobs SET settings_json = json_set(settings_json, '$.ask', ?) WHERE id = ?", before.Ask, job)

	e.sweepAfter(time.Second)
	e.lib.setDown(true)
	if failed := e.runVenus(project.ID); failed.State != domain.VenusFailed {
		t.Fatalf("not failed: %s", failed.State)
	}
	if got := e.asked(job); got.Ask != before.Ask {
		t.Fatalf("the job going on asks %q", got.Ask)
	}
	rest := e.asked(job)
	e.lib.setDown(false)
	if _, err := e.store.RetryVenus(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	again, state := e.venusJob(project.ID)
	got := e.asked(again)
	if again != job || state != app.JobQueued || got.Ask != "" || got.Chronological {
		t.Fatalf("tried again: job %s %s asks %+v", again, state, got)
	}
	// Nothing else of what it started with changed.
	rest.Ask = ""
	if want, have := encoded(t, rest), encoded(t, got); want != have {
		t.Fatalf("the job's settings are %s, were %s", have, want)
	}

	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("not made: %s %+v", made.State, made.Failure)
	}
	keys := func() string {
		return e.store.Text(t, "SELECT group_concat(name || '=' || input_key) FROM (SELECT name, input_key FROM steps WHERE job_id = ? ORDER BY name)", job)
	}
	done := keys()
	e.store.Exec(t, "UPDATE jobs SET settings_json = json_set(settings_json, '$.ask', ?) WHERE id = ?", before.Ask, job)
	e.sweepAfter(time.Hour)
	for e.store.RunOnce(t.Context()) {
	}
	if after, state := e.venusJob(project.ID); after != job || state != app.JobDone || keys() != done || e.asked(job).Ask != before.Ask {
		t.Fatalf("a job done: %s %s, steps %s, were %s", after, state, keys(), done)
	}
	if !strings.Contains(done, app.StepOutline+"=") {
		t.Fatalf("the steps are %s", done)
	}
}

func encoded(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
