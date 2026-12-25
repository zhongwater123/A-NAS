package updater

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestRevertCandidatePlanResumesAfterInterruption(t *testing.T) {
	for _, tc := range []struct {
		name, request                  string
		cutAgain, failPlan, cutCompare bool
	}{
		{name: "boot completes the local plan", request: RequestBoot},
		{name: "cut during version comparison", request: RequestBoot, cutCompare: true},
		{name: "timer completes it without reboot", request: RequestTick},
		{name: "two process cuts still leave one revert", request: RequestBoot, cutAgain: true},
		{name: "missing local package is a failed check", request: RequestBoot, failPlan: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			service, now := newService(t, host)
			run(t, service, RequestCheck)
			run(t, service, RequestInstall)
			host.versions = append(host.versions, "3")
			before := run(t, service, RequestCheck)
			if before.Phase != PhaseReady || before.Current != "2" || before.Candidate != "3" {
				t.Fatalf("want newer candidate on version 2: %+v", before)
			}
			settings := before.Settings
			settings.AutoDownload = false
			if err := service.Store.SaveSettings(settings); err != nil {
				t.Fatal(err)
			}
			host.uris = "'https://example.invalid/a-nas_3_amd64.deb' a-nas_3_amd64.deb 100 SHA256:00\n"
			cutRevertPlan(t, service, host, RequestRevert, tc.cutCompare)
			interrupted := load(t, service)
			if interrupted.Current != "1" || interrupted.Phase.Busy() || interrupted.Reverting ||
				len(interrupted.Records) != len(before.Records)+1 || interrupted.Records[0].Kind != RecordReverted ||
				!slices.Contains(interrupted.Rejected, "2") || interrupted.Candidate != "" || interrupted.DownloadBytes != 0 {
				t.Fatalf("successful revert must be saved before planning without showing the old plan: %+v", interrupted)
			}

			restarted, _ := newService(t, host)
			restarted.Store = service.Store
			restarted.Now = func() time.Time { return now.Add(time.Minute) }
			if tc.cutAgain {
				cutRevertPlan(t, restarted, host, tc.request, false)
			}
			host.calls = nil
			if tc.failPlan {
				host.urisErr = errors.New("version 3 disappeared from the local package lists")
			}
			after := run(t, restarted, tc.request)
			if host.installed["a-nas"] != "1" || after.Current != "1" || !slices.Equal(after.Rejected, interrupted.Rejected) || after.RevertReplan != "" {
				t.Fatalf("resumption changed the completed revert or left pending work: %+v", after)
			}
			planningCalls := 0
			for _, call := range host.calls {
				if strings.Contains(call, "--print-uris") {
					planningCalls++
					if !strings.Contains(call, "a-nas=3") {
						t.Fatalf("unexpected candidate planned: %s", call)
					}
				} else if strings.Contains(call, " --simulate ") {
					if !strings.Contains(call, "a-nas=3") {
						t.Fatalf("unexpected candidate's space estimated: %s", call)
					}
				} else if strings.HasPrefix(call, "apt-get ") || strings.HasPrefix(call, "dpkg --configure") {
					t.Fatalf("resumption must only read the local plan, not replay or fetch: %s", call)
				}
			}
			if planningCalls != 1 {
				t.Fatalf("want exactly one resumed plan, got %d calls: %v", planningCalls, host.calls)
			}
			if tc.failPlan {
				if after.Phase != PhaseCheckFailed || after.Candidate != "" || after.DownloadBytes != 0 || len(after.Records) != len(interrupted.Records)+1 ||
					after.Records[0].Kind != RecordCheckFailed || after.Records[1].Kind != RecordReverted {
					t.Fatalf("bad plan must not erase the successful revert or show a stale candidate: %+v", after)
				}
				host.urisErr = nil
				after = run(t, restarted, RequestTick)
			} else if !slices.EqualFunc(after.Records, interrupted.Records, func(a, b Record) bool {
				return a.Kind == b.Kind && a.Version == b.Version && a.From == b.From && a.At.Equal(b.At)
			}) {
				t.Fatalf("resumption rewrote or added operation records: %+v", after.Records)
			}
			if after.Phase != PhaseAvailable || after.Candidate != "3" || after.DownloadBytes != 100 || after.DownloadedBytes != 0 {
				t.Fatalf("candidate must reflect the re-planned download from version 1, not the old plan: %+v", after)
			}
		})
	}
}

// A plan apt makes again ends the run of identical failures, so the same
// failure after it is a new record.
func TestPlanAfterRevertEndsTheSeriesOfFailedPlans(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	host.versions = append(host.versions, "3")
	run(t, service, RequestCheck)
	host.urisErr = errExit
	failed := run(t, service, RequestCheck)
	if failed.Phase != PhaseCheckFailed || failed.Candidate != "3" || failed.Records[0].Kind != RecordCheckFailed {
		t.Fatalf("setup must leave 3 known and its last plan failed: %+v", failed)
	}

	host.urisErr = nil
	reverted := run(t, service, RequestRevert)
	if reverted.Phase != PhaseReady || reverted.Candidate != "3" || reverted.Records[0].Kind != RecordReverted {
		t.Fatalf("revert = %+v; want 3 planned again from version 1", reverted)
	}
	host.urisErr = errExit
	again := run(t, service, RequestCheck)
	if again.Phase != PhaseCheckFailed || len(again.Records) != len(reverted.Records)+1 || again.Records[0].Kind != RecordCheckFailed {
		t.Fatalf("after a plan that worked, the same failure left records %+v; want a new one", again.Records)
	}
}

func TestRevertComparisonFailureIsNotANegativeComparison(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	host.versions = append(host.versions, "3")
	run(t, service, RequestCheck)
	service.Commands = answering{Commands: host, answers: map[string]answer{"dpkg --compare-versions 3 gt 2": {"comparison unavailable", exitStatus(2)}}}
	state := run(t, service, RequestRevert)
	if state.Current != "1" || state.Phase != PhaseCheckFailed || state.Problem == nil || state.Problem.Code != ProblemCandidate || state.Records[0].Kind != RecordCheckFailed || state.Records[1].Kind != RecordReverted {
		t.Fatalf("comparison failure erased: %+v", state)
	}
}

func cutRevertPlan(t *testing.T, service *Service, host *fakeHost, request string, compare bool) {
	t.Helper()
	cut := errors.New("test stopped during read-only package planning")
	if compare {
		host.onCompare = func() { panic(cut) }
	} else {
		host.onPlan = func() { panic(cut) }
	}
	defer func() {
		host.onPlan, host.onCompare = nil, nil
		got := recover()
		if err, ok := got.(error); !ok || !errors.Is(err, cut) {
			t.Fatalf("expected to cut during apt planning; got %v", got)
		}
	}()
	run(t, service, request)
}
