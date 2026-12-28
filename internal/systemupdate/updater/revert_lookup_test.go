package updater

import (
	"slices"
	"testing"
	"time"
)

const previousLookup = "apt-cache madison a-nas"

// unreadableLists is a lookup that fails; it can still print the matching row.
var unreadableLists = answer{
	" a-nas | 1 | file:/fixture dev/main amd64 Packages\nE: The package lists could not be read.\n", exitStatus(100),
}

// The version before is forgotten only when the source is read and no longer
// has it; not being able to look does not hide a newer version either.
func TestACheckLooksWhetherTheSourceStillHasTheVersionBefore(t *testing.T) {
	service, host, _ := updated(t)
	const records = "check-failed by owner: candidate, updated 2 from 1 by owner"
	host.answers = map[string]answer{previousLookup: unreadableLists}
	expect(t, run(t, service, RequestCheck),
		outcome{phase: PhaseCheckFailed, current: "2", previous: "1", problem: ProblemCandidate, records: records}, "could not be read")
	host.versions = []string{"1", "2", "3"}
	expect(t, run(t, service, RequestCheck), outcome{phase: PhaseReady, current: "2", previous: "1", candidate: "3", records: records})
	host.answers, host.versions = nil, []string{"1", "2"}
	expect(t, run(t, service, RequestCheck), outcome{phase: PhaseUpToDate, current: "2", previous: "1", records: records})
	host.versions = []string{"2"}
	expect(t, run(t, service, RequestCheck), outcome{phase: PhaseUpToDate, current: "2", records: records})
}

// The page offers to go back from the last check's answer. When the source
// cannot be read by then, or has dropped that version, nothing is installed
// and the administrator sees why; a version on offer stays.
func TestARevertWithoutTheVersionBeforeIsAFailedCheck(t *testing.T) {
	const updatedTo2 = "updated 2 from 1 by owner"
	refused := outcome{phase: PhaseCheckFailed, current: "2", problem: ProblemCandidate,
		records: "check-failed by owner: candidate, " + updatedTo2}
	stillThere := refused
	stillThere.previous = "1"
	afterTick := stillThere
	afterTick.records = "check-failed by owner: candidate, check-failed by automatic: candidate, " + updatedTo2
	for _, tc := range []struct {
		name       string
		unreadable bool // rather than dropped by the source
		offered    Phase
		failedTick bool // the hourly check failed for the same reason before
		want       outcome
		detail     string
	}{
		{"unreadable lists", true, "", false, stillThere, "The package lists could not be read."},
		{"version gone", false, "", false, refused, "a-nas 1 is no longer in the package source"},
		{"version gone, 3 ready", false, PhaseReady, false,
			outcome{phase: PhaseReady, current: "2", candidate: "3", records: refused.records}, "no longer in the package source"},
		{"unreadable lists, 3 to download", true, PhaseAvailable, false,
			outcome{phase: PhaseAvailable, current: "2", previous: "1", candidate: "3", records: refused.records}, "could not be read"},
		{"unreadable lists since the last tick", true, "", true, afterTick, "could not be read"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			service, host, now := updated(t)
			host.answers = map[string]answer{}
			if tc.offered != "" {
				host.versions = append(host.versions, "3")
				if tc.offered == PhaseAvailable {
					host.answers[aptPlan] = answer{output: networkPackage}
				}
				run(t, service, RequestCheck)
			}
			if tc.unreadable {
				host.answers[previousLookup] = unreadableLists
			} else {
				host.versions = slices.DeleteFunc(host.versions, func(version string) bool { return version == "1" })
			}
			if tc.failedTick {
				*now = now.Add(24 * time.Hour)
				run(t, service, RequestTick)
			}
			host.calls = nil
			// A lookup that fails also ends the run with an error.
			err := service.Run(t.Context(), Request{Kind: RequestRevert, By: "owner"})
			expect(t, load(t, service.Store), tc.want, "cannot start the revert: ", tc.detail)
			if (err != nil) != tc.unreadable || host.release() != "2" || host.ran("apt-get") {
				t.Fatalf("err = %v, installed: %v, calls = %v; want nothing done", err, host.installed, host.calls)
			}
		})
	}
}
