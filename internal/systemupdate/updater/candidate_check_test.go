package updater

import (
	"testing"
	"time"
)

// A check that fails says why, is one line of the history however often the
// hourly timer meets the same failure, and is over once a check succeeds.
func TestACheckThatFails(t *testing.T) {
	const installed = "dpkg-query --show --showformat=${db:Status-Status} ${Version} "
	unreadable := answer{"dpkg-query: error: failed to open package info file", exitStatus(2)}
	for _, tc := range []struct {
		name, command   string
		answer          answer
		problem, detail string
	}{
		{"the key refuses the source", "apt-get update",
			answer{"W: OpenPGP signature verification failed: file:/var/local/a-nas-repository dev InRelease\n", exitStatus(100)},
			ProblemSignature, "OpenPGP signature verification failed"},
		{"apt only warns that the key refuses the source", "apt-get update",
			answer{"W: OpenPGP signature verification failed: file:/var/local/a-nas-repository dev InRelease\n", nil},
			ProblemSignature, "OpenPGP signature verification failed"},
		{"the source is not reached", "apt-get update",
			answer{"E: Failed to fetch https://example.invalid/dists/dev/InRelease\n", exitStatus(100)},
			ProblemUnreachable, "Failed to fetch"},
		{"dpkg cannot be read", installed + "a-nas", unreadable, ProblemCandidate, "failed to open"},
		{"a-nas is not installed", installed + "a-nas", answer{"", exitStatus(1)}, ProblemNotInstalled, "not installed"},
		{"the console may be installed", installed + "a-nas-console", unreadable, ProblemInstall, "a-nas-console"},
		{"apt cannot read the candidate", "apt-cache policy a-nas", answer{"E: The package lists could not be read", exitStatus(100)},
			ProblemCandidate, "read the candidate: exit status 100: E: The package lists could not be read"},
		{"the versions cannot be compared", "dpkg --compare-versions", answer{"", exitStatus(2)},
			ProblemCandidate, "compare package versions 2 and 1"},
		{"apt cannot install the version", aptPlan,
			answer{"E: Unable to correct problems, you have held broken packages.\n", exitStatus(100)},
			ProblemInstall, "apt cannot install a-nas=2 a-nas-host=2: E: Unable to correct problems"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.versions = []string{"1"}
			service, now := newService(t, host)
			expect(t, run(t, service, RequestCheck), outcome{phase: PhaseUpToDate, current: "1"})

			host.versions, host.answers = []string{"1", "2"}, map[string]answer{tc.command: tc.answer}
			failed := outcome{phase: PhaseCheckFailed, current: "1", problem: tc.problem, records: "check-failed by owner: " + tc.problem}
			expect(t, run(t, service, RequestCheck), failed, tc.detail)
			*now = now.Add(time.Hour)
			state := run(t, service, RequestTick)
			expect(t, state, failed, tc.detail)
			if !state.CheckedAt.Equal(*now) {
				t.Fatalf("checked at %s, want again after an hour", state.CheckedAt)
			}

			host.answers = nil
			*now = now.Add(time.Hour)
			expect(t, run(t, service, RequestTick), outcome{phase: PhaseReady, current: "1", candidate: "2", records: failed.records})
			// The same failure after a check that succeeded is a new line.
			host.answers = map[string]answer{tc.command: tc.answer}
			failed.candidate, failed.records = "2", failed.records+", "+failed.records
			expect(t, run(t, service, RequestCheck), failed)
		})
	}
}
