package updater

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
)

const previousListError = "the package lists could not be read"

type previousLookupHost struct {
	*fakeHost
	lookupErr error
}

func (h *previousLookupHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	output, err := h.fakeHost.Run(ctx, name, args...)
	if name == "apt-cache" && slices.Equal(args, []string{"madison", "a-nas"}) && h.lookupErr != nil {
		// A failed command can leave the matching row in its output.
		return append(output, []byte("\nE: "+previousListError+"\n")...), h.lookupErr
	}
	return output, err
}

func TestCheckKeepsPreviousWhenThePackageLookupFails(t *testing.T) {
	host := newFakeHost()
	service, now := newService(t, host)
	run(t, service, RequestCheck)
	before := run(t, service, RequestInstall)
	service.Commands = &previousLookupHost{fakeHost: host, lookupErr: errors.New("exit status 100")}
	host.calls = nil
	*now = now.Add(checkInterval)

	failed := run(t, service, RequestTick)
	if failed.Previous != "1" || failed.Current != "2" || failed.Phase != PhaseCheckFailed {
		t.Errorf("check: current %q, previous %q, phase %q; want 2, 1, check-failed", failed.Current, failed.Previous, failed.Phase)
	}
	if host.ran("apt-get install") || !host.ran("apt-cache madison a-nas") {
		t.Errorf("check must read the source without installing: %v", host.calls)
	}
	if failed.Problem == nil || failed.Problem.Code != "candidate" || !strings.Contains(failed.Problem.Detail, previousListError) ||
		len(failed.Records) != len(before.Records)+1 || failed.Records[0].Kind != RecordCheckFailed ||
		failed.Records[0].By != ByAutomatic || !reflect.DeepEqual(failed.Records[1:], before.Records) {
		t.Errorf("check: problem %+v, history %+v; want the cause and one new automatic check failure", failed.Problem, failed.Records)
	}
	if again := run(t, service, RequestTick); !reflect.DeepEqual(again.Records, failed.Records) {
		t.Errorf("same failure on next tick repeated the record: %+v", again.Records)
	}

	service.Commands = host
	host.calls = nil
	recovered := run(t, service, RequestTick)
	if recovered.Previous != "1" || recovered.Phase != PhaseUpToDate || recovered.Problem != nil ||
		recovered.LastCheckProblem != nil || !host.ran("apt-cache madison a-nas") || host.ran("apt-get install") {
		t.Errorf("next tick must recheck the same prior release without installing: state %+v, commands %v", recovered, host.calls)
	}
}

func TestPreviousLookupFailureDoesNotHideANewCandidate(t *testing.T) {
	for _, tc := range []struct {
		name, uris string
		phase      Phase
	}{
		{name: "no download needed", phase: PhaseReady},
		{name: "download needed", phase: PhaseAvailable,
			uris: "'https://example.invalid/a-nas_3_amd64.deb' a-nas_3_amd64.deb 100 SHA256:00\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			installed := run(t, service, RequestInstall)
			host.versions = []string{"1", "2", "3"}
			host.uris = tc.uris
			service.Commands = &previousLookupHost{fakeHost: host, lookupErr: errors.New("exit status 100")}
			installs := 0
			host.onInstall = func(string) { installs++ }
			host.calls = nil

			got := run(t, service, RequestCheck)
			if got.Candidate != "3" || got.Phase != tc.phase ||
				!host.ran("apt-cache policy a-nas") || !slices.ContainsFunc(host.calls, func(call string) bool {
				return strings.HasPrefix(call, "apt-get install") && strings.Contains(call, "--print-uris") &&
					strings.Contains(call, "a-nas=3")
			}) {
				t.Errorf("working forward plan must remain visible after the prior-version lookup fails: state %+v, commands %v", got, host.calls)
			}
			if got.Previous != "1" || got.Current != "2" || host.installed["a-nas"] != "2" ||
				!host.ran("apt-cache madison a-nas") || installs != 0 {
				t.Errorf("check must not erase the previous version or start an installer: state %+v, commands %v", got, host.calls)
			}
			if got.Problem != nil || got.LastCheckProblem != nil || !reflect.DeepEqual(got.Records, installed.Records) {
				t.Errorf("a valid forward plan must not be recorded as a failed update check: %+v", got)
			}
		})
	}
}

func TestPreviousLookupFailureKeepsRollbackWarningAndManualRetry(t *testing.T) {
	for _, request := range []string{RequestCheck, RequestRevert} {
		t.Run(request, func(t *testing.T) {
			host := newFakeHost()
			service, now := newService(t, host)
			run(t, service, RequestCheck)
			run(t, service, RequestInstall)
			host.versions = append(host.versions, "3")
			host.checkFails["3"] = true
			run(t, service, RequestCheck)
			warning := run(t, service, RequestInstall)
			if warning.Phase != PhaseRolledBack || warning.Previous != "1" || warning.Current != "2" ||
				warning.Problem == nil || warning.Records[0].Kind != RecordRolledBack {
				t.Fatalf("setup did not leave a warning and previous version: %+v", warning)
			}

			lookupErr := errors.New("exit status 100")
			service.Commands = &previousLookupHost{fakeHost: host, lookupErr: lookupErr}
			host.calls = nil
			err := service.Run(t.Context(), Request{Kind: request, By: "owner"})
			failed := load(t, service)
			if failed.Current != "2" || failed.Previous != "1" || failed.Phase != PhaseRolledBack ||
				!reflect.DeepEqual(failed.Problem, warning.Problem) || failed.Reverting || failed.Target != "" ||
				failed.From != "" || failed.RevertBefore != nil || !host.ran("apt-cache madison a-nas") || host.ran("apt-get install") {
				t.Errorf("failed lookup must preserve the prior release and warning without starting a revert: state %+v, commands %v", failed, host.calls)
			}
			if len(failed.Records) != len(warning.Records)+1 || failed.Records[0].Kind != RecordCheckFailed ||
				failed.Records[0].By != "owner" || failed.Records[0].Problem == nil ||
				failed.Records[0].Problem.Code != "candidate" || !strings.Contains(failed.Records[0].Problem.Detail, previousListError) ||
				!reflect.DeepEqual(failed.Records[1:], warning.Records) {
				t.Errorf("failed lookup must add one failure with the administrator and cause: %+v", failed.Records)
			}
			if request == RequestRevert {
				if !errors.Is(err, lookupErr) || !strings.Contains(err.Error(), previousListError) {
					t.Errorf("manual refusal must report the original read error: %v", err)
				}
				if !slices.Equal(host.calls, []string{"apt-cache madison a-nas"}) {
					t.Errorf("manual preflight must do only the read: %v", host.calls)
				}
			} else {
				if err != nil {
					t.Errorf("a failed source check is recorded, not returned: %v", err)
				}
				*now = now.Add(checkInterval)
				if again := run(t, service, RequestTick); !reflect.DeepEqual(again.Records, failed.Records) {
					t.Errorf("automatic check must not duplicate the failure or replace its original initiator: %+v", again.Records)
				}
			}

			service.Commands = host
			host.calls = nil
			checked := run(t, service, RequestCheck)
			if checked.Previous != "1" || checked.Phase != PhaseRolledBack || !reflect.DeepEqual(checked.Problem, warning.Problem) ||
				!host.ran("apt-cache madison a-nas") || host.ran("apt-get install") {
				t.Errorf("source recovery must not automatically replay the refused revert: state %+v, commands %v", checked, host.calls)
			}
			host.calls = nil
			reverted := run(t, service, RequestRevert)
			if reverted.Current != "1" || reverted.Previous != "" || reverted.Records[0].Kind != RecordReverted ||
				!host.ran("apt-cache madison a-nas") || !host.ran("apt-get install") || host.installed["a-nas"] != "1" {
				t.Errorf("new explicit request should revert only after fresh confirmation: state %+v, commands %v", reverted, host.calls)
			}
		})
	}
}

func TestAcceptedRevertCanResumeWhenThePackageLookupWouldFail(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	accepted := run(t, service, RequestInstall)
	accepted.RevertBefore = &RevertDisplay{Phase: accepted.Phase}
	accepted.Phase, accepted.Reverting, accepted.Target, accepted.From, accepted.By =
		PhaseRollingBack, true, accepted.Previous, accepted.Current, "original-administrator"
	if err := service.Store.Save(accepted); err != nil {
		t.Fatal(err)
	}
	service.Commands = &previousLookupHost{fakeHost: host, lookupErr: errors.New("exit status 100")}
	host.calls = nil

	resumed := run(t, service, RequestRevert)
	if resumed.Current != "1" || resumed.Previous != "" || resumed.Phase != PhaseUpToDate ||
		resumed.Records[0].Kind != RecordReverted || resumed.Records[0].By != "original-administrator" ||
		host.ran("apt-cache madison a-nas") || !host.ran("apt-get install") {
		t.Errorf("busy request must resume the already accepted revert without checking the source again: state %+v, commands %v", resumed, host.calls)
	}
}

// The source can fail to answer, or answer that it no longer has the version.
// Either way the administrator asked for a revert that does not start, and
// the page must say so.
func TestManualRevertWithoutThePreviousVersionIsAFailedCheck(t *testing.T) {
	for _, lookup := range []struct {
		name, detail, previous string
		breaks                 func(*Service, *fakeHost)
	}{
		{name: "unreadable lists", detail: previousListError, previous: "1", breaks: func(service *Service, host *fakeHost) {
			service.Commands = &previousLookupHost{fakeHost: host, lookupErr: errors.New("exit status 100")}
		}},
		{name: "version gone", detail: "a-nas 1 is no longer in the package source", breaks: func(_ *Service, host *fakeHost) {
			host.versions = slices.DeleteFunc(host.versions, func(version string) bool { return version == "1" })
		}},
	} {
		for _, shown := range []struct {
			name, uris string
			newer      bool
			phase      Phase
		}{
			{name: "up to date", phase: PhaseCheckFailed},
			// Reading back says nothing about the version on offer.
			{name: "ready", newer: true, phase: PhaseReady},
			{name: "available", newer: true, phase: PhaseAvailable,
				uris: "'https://example.invalid/a-nas_3_amd64.deb' a-nas_3_amd64.deb 100 SHA256:00\n"},
		} {
			t.Run(lookup.name+"/"+shown.name, func(t *testing.T) {
				host := newFakeHost()
				service, _ := newService(t, host)
				run(t, service, RequestCheck)
				before := run(t, service, RequestInstall)
				if shown.newer {
					host.versions, host.uris = append(host.versions, "3"), shown.uris
					if before = run(t, service, RequestCheck); before.Phase != shown.phase || before.Candidate != "3" {
						t.Fatalf("setup did not offer the newer version: %+v", before)
					}
				}
				lookup.breaks(service, host)
				host.calls = nil

				_ = service.Run(t.Context(), Request{Kind: RequestRevert, By: "owner"})
				failed := load(t, service)
				if len(failed.Records) != len(before.Records)+1 || !reflect.DeepEqual(failed.Records[1:], before.Records) {
					t.Fatalf("the refused revert must add one record: %+v", failed.Records)
				}
				record := failed.Records[0]
				if record.Kind != RecordCheckFailed || record.By != "owner" || record.Problem == nil ||
					record.Problem.Code != ProblemCandidate || !strings.Contains(record.Problem.Detail, lookup.detail) {
					t.Errorf("record %+v, problem %+v; want a failed check by owner with the cause", record, record.Problem)
				}
				if failed.Phase != shown.phase || failed.Candidate != before.Candidate || failed.DownloadBytes != before.DownloadBytes {
					t.Errorf("phase %q, candidate %q; want %q, %q", failed.Phase, failed.Candidate, shown.phase, before.Candidate)
				}
				wantProblem := record.Problem
				if shown.newer {
					wantProblem = nil
				}
				if !reflect.DeepEqual(failed.Problem, wantProblem) {
					t.Errorf("problem on the page %+v, want %+v", failed.Problem, wantProblem)
				}
				if failed.Current != "2" || failed.Previous != lookup.previous || failed.Reverting || failed.Target != "" ||
					!slices.Equal(host.calls, []string{"apt-cache madison a-nas"}) {
					t.Errorf("no revert may start: state %+v, commands %v", failed, host.calls)
				}

				_ = service.Run(t.Context(), Request{Kind: RequestRevert, By: "owner"})
				if again := load(t, service); !reflect.DeepEqual(again.Records, failed.Records) {
					t.Errorf("the same refusal again repeated the record: %+v", again.Records)
				}
			})
		}
	}
}

// The hourly check may have recorded the unreadable lists already; the
// administrator's refused revert is still a line of its own.
func TestManualRevertIsRecordedAfterAnAutomaticCheckFailedTheSameWay(t *testing.T) {
	host := newFakeHost()
	service, now := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	service.Commands = &previousLookupHost{fakeHost: host, lookupErr: errors.New("exit status 100")}
	*now = now.Add(checkInterval)
	before := run(t, service, RequestTick)
	if before.Phase != PhaseCheckFailed || before.Records[0].By != ByAutomatic {
		t.Fatalf("setup did not leave an automatic check failure: %+v", before)
	}

	_ = service.Run(t.Context(), Request{Kind: RequestRevert, By: "owner"})
	failed := load(t, service)
	if len(failed.Records) != len(before.Records)+1 || failed.Records[0].Kind != RecordCheckFailed || failed.Records[0].By != "owner" {
		t.Errorf("the refused revert must be recorded for the administrator: %+v", failed.Records)
	}
}
