package updater

import (
	"errors"
	"testing"
)

func TestUntouchedRevertFailureKeepsAnExistingRollbackWarning(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	host.versions = append(host.versions, "3")
	host.checkFails["3"], host.checkFails["2"] = true, true
	run(t, service, RequestCheck)
	before := run(t, service, RequestInstall)
	if before.Phase != PhaseRolledBack || before.Current != "2" || before.Previous != "1" ||
		before.Problem == nil || before.Problem.Code != ProblemRollback {
		t.Fatalf("setup must leave a failed rollback warning while keeping version 1 available: phase=%q, current=%q, previous=%q, problem=%+v",
			before.Phase, before.Current, before.Previous, before.Problem)
	}

	host.installFails["1"] = true
	after := run(t, service, RequestRevert)
	if after.Current != before.Current || host.installed["a-nas"] != before.Current || after.Records[0].Kind != RecordFailed {
		t.Fatalf("refused revert must leave packages untouched and record failure: current=%q, installed=%q, record=%+v",
			after.Current, host.installed["a-nas"], after.Records[0])
	}
	if after.Phase != PhaseRolledBack || after.Problem == nil || after.Problem.Code != ProblemRollback {
		t.Fatalf("revert refused before changing any package hid the existing warning: phase=%q, problem=%+v",
			after.Phase, after.Problem)
	}
}

func TestUntouchedRevertFailureKeepsAnAlreadyReadyCandidate(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	host.versions = append(host.versions, "3")
	before := run(t, service, RequestCheck)
	if before.Phase != PhaseReady || before.Candidate != "3" || before.Current != "2" || before.Previous != "1" {
		t.Fatalf("setup must leave 3 ready while 2 is installed: phase=%q, candidate=%q, current=%q, previous=%q",
			before.Phase, before.Candidate, before.Current, before.Previous)
	}

	host.installFails["1"] = true
	after := run(t, service, RequestRevert)
	if after.Current != before.Current || host.installed["a-nas"] != before.Current || after.Records[0].Kind != RecordFailed {
		t.Fatalf("refused revert must leave packages untouched and record failure: current=%q, installed=%q, record=%+v",
			after.Current, host.installed["a-nas"], after.Records[0])
	}
	if after.Problem != nil || after.Records[0].Problem == nil {
		t.Fatalf("revert failure belongs in history only: %+v", after)
	}
	if after.Phase != before.Phase || after.Candidate != before.Candidate || after.RevertBefore != nil {
		t.Fatalf("revert refused before changing any package hid the already ready candidate: phase=%q, candidate=%q",
			after.Phase, after.Candidate)
	}
}

// The updater persists its operation before apt starts. A new process can
// therefore finish this request on boot; the warning must survive this path
// as well as the uninterrupted one.
func TestInterruptedUntouchedRevertKeepsAnExistingRollbackWarning(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	run(t, service, RequestInstall)
	host.versions = append(host.versions, "3")
	host.checkFails["3"], host.checkFails["2"] = true, true
	run(t, service, RequestCheck)
	before := run(t, service, RequestInstall)
	if before.Problem == nil || before.Problem.Code != ProblemRollback || before.Current != "2" || before.Previous != "1" {
		t.Fatalf("setup must leave a rollback warning and version 1 available: %+v", before)
	}

	// Capture only the actual state saved by RequestRevert; no fixture
	// invents persisted fields that the real updater forgot to save.
	cut := errors.New("test stopped while the first revert apt call was starting")
	host.onInstall = func(version string) {
		if version == "1" {
			panic(cut)
		}
	}
	func() {
		defer func() {
			got := recover()
			if err, ok := got.(error); !ok || !errors.Is(err, cut) {
				t.Fatalf("expected to interrupt apt before installing version 1, got %v", got)
			}
		}()
		run(t, service, RequestRevert)
	}()
	interrupted := load(t, service)
	if interrupted.Phase != PhaseRollingBack || !interrupted.Reverting || interrupted.Target != "1" || interrupted.DpkgBefore == "" {
		t.Fatalf("no durable interrupted revert: %+v", interrupted)
	}
	host.onInstall = nil
	host.installFails["1"] = true
	restarted, _ := newService(t, host)
	restarted.Store = service.Store
	after := run(t, restarted, RequestBoot)
	if after.Current != before.Current || host.installed["a-nas"] != before.Current || len(after.Records) != len(before.Records)+1 {
		t.Fatalf("boot must leave version 2 installed and record one more result: %+v", after)
	}
	record := after.Records[0]
	if record.Kind != RecordFailed || record.Version != "1" || record.From != "2" || record.By != "owner" || record.Problem == nil || record.Problem.Code != ProblemInstall {
		t.Fatalf("failed attempt must remain in history separately from the rollback warning: %+v", record)
	}
	if after.Phase != PhaseRolledBack || after.Problem == nil || *after.Problem != *before.Problem || after.RevertBefore != nil {
		t.Fatalf("boot erased the original rollback warning: phase=%q, problem=%+v, original=%+v", after.Phase, after.Problem, before.Problem)
	}
	checked := run(t, restarted, RequestCheck)
	if checked.Phase != PhaseRolledBack || checked.Problem == nil || *checked.Problem != *before.Problem {
		t.Fatalf("a check must retain the original warning until recovery succeeds: phase=%q, problem=%+v", checked.Phase, checked.Problem)
	}
}

func TestAnInterruptedRevertFromTheOlderUpdaterStillFinishes(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	// Older updater persisted only the operation, not the preceding display.
	state.Phase, state.Reverting = PhaseRollingBack, true
	state.Target, state.From, state.By = state.Previous, state.Current, "owner"
	state.DpkgBefore = service.dpkgDigest(t.Context())
	if err := service.Store.Save(state); err != nil {
		t.Fatal(err)
	}
	after := run(t, service, RequestBoot)
	if after.Current != "1" || host.installed["a-nas"] != "1" || after.Reverting || after.Records[0].Kind != RecordReverted {
		t.Fatalf("the old in-progress state must still finish reverting: %+v", after)
	}
}
