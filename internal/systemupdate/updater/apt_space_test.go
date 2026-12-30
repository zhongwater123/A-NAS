package updater

import (
	"fmt"
	"strconv"
	"testing"
)

// sizeQuery is the command line that reads packages' installed sizes.
const sizeQuery = "apt-cache --no-all-versions show "

// The disk has to hold what an update downloads and what it unpacks, beside
// the margin. A shortage names everything missing at once, before anything is
// downloaded or installed.
func TestTheDiskHasToHoldTheDownloadAndWhatItUnpacks(t *testing.T) {
	const unpacked, archive = int64(12800 * 1024), int64(45_000_000)
	for _, tc := range []struct {
		name, request, plan string
		packages            string // as apt is told them
		phase               Phase
		need                int64
	}{
		{"a download", RequestDownload, networkPackage, " a-nas=2", PhaseAvailable, archive + unpacked},
		{"an install from a push", RequestInstall, "", " --reinstall a-nas=2", PhaseReady, unpacked},
		{"an install whose archive apt no longer has", RequestInstall, networkPackage, " --reinstall a-nas=2",
			PhaseReady, archive + unpacked},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.answers = map[string]answer{
				aptPlan + tc.packages:     {output: tc.plan},
				aptSimulate + tc.packages: {output: "Inst a-nas-model-v2 (1 test [all])\nConf a-nas-model-v2 (1 test [all])\n"},
				sizeQuery + "a-nas-model-v2:all=1": {output: "Package: a-nas-model-v2\nVersion: 1\nArchitecture: all\n" +
					"Installed-Size: 12800\n"},
			}
			service, _ := newService(t, host)
			var free int64
			service.FreeBytes = func(path string) (int64, error) {
				if path != "/" {
					return 0, fmt.Errorf("asked for the space on %s", path)
				}
				return free, nil
			}
			if err := service.Store.Save(State{Phase: tc.phase, Candidate: "2", Current: "1"}); err != nil {
				t.Fatal(err)
			}
			held := func(missing int64) {
				t.Helper()
				state := run(t, service, tc.request)
				expect(t, state, outcome{phase: tc.phase, current: "1", candidate: "2", problem: ProblemDiskSpace})
				if state.Problem.Detail != strconv.FormatInt(missing, 10) || host.ran(aptDownload) || host.ran(installs("")) {
					t.Fatalf("problem = %+v, calls = %v; want apt held for %d bytes", state.Problem, host.calls, missing)
				}
			}
			free = 1 << 30
			held(spaceMargin + tc.need - free)
			free = spaceMargin + tc.need - 1
			held(1)
			// apt may fail to plan on a full disk; the shortage is the reason.
			host.answers[aptPlan+tc.packages] = answer{"E: Write error\n", exitStatus(100)}
			free = spaceMargin - 1
			held(1)

			host.answers[aptPlan+tc.packages] = answer{output: tc.plan}
			free = spaceMargin + tc.need
			if state := run(t, service, tc.request); state.Problem != nil ||
				host.ran(aptDownload) != (tc.request == RequestDownload) || host.ran(installs("2")) != (tc.request == RequestInstall) {
				t.Fatalf("with room: state = %+v, calls = %v; want the %s", state, host.calls, tc.request)
			}
		})
	}
}

// An older package does not say its installed size. That only warns; the
// sizes that are known still count.
func TestAPackageWithoutAnInstalledSizeWarnsAndDoesNotBlock(t *testing.T) {
	host := newFakeHost()
	host.answers = map[string]answer{
		aptPlan:     {output: networkPackage},
		aptSimulate: {output: "Inst legacy (1 test [all])\nInst model [0] (1 test [all])\n"},
		sizeQuery + "legacy:all=1 model:all=1": {output: "Package: legacy\nVersion: 1\nArchitecture: all\n\n" +
			"Package: model\nVersion: 1\nArchitecture: all\nInstalled-Size: 1024\n"},
	}
	service, _ := newService(t, host)
	free := spaceMargin + 45_000_000
	service.FreeBytes = func(string) (int64, error) { return free, nil }
	want := outcome{phase: PhaseAvailable, current: "1", candidate: "2"}
	step := func(kind string, incomplete bool, details ...string) {
		t.Helper()
		state := run(t, service, kind)
		expect(t, state, want, details...)
		if state.SpaceEstimateIncomplete != incomplete {
			t.Fatalf("%s: estimate incomplete = %t, want %t", kind, state.SpaceEstimateIncomplete, incomplete)
		}
	}
	step(RequestCheck, true)
	want.problem = ProblemDiskSpace
	step(RequestDownload, true, strconv.Itoa(1024*1024))
	free = 1 << 40
	want = outcome{phase: PhaseReady, current: "1", candidate: "2", records: "downloaded 2 by automatic"}
	step(RequestDownload, true)
	want = outcome{phase: PhaseUpToDate, current: "2", previous: "1",
		records: "updated 2 from 1 by owner, downloaded 2 by automatic"}
	step(RequestInstall, false)
}

// When apt cannot read the packages together, each is read alone: a shortage
// that is known is the reason shown, and without one the package that cannot
// be read stops the install.
func TestAPackageAptCannotReadStopsTheInstall(t *testing.T) {
	const native, foreign = "model:amd64=1", "model:i386=1"
	noPackage := answer{"E: No packages found\n", exitStatus(100)}
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	host.answers = map[string]answer{
		aptSimulate:                        {output: "Inst model (1 test [amd64])\nInst model:i386 (1 test [i386])\n"},
		sizeQuery + native + " " + foreign: noPackage,
		sizeQuery + native:                 {output: "Package: model\nVersion: 1\nArchitecture: amd64\nInstalled-Size: 8192\n"},
		sizeQuery + foreign:                noPackage,
	}
	service.FreeBytes = tooFull
	want := outcome{phase: PhaseReady, current: "1", candidate: "2", problem: ProblemDiskSpace}
	expect(t, run(t, service, RequestInstall), want, strconv.Itoa(8192*1024+1))
	service.FreeBytes = func(string) (int64, error) { return 1 << 40, nil }
	want.problem = ProblemInstall
	expect(t, run(t, service, RequestInstall), want, "cannot read apt metadata for "+foreign)
}

func TestOnlyAnOmittedInstalledSizeIsUnknown(t *testing.T) {
	const key, identity = "candidate:all=1", "Package: candidate\nVersion: 1\nArchitecture: all\n"
	for _, tc := range []struct {
		name, output string
		want         installedSize
		refused      bool
	}{
		{"omitted", identity + "Description: a model\n Installed-Size: in a folded line\n", installedSize{}, false},
		{"given", identity + "installed-size:\t3145728 \n", installedSize{kib: 3145728, known: true}, false},
		{"not a size", identity + "Installed-Size: -1\n", installedSize{}, true},
		{"two sizes", identity + "Installed-Size: 1\ninstalled-size: 2\n", installedSize{}, true},
		{"no answer", "", installedSize{}, true},
		{"another architecture", "Package: candidate\nVersion: 1\nArchitecture: i386\n", installedSize{}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.answers = map[string]answer{sizeQuery + key: {output: tc.output}}
			sizes, err := (&Service{Commands: host}).aptInstalledSizes(t.Context(), []string{key})
			if sizes[key] != tc.want || (err != nil) != tc.refused {
				t.Fatalf("size = %+v, %v; want %+v, refused %t", sizes[key], err, tc.want, tc.refused)
			}
		})
	}
}

// A warning on standard error is not part of what a command that succeeded
// says; of one that failed it is the reason.
func TestCommandOutputSeparatesWarnings(t *testing.T) {
	const script = `printf 'Package: fixture'; printf 'W: diagnostic' >&2; exit "$1"`
	for status, want := range map[string]string{"0": "Package: fixture", "1": "Package: fixture\nW: diagnostic"} {
		got, err := execCommands{}.Output(t.Context(), "sh", "-c", script, "apt-fixture", status)
		if string(got) != want || (err != nil) != (status != "0") {
			t.Errorf("exit %s: output = %q, %v; want %q", status, got, err, want)
		}
	}
}
