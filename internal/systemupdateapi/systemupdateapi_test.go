package systemupdateapi

import (
	"context"
	"encoding/json"
	"log/slog"
	"maps"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

// decliningUpdater takes requests and changes nothing, as the service does
// for an install the system disk has no room for.
type decliningUpdater struct {
	status   systemupdate.Status
	requests []systemupdate.Request
}

func (u *decliningUpdater) SystemUpdate(context.Context) (systemupdate.Status, error) {
	return u.status, nil
}

func (u *decliningUpdater) RequestSystemUpdate(_ context.Context, request systemupdate.Request) (systemupdate.Status, error) {
	u.requests = append(u.requests, request)
	return u.status, nil
}

func (u *decliningUpdater) SetSystemUpdateSettings(_ context.Context, settings systemupdate.Settings) (systemupdate.Status, error) {
	u.status.Settings = settings
	return u.status, nil
}

type recordedEvent struct {
	actor, action, resource, detail string
	at                              time.Time
}

type recorder struct{ events []recordedEvent }

func (r *recorder) RecordSystemUpdate(_ context.Context, actorID, action, resourceID, detail string, at time.Time) (bool, error) {
	for _, event := range r.events {
		if resourceID != "" && event.action == action && event.resource == resourceID {
			return false, nil
		}
	}
	r.events = append(r.events, recordedEvent{actor: actorID, action: action, resource: resourceID, detail: detail, at: at})
	return true, nil
}

func TestTheAutomaticInstallAsksOnceAWindowAsTheSystem(t *testing.T) {
	updater := &decliningUpdater{status: systemupdate.Status{State: systemupdate.State{
		Phase: systemupdate.PhaseReady, Current: "1", Candidate: "2",
		Settings: systemupdate.Settings{AutoInstall: true, WindowStart: "03:00", WindowEnd: "05:00"},
	}}}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	now := time.Date(2026, 11, 14, 2, 55, 0, 0, time.Local)
	api.now = func() time.Time { return now }
	ctx := context.Background()
	// Every five minutes through the night; the service declines each time.
	for i := range 30 {
		if i == 10 {
			// Product Service restarts after the first attempt was declined.
			api = New(updater, nil, events, slog.New(slog.DiscardHandler))
			api.now = func() time.Time { return now }
		}
		api.automatic(ctx)
		now = now.Add(5 * time.Minute)
	}
	if len(updater.requests) != 1 {
		t.Fatalf("asked %d times in one window, want once", len(updater.requests))
	}
	// The next night's window asks again.
	now = time.Date(2026, 11, 15, 3, 5, 0, 0, time.Local)
	api.automatic(ctx)
	if len(updater.requests) != 2 || updater.requests[1] != (systemupdate.Request{Kind: systemupdate.RequestInstall, By: systemupdate.ByAutomatic}) {
		t.Fatalf("requests = %+v", updater.requests)
	}
	installs := 0
	for _, event := range events.events {
		if event.action == "system.update.install" {
			installs++
			if event.actor != systemActor {
				t.Errorf("the automatic install is recorded as %q, want the system", event.actor)
			}
		}
	}
	if installs != 2 {
		t.Fatalf("recorded %d automatic installs, want 2", installs)
	}
}

func TestTheInstallWindowRestartsIntoANewBaseOnce(t *testing.T) {
	updater := &decliningUpdater{status: systemupdate.Status{State: systemupdate.State{
		Phase: systemupdate.PhaseRestartPending, Current: "1", Target: "2",
		Settings: systemupdate.Settings{AutoInstall: true, WindowStart: "03:00", WindowEnd: "05:00"},
		Image:    &systemupdate.Image{Base: "1001", TargetBase: "1002"},
	}}}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	now := time.Date(2026, 11, 14, 2, 55, 0, 0, time.Local)
	api.now = func() time.Time { return now }
	for range 30 {
		api.automatic(context.Background())
		now = now.Add(5 * time.Minute)
	}
	if len(updater.requests) != 1 || updater.requests[0] != (systemupdate.Request{Kind: systemupdate.RequestRestart, By: systemupdate.ByAutomatic}) {
		t.Fatalf("requests = %+v", updater.requests)
	}
	if len(events.events) != 1 || events.events[0].action != "system.update.restart" || events.events[0].actor != systemActor {
		t.Fatalf("events = %+v", events.events)
	}
}

func TestARestartIsReadyOnlyWhenABaseWaitsForIt(t *testing.T) {
	waiting := systemupdate.Status{Phase: systemupdate.PhaseRestartPending, Previous: "1"}
	if !actionReady(systemupdate.RequestRestart, waiting) || actionReady(systemupdate.RequestRevert, waiting) {
		t.Fatal("a waiting base takes a restart and no revert")
	}
	settled := systemupdate.Status{Phase: systemupdate.PhaseUpToDate, Previous: "1"}
	if actionReady(systemupdate.RequestRestart, settled) || !actionReady(systemupdate.RequestRevert, settled) {
		t.Fatal("a settled device takes a revert and no restart")
	}
}

func TestOutcomesAreRecordedAtTheTimeTheyHappened(t *testing.T) {
	at := time.Date(2026, 11, 14, 3, 10, 0, 0, time.UTC)
	updater := &decliningUpdater{status: systemupdate.Status{State: systemupdate.State{
		Phase: systemupdate.PhaseRolledBack, Current: "1", Settings: systemupdate.DefaultSettings(),
		Records: []systemupdate.Record{
			{At: at, Kind: systemupdate.RecordRolledBack, Version: "2", From: "1", By: systemupdate.ByAutomatic, Problem: &systemupdate.Problem{Code: "health", Detail: "service not ready"}},
			{At: at.Add(-time.Hour), Kind: systemupdate.RecordUpdated, Version: "1", From: "0", By: "owner"},
			{At: at.Add(-2 * time.Hour), Kind: systemupdate.RecordUpdated, Version: "0", From: "0-beta", By: "owner"},
		},
	}}}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	api.mirror(context.Background(), updater.status)
	// Distinct updates must survive deduplication, but rereading the same state adds nothing.
	api.mirror(context.Background(), updater.status)
	if len(events.events) != 3 {
		t.Fatalf("events = %+v", events.events)
	}
	for i, want := range []struct {
		at     time.Time
		kind   string
		detail map[string]string
	}{
		{at: at.Add(-2 * time.Hour), kind: "updated", detail: map[string]string{"version": "0", "from": "0-beta", "by": "owner"}},
		{at: at.Add(-time.Hour), kind: "updated", detail: map[string]string{"version": "1", "from": "0", "by": "owner"}},
		{at: at, kind: "rolled-back", detail: map[string]string{"version": "2", "from": "1", "by": systemupdate.ByAutomatic, "problem": "health"}},
	} {
		event := events.events[i]
		if !event.at.Equal(want.at) || event.actor != systemActor || event.action != "system.update.result."+want.kind {
			t.Errorf("event = %+v, want %s at %s", event, want.kind, want.at)
		}
		var detail map[string]string
		if err := json.Unmarshal([]byte(event.detail), &detail); err != nil {
			t.Fatal(err)
		}
		if !maps.Equal(detail, want.detail) {
			t.Errorf("%s detail = %+v, want %+v", want.kind, detail, want.detail)
		}
	}
}

func TestMissingAptSizeNoticeIsSeparateFromTheInstallProblem(t *testing.T) {
	api := New(nil, nil, nil, slog.New(slog.DiscardHandler))
	state := systemupdate.State{
		Phase: systemupdate.PhaseReady, Current: "1", Candidate: "2", SpaceEstimateIncomplete: true,
		Problem: &systemupdate.Problem{Code: systemupdate.ProblemDiskSpace, Detail: "100"},
	}
	got := api.document(t.Context(), systemupdate.Status{State: state})
	if !got.SpaceEstimateIncomplete || got.Problem != state.Problem {
		t.Fatalf("apt candidate = %+v; want both the notice and the distinct problem", got)
	}
	state.Image = &systemupdate.Image{Base: "1001"}
	if got = api.document(t.Context(), systemupdate.Status{State: state}); got.SpaceEstimateIncomplete {
		t.Fatalf("image candidate surfaced an apt notice: %+v", got)
	}
	state.Image, state.Candidate = nil, ""
	if got = api.document(t.Context(), systemupdate.Status{State: state}); got.SpaceEstimateIncomplete {
		t.Fatalf("no candidate surfaced an apt notice: %+v", got)
	}
}
