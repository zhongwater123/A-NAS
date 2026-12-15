package updater

import (
	"testing"
	"time"
)

const candidatePolicy = "apt-cache policy a-nas"
const unreadablePackageLists = "E: The package lists could not be read"

func requireCandidateFailureRecord(t *testing.T, state State, at time.Time, by string) {
	t.Helper()
	want := Problem{Code: ProblemCandidate, Detail: "read the candidate: exit status 100: " + unreadablePackageLists}
	if state.LastCheckProblem == nil || *state.LastCheckProblem != want {
		t.Fatalf("last check problem = %+v, want %+v", state.LastCheckProblem, want)
	}
	if len(state.Records) == 0 {
		t.Fatal("candidate failure was not recorded")
	}
	record := state.Records[0]
	if record.Kind != RecordCheckFailed || record.By != by || record.Problem == nil || *record.Problem != want || !record.At.Equal(at) {
		t.Fatalf("record = %+v, problem = %+v; want a check failure at %s by %s", record, record.Problem, at, by)
	}
}

func TestCandidateReadFailureRetriesOnNextTick(t *testing.T) {
	host := newFakeHost()
	host.versions = []string{"1"}
	service, now := newService(t, host)
	if state := run(t, service, RequestCheck); state.Phase != PhaseUpToDate || state.Problem != nil {
		t.Fatalf("initial check = %+v, want up-to-date", state)
	}

	// The index refresh still works; only the local candidate lookup fails.
	answers := map[string]answer{candidatePolicy: {unreadablePackageLists, exitStatus(100)}}
	service.Commands = answering{Commands: host, answers: answers}
	*now = now.Add(time.Minute)
	firstFailure := *now
	err := service.Run(t.Context(), Request{Kind: RequestCheck, By: "owner"})
	state := load(t, service)
	if err != nil || state.Phase != PhaseCheckFailed || state.Problem == nil ||
		state.LastCheckProblem == nil || *state.Problem != *state.LastCheckProblem || len(state.Records) != 1 {
		t.Fatalf("candidate lookup: err=%v, phase=%s, problem=%+v, records=%+v; want one check failure", err, state.Phase, state.Problem, state.Records)
	}
	requireCandidateFailureRecord(t, state, firstFailure, "owner")

	host.calls = nil
	*now = now.Add(time.Hour)
	state = run(t, service, RequestTick)
	if !host.ran("apt-get update") || !state.CheckedAt.Equal(*now) || state.Phase != PhaseCheckFailed || len(state.Records) != 1 {
		t.Fatalf("next hourly tick = %+v, calls = %v; want a check without a duplicate record", state, host.calls)
	}
	requireCandidateFailureRecord(t, state, firstFailure, "owner")

	delete(answers, candidatePolicy)
	host.versions = []string{"1", "2"}
	*now = now.Add(time.Hour)
	state = run(t, service, RequestTick)
	if state.Phase != PhaseReady || state.Candidate != "2" || state.Problem != nil ||
		state.LastCheckProblem != nil || len(state.Records) != 1 {
		t.Fatalf("recovered tick = %+v, want version 2 ready and the failure only in history", state)
	}
}

func TestCandidateReadFailureKeepsRollbackWarning(t *testing.T) {
	host := newFakeHost()
	service, now := newService(t, host)
	warning := Problem{Code: ProblemCheck, Detail: "the new version failed its health check"}
	rolledBack := Record{At: *now, Kind: RecordRolledBack, Version: "2", By: ByAutomatic, Problem: &warning}
	if err := service.Store.Save(State{
		Phase: PhaseRolledBack, Current: "1", CheckedAt: *now, Problem: &warning, Records: []Record{rolledBack},
	}); err != nil {
		t.Fatal(err)
	}
	service.Commands = answering{Commands: host, answers: map[string]answer{
		candidatePolicy: {unreadablePackageLists, exitStatus(100)},
	}}
	*now = now.Add(checkInterval)
	checked := *now
	err := service.Run(t.Context(), Request{Kind: RequestTick})
	state := load(t, service)
	if err != nil || state.Phase != PhaseRolledBack || state.Problem == nil || *state.Problem != warning ||
		len(state.Records) != 2 || state.Records[1].Kind != RecordRolledBack ||
		state.Records[1].Problem == nil || *state.Records[1].Problem != warning {
		t.Fatalf("rollback with failed check: err=%v, phase=%s, problem=%+v, records=%+v; want the original warning and a separate failure", err, state.Phase, state.Problem, state.Records)
	}
	requireCandidateFailureRecord(t, state, checked, ByAutomatic)

	host.calls = nil
	*now = now.Add(time.Hour)
	state = run(t, service, RequestTick)
	if host.ran("apt-get update") || !state.CheckedAt.Equal(checked) {
		t.Fatalf("the rollback's normal daily check interval was shortened: checked=%v, calls=%v", state.CheckedAt, host.calls)
	}
}
