package updater

import (
	"os"
	"testing"
)

const updatedTo1003 = "updated 1.0.3 from 1.0.1 by owner"

// leaving1003 is a device that waits for the restart into the base before.
func leaving1003(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := boot1003(t)
	if state := runImage(t, s, RequestRevert); state.Phase != PhaseRestartPending {
		t.Fatalf("revert: %+v", state)
	}
	return s, host
}

// A restart that ends with another version than the one it was for is
// recorded as failed, although the boot itself completes.
func TestImageRestartThatDoesNotReachItsVersion(t *testing.T) {
	revertFailed := func(problem string) outcome {
		return outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.1", problem: problem,
			records: "failed 1.0.1 from 1.0.3 by owner: " + problem + ", " + updatedTo1003}
	}
	for _, tc := range []struct {
		name    string
		restart func(t *testing.T) *ImageService
		want    outcome
		detail  string
	}{
		{"the new base starts the product before", func(t *testing.T) *ImageService {
			s, host := newImageService(t)
			offerBase(t, s, "1003")
			runImage(t, s, RequestInstall)
			host.boot("1003")
			host.merge("1001")
			return s
		}, outcome{phase: PhaseRolledBack, current: "1.0.1", problem: ProblemRollback,
			records: "failed 1.0.3 from 1.0.1 by owner: rollback"},
			"the base 1003 started product 1001, not 1003"},
		{"the base before starts the product left", func(t *testing.T) *ImageService {
			s, host := leaving1003(t)
			host.boot("1001")
			host.merge("1003")
			return s
		}, revertFailed(ProblemInstall), "the base 1001 started product 1003, not 1001"},
		{"the base before does not start", func(t *testing.T) *ImageService {
			s, host := leaving1003(t)
			host.boot("1003")
			return s
		}, revertFailed(ProblemRollback), "the base 1001 did not start"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			expect(t, runImage(t, tc.restart(t), RequestBoot), tc.want, tc.detail)
		})
	}
}

// systemd-boot leaves a base that fails its boot check three times. The
// version before then has to pass its own check, with the copy of its
// databases put back when it needs it.
func TestImageBaseThatFailsItsBootIsLeft(t *testing.T) {
	const backup = "20261117T120000Z-1.0.1"
	rolledBack := func(kind, problem string) outcome {
		return outcome{phase: PhaseRolledBack, current: "1.0.1", rejected: "1.0.3", problem: problem,
			records: kind + " 1.0.3 from 1.0.1 by owner: " + problem}
	}
	const wentBack, check = "the base 1003 did not pass its boot check; systemd-boot went back to 1001", "FAIL anas-api.service"
	for _, tc := range []struct {
		name      string
		product   string // the one merged on the base before
		unhealthy bool   // 1001 fails its check on the databases the tries left
		healed    bool   // and passes it on the copy
		restore   error
		restored  string
		want      outcome
		detail    string
	}{
		{"the version before passes", "1001", false, false, nil, "", rolledBack(RecordRolledBack, ProblemBoot), ""},
		{"the base before starts the failed product", "1003", false, false, nil, "", rolledBack(RecordFailed, ProblemRollback),
			"the base started product 1003"},
		{"the version before needs its databases", "1001", true, true, nil, backup, rolledBack(RecordRolledBack, ProblemBoot), ""},
		{"its databases are not all put back", "1001", true, true, exitStatus(1), backup,
			rolledBack(RecordFailed, ProblemRollback), check},
		{"it fails its check with them too", "1001", true, false, nil, backup, rolledBack(RecordFailed, ProblemRollback), check},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			offerBase(t, s, "1003")
			runImage(t, s, RequestInstall)
			copyOf(t, s.Backups, backup, s.now())
			if err := os.Rename(host.uki("1003+3-0"), host.uki("1003+0-3")); err != nil {
				t.Fatal(err)
			}
			host.boot("1001")
			host.merge(tc.product)
			host.failing["1001"] = tc.unhealthy
			host.when("sh -c ", func() { host.failing["1001"] = !tc.healed })
			host.answers = map[string]answer{"sh -c ": {err: tc.restore}}
			expect(t, runImage(t, s, RequestTick), tc.want, wentBack, tc.detail)
			if got := host.restored(); got != tc.restored {
				t.Fatalf("restored %q, want %q", got, tc.restored)
			}
		})
	}
}

// Going back marks the UKI of the base that runs, and no other: not one
// whose sequence only starts the same.
func TestImageRevertDoesNotRetireAnotherBase(t *testing.T) {
	s, host := boot1003(t)
	other := host.uki("10030+2-1")
	writeFile(t, other, "another base")
	remove(t, host.uki("1003"))
	expect(t, runImage(t, s, RequestRevert), outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.1",
		problem: ProblemRollback,
		records: "failed 1.0.1 from 1.0.3 by owner: rollback, " + updatedTo1003}, "no UKI of the base 1003")
	if got := readFile(t, other); got != "another base" {
		t.Fatalf("the other base's UKI holds %q", got)
	}
}

// What a power cut stopped on one base is finished by the next run, in the
// direction and with the reason it was saved with.
func TestImageNextRunFinishesWhatAPowerCutStopped(t *testing.T) {
	const updated = "updated 1.0.2 from 1.0.1 by owner"
	for _, tc := range []struct {
		name, request string
		failing       string // the product that fails its check
		at            string // the command the cut comes at
		want          outcome
		product       string
	}{
		{"an install before it changed anything", RequestInstall, "", "preinst",
			outcome{phase: PhaseReady, current: "1.0.2", previous: "1.0.1", candidate: "1.0.3", problem: ProblemInstall,
				records: "failed 1.0.3 from 1.0.2 by owner: install, " + updated}, "1002"},
		{"an install after the switch", RequestInstall, "", "health assess",
			outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.2",
				records: "updated 1.0.3 from 1.0.2 by owner, " + updated}, "1003"},
		{"a rollback", RequestInstall, "1003", "systemctl reset-failed",
			outcome{phase: PhaseRolledBack, current: "1.0.2", previous: "1.0.1", rejected: "1.0.3", problem: ProblemCheck,
				records: "rolled-back 1.0.3 from 1.0.2 by owner: check, " + updated}, "1002"},
		{"a revert", RequestRevert, "", "systemd-sysext refresh",
			outcome{phase: PhaseUpToDate, current: "1.0.1", rejected: "1.0.2",
				records: "reverted 1.0.1 from 1.0.2 by owner, " + updated}, "1001"},
		{"putting 1.0.2 back after 1.0.1 failed", RequestRevert, "1001", "postinst configure 1.0.1",
			outcome{phase: PhaseUpToDate, current: "1.0.2", previous: "1.0.1", problem: ProblemCheck,
				records: "failed 1.0.1 from 1.0.2 by owner: check, " + updated}, "1002"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := installed1002(t)
			if tc.request == RequestInstall {
				publish(t, s.Staging, "1003", "1001", "1002")
				runImage(t, s, RequestCheck)
			}
			host.failing[tc.failing] = true
			cut(t, &host.scripted, tc.at, func() { runImage(t, s, tc.request) })
			expect(t, runImage(t, s, RequestTick), tc.want)
			if host.product() != tc.product {
				t.Fatalf("the device runs product %s, want %s", host.product(), tc.product)
			}
		})
	}
}

// After a cut during the switch no product may be merged. The version
// before is put back, with the copy of the databases made for this install
// when it needs it; the state the cut left does not name that copy yet.
func TestImageInstallCutDuringTheSwitchGoesBack(t *testing.T) {
	const backup = "20261117T120000Z-1.0.1"
	s, host := offered1002(t)
	copyOf(t, s.Backups, backup, s.now())
	cut(t, &host.scripted, "systemd-sysext refresh", func() { runImage(t, s, RequestInstall) })
	remove(t, s.ProductRelease)
	host.failing["1001"] = true // until its databases are back
	host.when("sh -c ", func() { host.failing["1001"] = false })
	expect(t, runImage(t, s, RequestBoot), outcome{phase: PhaseRolledBack, current: "1.0.1", rejected: "1.0.2",
		problem: ProblemNotInstalled, records: "rolled-back 1.0.2 from 1.0.1 by owner: not_installed"})
	if host.product() != "1001" || host.restored() != backup {
		t.Fatalf("product %s, restored %q; want 1001 with the copy made for this install", host.product(), host.restored())
	}
}

// A cut while a base is written leaves its UKI, which is written last, or
// not. Only a base with one can start.
func TestImageNextRunSettlesABaseAPowerCutStopped(t *testing.T) {
	for _, tc := range []struct {
		name string
		uki  string // the new base's UKI after the cut
		boot string
		want outcome
	}{
		{"not written", "", "1001", outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.3", problem: ProblemInstall,
			records: "failed 1.0.3 from 1.0.1 by owner: install"}},
		{"written, not started yet", "1003+3-0", "1001", outcome{phase: PhaseRestartPending, current: "1.0.1", candidate: "1.0.3"}},
		{"written and started", "1003+3-0", "1003",
			outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.1", records: updatedTo1003}},
		{"written and failed its boot", "1003+0-3", "1001", outcome{phase: PhaseRolledBack, current: "1.0.1", rejected: "1.0.3",
			problem: ProblemBoot, records: "rolled-back 1.0.3 from 1.0.1 by owner: boot"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			offerBase(t, s, "1003")
			cut(t, &host.scripted, "systemd-sysupdate", func() { runImage(t, s, RequestInstall) })
			if tc.uki != "" {
				writeFile(t, host.uki(tc.uki), "uki")
			}
			host.boot(tc.boot)
			expect(t, runImage(t, s, RequestBoot), tc.want)
			if host.product() != tc.boot {
				t.Fatalf("base %s runs product %s", tc.boot, host.product())
			}
		})
	}
}
