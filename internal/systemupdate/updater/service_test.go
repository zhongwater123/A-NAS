package updater

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// answer is what a host command says and how it ends.
type answer struct {
	output string
	err    error
}

// exitStatus fails as a command that exited with that status does.
type exitStatus int

func (e exitStatus) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e exitStatus) ExitCode() int { return int(e) }

// scripted is what the two fake hosts share. A command line is the command's
// base name and its arguments.
type scripted struct {
	calls []string
	// answers stand in for the fake's own answer to the command lines that
	// start with a key, the longest key first. A command answered here
	// changes nothing on the fake host.
	answers map[string]answer
	heard   func(line string)
}

func (h *scripted) answer(name string, args []string) (answer, bool) {
	line := strings.Join(append([]string{filepath.Base(name)}, args...), " ")
	h.calls = append(h.calls, line)
	if h.heard != nil {
		h.heard(line)
	}
	longest, answered := "", false
	for prefix := range h.answers {
		if strings.HasPrefix(line, prefix) && len(prefix) >= len(longest) {
			longest, answered = prefix, true
		}
	}
	return h.answers[longest], answered
}

func (h *scripted) ran(prefix string) bool {
	return slices.ContainsFunc(h.calls, func(call string) bool { return strings.HasPrefix(call, prefix) })
}

// when does something as the host is asked to run a command.
func (h *scripted) when(command string, do func()) {
	h.heard = func(line string) {
		if strings.HasPrefix(line, command) {
			do()
		}
	}
}

// restored is the copy of the databases the service put back, if it did.
func (h *scripted) restored() string {
	for _, call := range h.calls {
		if strings.HasPrefix(call, "sh -c ") {
			return call[strings.LastIndex(call, " ")+1:]
		}
	}
	return ""
}

// cut stops a request as a power cut does, when the host is asked to run a
// command: the state is what the service had saved by then.
func cut(t *testing.T, host *scripted, command string, request func()) {
	t.Helper()
	const powerCut = "power cut"
	host.when(command, func() { panic(powerCut) })
	defer func() {
		host.heard = nil
		if got := recover(); got != powerCut {
			t.Fatalf("the request was not cut at %q: %v", command, got)
		}
	}()
	request()
}

// fakeHost plays apt, dpkg and a-nas-check for the service.
type fakeHost struct {
	scripted
	installed  map[string]string
	versions   []string        // the versions of a-nas the source has, oldest first
	checkFails map[string]bool // a-nas versions whose a-nas-check fails
	// broken are versions whose install fails while dpkg unpacks a-nas,
	// which it leaves half installed at the version before.
	broken map[string]bool
	// halfInstalled are packages left half installed, at the version in
	// installed; apt rewrites one only when told --reinstall.
	halfInstalled map[string]bool
}

func newFakeHost() *fakeHost {
	return &fakeHost{installed: map[string]string{"a-nas": "1", "a-nas-host": "1"}, versions: []string{"1", "2"},
		checkFails: map[string]bool{}, broken: map[string]bool{}, halfInstalled: map[string]bool{}}
}

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	if reply, ok := h.answer(name, args); ok {
		return []byte(reply.output), reply.err
	}
	switch name {
	case "dpkg-query":
		return h.query(args)
	case "dpkg":
		if args[0] == "--compare-versions" && args[1] <= args[3] {
			return nil, exitStatus(1)
		}
	case "apt-get":
		return h.apt(args)
	case "apt-cache":
		switch args[0] {
		case "policy":
			return []byte("a-nas:\n  Candidate: " + h.versions[len(h.versions)-1] + "\n"), nil
		case "madison":
			var lines strings.Builder
			for _, version := range h.versions {
				lines.WriteString(" " + args[1] + " | " + version + " | file:/var/local/a-nas-repository dev/main amd64 Packages\n")
			}
			return []byte(lines.String()), nil
		case "depends":
			_, version, _ := strings.Cut(args[len(args)-1], "=")
			return []byte("a-nas\n  Depends: a-nas-host\n  Depends: a-nas-model-v" + version + "\n"), nil
		}
	case "a-nas-check":
		if h.checkFails[h.installed["a-nas"]] {
			return []byte("PASS a\nFAIL anas-api.service is failed; see journalctl -u anas-api.service\n"), exitStatus(1)
		}
	case "systemctl", "sh":
	default:
		return nil, fmt.Errorf("unexpected command %s", name)
	}
	return nil, nil
}

// Output answers as Run: the fake writes no warnings.
func (h *fakeHost) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	return h.Run(ctx, name, args...)
}

// query answers dpkg-query for one package, or lists the packages: every one
// dpkg knows, or the content packages.
func (h *fakeHost) query(args []string) ([]byte, error) {
	status := func(name string) string {
		if h.halfInstalled[name] {
			return "half-installed "
		}
		return "installed "
	}
	if !strings.HasSuffix(args[1], "\n") {
		version, ok := h.installed[args[2]]
		if !ok {
			return []byte("dpkg-query: no packages found matching " + args[2]), exitStatus(1)
		}
		return []byte(status(args[2]) + version), nil
	}
	var lines strings.Builder
	for _, name := range slices.Sorted(maps.Keys(h.installed)) {
		if strings.Contains(args[1], "Version") {
			lines.WriteString(status(name) + name + ":amd64 " + h.installed[name] + "\n")
		} else if strings.HasPrefix(name, "a-nas-model-") {
			lines.WriteString(status(name) + name + "\n")
		}
	}
	return []byte(lines.String()), nil
}

// apt installs and removes; an update, a plan, a simulation and a download
// find nothing to say.
func (h *fakeHost) apt(args []string) ([]byte, error) {
	if args[0] == "remove" {
		if args[1] == "-s" {
			return []byte("Remv " + strings.Join(args[2:], " [1]\nRemv ") + " [1]\n"), nil
		}
		for _, name := range args[2:] {
			delete(h.installed, name)
		}
	}
	if args[0] != "install" || slices.Contains(args, "--simulate") || slices.Contains(args, "--print-uris") ||
		slices.Contains(args, "--download-only") {
		return nil, nil
	}
	for _, argument := range args {
		name, version, ok := strings.Cut(argument, "=")
		if !ok || strings.Contains(argument, "::") {
			continue
		}
		if name == "a-nas" && h.broken[version] {
			h.halfInstalled[name] = true
			return []byte("E: Sub-process /usr/bin/dpkg returned an error code (1)"), exitStatus(100)
		}
		if h.installed[name] == version && !slices.Contains(args, "--reinstall") {
			continue // apt: already the newest version
		}
		h.installed[name] = version
		delete(h.halfInstalled, name)
	}
	return nil, nil
}

// release is the version the release's packages have, or "mixed" when they
// are not all whole at one.
func (h *fakeHost) release() string {
	version := h.installed["a-nas"]
	for _, name := range append([]string{hotspotRadio}, releasePackages...) {
		if got, ok := h.installed[name]; ok && got != version || h.halfInstalled[name] {
			return "mixed"
		}
	}
	return version
}

// The command lines of apt's download, its plan and its simulation, up to the
// packages.
var (
	aptDownload = "apt-get " + strings.Join(aptInstall(nil, "--download-only"), " ")
	aptPlan     = "apt-get " + strings.Join(aptInstall(nil, "--print-uris", "-qq"), " ")
	aptSimulate = "apt-get " + strings.Join(aptInstall(nil, "--simulate"), " ")
)

// installs is the command line that installs a version of a-nas; without
// one, any version.
func installs(version string) string {
	return "apt-get " + strings.Join(aptInstall([]string{"a-nas=" + version}, "--reinstall"), " ")
}

// aptLocked is apt that waited for its lock in vain, and changed nothing.
var aptLocked = answer{"E: Could not get lock /var/lib/dpkg/lock-frontend", exitStatus(100)}

// networkPackage is what apt's plan lists for a version it has to download.
const networkPackage = "'https://example.invalid/a-nas_2_amd64.deb' a-nas_2_amd64.deb 45000000 SHA256:00\n"

func newService(t *testing.T, host *fakeHost) (*Service, *time.Time) {
	t.Helper()
	directory := t.TempDir()
	sources := filepath.Join(directory, "a-nas.sources")
	writeFile(t, sources, "Types: deb\nURIs: file:/var/local/a-nas-repository\nSuites: release dev\nComponents: main\n")
	now := time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	return &Service{
		Store:    Store{Dir: filepath.Join(directory, "state")},
		Commands: host,
		Local:    filepath.Join(directory, "local"),
		Sources:  sources,
		Backups:  filepath.Join(directory, "backups"),
		Now:      func() time.Time { return now },
		// Room for everything; a test of the space checks sets its own.
		FreeBytes: func(string) (int64, error) { return 1 << 40, nil },
	}, &now
}

func load(t *testing.T, store Store) State {
	t.Helper()
	state, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	return state
}

type runner interface {
	Run(ctx context.Context, request Request) error
}

func runAs(t *testing.T, service runner, store Store, kind, by string) State {
	t.Helper()
	if err := service.Run(t.Context(), Request{Kind: kind, By: by}); err != nil {
		t.Fatalf("%s: %v", kind, err)
	}
	return load(t, store)
}

// asker is who asks for a request: the timer and the boot name nobody.
func asker(kind string) string {
	if kind == RequestTick || kind == RequestBoot {
		return ""
	}
	return "owner"
}

func run(t *testing.T, service *Service, kind string) State {
	t.Helper()
	return runAs(t, service, service.Store, kind, asker(kind))
}

// outcome is what the page shows of a state: where the update stands, the
// versions, the code of the problem, and the history, newest first, each
// record as "kind version from version by whom: problem".
type outcome struct {
	phase                        Phase
	current, previous, candidate string
	rejected, problem, records   string
}

// expect compares a state with what the page is to show, and looks for
// details in the problem on the page or, without one, in the newest record.
func expect(t *testing.T, state State, want outcome, details ...string) {
	t.Helper()
	got := outcome{phase: state.Phase, current: state.Current, previous: state.Previous, candidate: state.Candidate,
		rejected: strings.Join(state.Rejected, " ")}
	problem := state.Problem
	if problem != nil {
		got.problem = problem.Code
	}
	var records []string
	for _, record := range state.Records {
		line := strings.TrimSpace(record.Kind + " " + record.Version)
		if record.From != "" {
			line += " from " + record.From
		}
		line += " by " + record.By
		if record.Problem != nil {
			line += ": " + record.Problem.Code
		}
		records = append(records, line)
	}
	got.records = strings.Join(records, ", ")
	if got != want {
		t.Fatalf("got  %+v\nwant %+v\nproblem %+v", got, want, problem)
	}
	if !state.Phase.Busy() && state.Phase != PhaseRestartPending && (state.Target != "" || state.From != "" || state.Reverting) {
		t.Fatalf("the state still names an operation: %+v", state)
	}
	if problem == nil && len(state.Records) > 0 {
		problem = state.Records[0].Problem
	}
	for _, detail := range details {
		if detail != "" && (problem == nil || !strings.Contains(problem.Detail, detail)) {
			t.Fatalf("problem = %+v, want it to say %q", problem, detail)
		}
	}
}

// updated is a device that updated from 1 to 2.
func updated(t *testing.T) (*Service, *fakeHost, *time.Time) {
	t.Helper()
	host := newFakeHost()
	service, now := newService(t, host)
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	expect(t, state, outcome{phase: PhaseUpToDate, current: "2", previous: "1", records: "updated 2 from 1 by owner"})
	if host.release() != "2" {
		t.Fatalf("installed: %v, want the whole release at 2", host.installed)
	}
	host.calls = nil
	return service, host, now
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func remove(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}

func gone(t *testing.T, name string) {
	t.Helper()
	if _, err := os.Lstat(name); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s is there: %v", name, err)
	}
}

func TestATickTakesAPushAndChecksOnceADay(t *testing.T) {
	host := newFakeHost()
	host.versions = []string{"1"}
	service, now := newService(t, host)
	service.Staging = t.TempDir() // nothing pushed yet
	checked := *now
	expect(t, run(t, service, RequestTick), outcome{phase: PhaseUpToDate, current: "1"})
	host.versions = []string{"1", "2"}
	*now = checked.Add(23 * time.Hour)
	expect(t, run(t, service, RequestTick), outcome{phase: PhaseUpToDate, current: "1"})
	*now = checked.Add(24 * time.Hour)
	expect(t, run(t, service, RequestTick), outcome{phase: PhaseReady, current: "1", candidate: "2"})

	// A push is checked at the next tick, and at once when asked to.
	pushed := map[string]string{"dists/dev/InRelease": "signed", "pool/main/a/a-nas/a-nas_3_amd64.deb": "package"}
	for name, content := range pushed {
		writeFile(t, filepath.Join(service.Staging, name), content)
	}
	host.versions = []string{"1", "2", "3"}
	state := run(t, service, RequestTick)
	expect(t, state, outcome{phase: PhaseReady, current: "1", candidate: "3"})
	if state.DownloadBytes != 0 || !slices.Equal(state.Suites, []string{"release", "dev"}) {
		t.Fatalf("state = %+v, want nothing to download from release and dev", state)
	}
	writeFile(t, filepath.Join(service.Staging, "pool/later.deb"), "later")
	pushed["pool/later.deb"] = "later"
	run(t, service, RequestCheck)
	if got := filesBelow(t, service.Local); !maps.Equal(got, pushed) {
		t.Fatalf("the local source holds %v, want the push", got)
	}
	if !host.ran("apt-get update -o Dir::Etc::sourcelist=" + service.Sources) {
		t.Fatalf("apt-get update did not read the A-NAS source alone: %v", host.calls)
	}
}

// What an install that goes wrong leaves: the version before again, or, when
// nothing changed, the new version still on offer.
func TestAnInstallThatGoesWrong(t *testing.T) {
	const failed = "FAIL anas-api.service"
	back := func(problem, record string) outcome {
		return outcome{phase: PhaseRolledBack, current: "1", rejected: "2", problem: problem,
			records: record + " 2 from 1 by owner: " + problem}
	}
	for _, tc := range []struct {
		name      string
		arrange   func(host *fakeHost)
		want      outcome
		installed string
		details   []string
	}{
		{"its check fails", func(host *fakeHost) { host.checkFails["2"] = true },
			back(ProblemCheck, RecordRolledBack), "1", []string{failed}},
		{"apt fails halfway", func(host *fakeHost) { host.broken["2"] = true },
			back(ProblemInstall, RecordRolledBack), "1", []string{"dpkg returned an error code"}},
		{"apt changed only a dependency", func(host *fakeHost) {
			host.answers = map[string]answer{installs("2"): aptLocked}
			host.when(installs("2"), func() { host.installed["a-nas-docker-policy"] = "2" })
		}, back(ProblemInstall, RecordRolledBack), "1", []string{"Could not get lock"}},
		{"apt changed nothing", func(host *fakeHost) { host.answers = map[string]answer{installs("2"): aptLocked} },
			outcome{phase: PhaseReady, current: "1", candidate: "2", problem: ProblemInstall,
				records: "failed 2 from 1 by owner: install"},
			"1", []string{"Could not get lock"}},
		{"the version before fails its check too", func(host *fakeHost) { host.checkFails["1"], host.checkFails["2"] = true, true },
			back(ProblemRollback, RecordFailed), "1", []string{failed}},
		{"the version before cannot be installed again", func(host *fakeHost) { host.checkFails["2"], host.broken["1"] = true, true },
			back(ProblemRollback, RecordFailed), "mixed", []string{failed, "dpkg returned an error code"}},
		{"dpkg is left with a package half done", func(host *fakeHost) {
			host.checkFails["2"] = true
			host.answers = map[string]answer{"dpkg --audit": {output: "The following packages are only half configured:\n a-nas-model-v2\n"}}
		}, back(ProblemRollback, RecordFailed), "1", []string{failed, "dpkg --audit: The following packages are only half configured"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			tc.arrange(host)
			expect(t, run(t, service, RequestInstall), tc.want, tc.details...)
			if host.release() != tc.installed {
				t.Fatalf("installed: %v, half installed: %v; want %s", host.installed, host.halfInstalled, tc.installed)
			}
			// A package left half done must not stop the next apt command.
			if tc.want.problem == ProblemInstall && !host.ran("dpkg --configure -a") {
				t.Fatal("dpkg was not told to finish what it had unpacked")
			}
			// There is no copy of the databases to put back: the services
			// keep running and the journals stay.
			if host.ran("systemctl stop") || host.restored() != "" {
				t.Fatalf("stopped the services without a copy to put back: %v", host.calls)
			}
		})
	}
}

// A rollback stays on the page until a newer version is found, and one that
// went wrong until the device passes its check and dpkg's audit again.
func TestARollbackStaysOnThePage(t *testing.T) {
	host := newFakeHost()
	host.checkFails["2"] = true
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	want := outcome{phase: PhaseRolledBack, current: "1", rejected: "2", problem: ProblemCheck,
		records: "rolled-back 2 from 1 by owner: check"}
	expect(t, run(t, service, RequestInstall), want)
	expect(t, run(t, service, RequestCheck), want)
	// A check that fails is only in the history.
	host.answers = map[string]answer{"apt-get update": {"E: Failed to fetch\n", exitStatus(100)}}
	want.records = "check-failed by owner: unreachable, " + want.records
	expect(t, run(t, service, RequestCheck), want)

	host.answers, host.versions = nil, append(host.versions, "3")
	expect(t, run(t, service, RequestCheck),
		outcome{phase: PhaseReady, current: "1", candidate: "3", rejected: "2", records: want.records})
	host.checkFails["1"], host.checkFails["3"] = true, true
	want.rejected, want.problem, want.records = "2 3", ProblemRollback, "failed 3 from 1 by owner: rollback, "+want.records
	expect(t, run(t, service, RequestInstall), want)
	host.versions = append(host.versions, "4")
	expect(t, run(t, service, RequestCheck), want)
	host.checkFails["1"], host.answers = false, map[string]answer{"dpkg --audit": {output: "a package is half installed"}}
	expect(t, run(t, service, RequestCheck), want)
	host.answers = nil
	expect(t, run(t, service, RequestCheck),
		outcome{phase: PhaseReady, current: "1", candidate: "4", rejected: "2 3", records: want.records})
}

// An install a power cut stopped is judged at the next boot by what dpkg
// records of every package of the release. Version 1 passes its check in every
// case: the copy of the databases made for the install is not put back over
// what members wrote since.
func TestBootSettlesAnInstallAPowerCutStopped(t *testing.T) {
	all := []string{"a-nas", "a-nas-host", "a-nas-console", hotspotRadio}
	back := outcome{phase: PhaseRolledBack, current: "1", rejected: "2", problem: ProblemInstall,
		records: "rolled-back 2 from 1 by owner: install"}
	for _, tc := range []struct {
		name    string
		landed  []string // the packages dpkg has at 2 by the cut
		half    string   // the one it was unpacking
		answers map[string]answer
		want    outcome
	}{
		{"everything landed", all, "", nil, outcome{phase: PhaseUpToDate, current: "2", previous: "1",
			records: "updated 2 from 1 by owner"}},
		{"nothing changed", nil, "", nil,
			outcome{phase: PhaseReady, current: "1", candidate: "2", problem: ProblemInstall,
				records: "failed 2 from 1 by owner: install"}},
		{"a dependency alone landed", []string{"a-nas-model-v2"}, "", nil, back},
		{"a-nas is still at 1", all[1:], "", nil, back},
		{"the console was being unpacked", []string{"a-nas", "a-nas-host", hotspotRadio}, "a-nas-console", nil, back},
		{"the radio package is still at 1", all[:3], "", nil, back},
		{"dpkg cannot finish", all, "", map[string]answer{"dpkg --configure": {"", exitStatus(1)}}, back},
		{"dpkg reports a package half done", all, "", map[string]answer{"dpkg --audit": {output: "only half installed"}},
			outcome{phase: PhaseRolledBack, current: "1", rejected: "2", problem: ProblemRollback,
				records: "failed 2 from 1 by owner: rollback"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.installed["a-nas-console"], host.installed[hotspotRadio] = "1", "1"
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			cut(t, &host.scripted, installs("2"), func() { run(t, service, RequestInstall) })
			copyOf(t, service.Backups, "20261113T120000Z-1", service.now())
			for _, name := range tc.landed {
				host.installed[name] = "2"
			}
			if tc.half != "" {
				host.halfInstalled[tc.half] = true
			}
			host.answers, host.calls = tc.answers, nil
			expect(t, run(t, service, RequestBoot), tc.want)
			if host.release() != tc.want.current || !host.ran("dpkg --configure -a") {
				t.Fatalf("installed: %v, half installed: %v; calls = %v", host.installed, host.halfInstalled, host.calls)
			}
			if got := host.restored(); got != "" {
				t.Fatalf("put back the databases of %s", got)
			}
		})
	}
}

// dpkg-query exits 1 for a package it does not know and 2 when it cannot
// read its database. The second says nothing of what is installed: the
// install is neither undone nor rejected for it, and the next run looks again.
func TestAnUnreadableDpkgDecidesNothing(t *testing.T) {
	for _, tc := range []struct {
		name, query string
		landed      string
		want        outcome
	}{
		{"one package", "dpkg-query --show --showformat=${db:Status-Status} ${Version}", "2",
			outcome{phase: PhaseUpToDate, current: "2", previous: "1", records: "updated 2 from 1 by owner"}},
		{"the list of all packages", "dpkg-query --show --showformat=${db:Status-Status} ${binary:Package}", "1",
			outcome{phase: PhaseReady, current: "1", candidate: "2", problem: ProblemInstall,
				records: "failed 2 from 1 by owner: install"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			cut(t, &host.scripted, installs("2"), func() { run(t, service, RequestInstall) })
			host.installed["a-nas"], host.installed["a-nas-host"] = tc.landed, tc.landed
			host.answers = map[string]answer{tc.query: {"dpkg-query: error: failed to open package info file", exitStatus(2)}}
			host.calls = nil
			if err := service.Run(t.Context(), Request{Kind: RequestBoot}); err == nil {
				t.Fatal("the run says nothing of the failed query")
			}
			expect(t, load(t, service.Store), outcome{phase: PhaseInstalling, current: "1", candidate: "2"})
			if host.ran("apt-get") {
				t.Fatalf("apt ran: %v", host.calls)
			}
			host.answers = nil
			expect(t, run(t, service, RequestTick), tc.want)
		})
	}
}

// Going back is finished in the direction and with the reason it was saved
// with, by the next run of any kind.
func TestTheNextRunFinishesGoingBackAfterAPowerCut(t *testing.T) {
	for _, tc := range []struct {
		name, request string
		arrange       func(host *fakeHost)
		// at is the command the cut comes at, never one the next run must
		// not run.
		at, never string
		want      outcome
	}{
		{"a rollback", RequestInstall, func(host *fakeHost) { host.checkFails["3"] = true }, installs("2"), "",
			outcome{phase: PhaseRolledBack, current: "2", previous: "1", rejected: "3", problem: ProblemCheck,
				records: "rolled-back 3 from 2 by owner: check, updated 2 from 1 by owner"}},
		{"a revert", RequestRevert, func(*fakeHost) {}, installs("1"), "",
			outcome{phase: PhaseReady, current: "1", candidate: "3", rejected: "2",
				records: "reverted 1 from 2 by owner, updated 2 from 1 by owner"}},
		{"putting 2 back after 1 failed", RequestRevert, func(host *fakeHost) { host.broken["1"] = true }, installs("2"), installs("1"),
			outcome{phase: PhaseUpToDate, current: "2", previous: "1", candidate: "3", problem: ProblemInstall,
				records: "failed 1 from 2 by owner: install, updated 2 from 1 by owner"}},
		{"planning 3 after a revert", RequestRevert, func(*fakeHost) {}, aptPlan, installs(""),
			outcome{phase: PhaseReady, current: "1", candidate: "3", rejected: "2",
				records: "reverted 1 from 2 by owner, updated 2 from 1 by owner"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			service, host, _ := updated(t)
			host.versions = append(host.versions, "3")
			run(t, service, RequestCheck)
			tc.arrange(host)
			cut(t, &host.scripted, tc.at, func() { run(t, service, tc.request) })
			host.calls = nil
			expect(t, run(t, service, RequestTick), tc.want)
			if host.release() != tc.want.current || tc.never != "" && host.ran(tc.never) {
				t.Fatalf("installed: %v, half installed: %v; calls = %v", host.installed, host.halfInstalled, host.calls)
			}
		})
	}
}

// "Back to the version before", with 3 on offer, and what is left when it
// goes wrong.
func TestARevert(t *testing.T) {
	failed := func(phase Phase, problem string) outcome {
		return outcome{phase: phase, current: "2", previous: "1", candidate: "3", problem: problem,
			records: "failed 1 from 2 by owner: " + problem + ", updated 2 from 1 by owner"}
	}
	const reverted = "reverted 1 from 2 by owner, updated 2 from 1 by owner"
	for _, tc := range []struct {
		name      string
		arrange   func(host *fakeHost)
		want      outcome
		installed string
	}{
		{"3 stays on offer", func(*fakeHost) {},
			outcome{phase: PhaseReady, current: "1", candidate: "3", rejected: "2", records: reverted}, "1"},
		{"3 is planned again from version 1", func(host *fakeHost) {
			host.when(installs("1"), func() { host.answers = map[string]answer{aptPlan: {output: networkPackage}} })
		}, outcome{phase: PhaseAvailable, current: "1", candidate: "3", rejected: "2", records: reverted}, "1"},
		{"3 cannot be planned from version 1", func(host *fakeHost) {
			host.when(installs("1"), func() { host.answers = map[string]answer{aptPlan: {"E: broken packages", exitStatus(100)}} })
		}, outcome{phase: PhaseCheckFailed, current: "1", rejected: "2", problem: ProblemInstall,
			records: "check-failed by automatic: install, " + reverted}, "1"},
		{"1 fails its check", func(host *fakeHost) { host.checkFails["1"] = true }, failed(PhaseUpToDate, ProblemCheck), "2"},
		{"1 fails and 2 no longer passes", func(host *fakeHost) { host.broken["1"], host.checkFails["2"] = true, true },
			failed(PhaseRolledBack, ProblemRollback), "2"},
		{"1 fails and 2 cannot be installed again", func(host *fakeHost) { host.broken["1"], host.broken["2"] = true, true },
			failed(PhaseRolledBack, ProblemRollback), "mixed"},
		// The page shows again what it showed; the failure is in the history.
		{"apt changed nothing", func(host *fakeHost) { host.answers = map[string]answer{installs("1"): aptLocked} },
			outcome{phase: PhaseReady, current: "2", previous: "1", candidate: "3",
				records: "failed 1 from 2 by owner: install, updated 2 from 1 by owner"}, "2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			service, host, _ := updated(t)
			host.versions = append(host.versions, "3")
			run(t, service, RequestCheck)
			tc.arrange(host)
			expect(t, run(t, service, RequestRevert), tc.want)
			if host.release() != tc.installed {
				t.Fatalf("installed: %v, half installed: %v; want %s", host.installed, host.halfInstalled, tc.installed)
			}
		})
	}
}

// A rollback that failed is still what the page shows after a revert that
// changed nothing, also when a power cut stops that revert.
func TestARevertThatChangesNothingKeepsTheRollbackWarning(t *testing.T) {
	service, host, _ := updated(t)
	host.versions = append(host.versions, "3")
	host.checkFails["2"], host.checkFails["3"] = true, true
	run(t, service, RequestCheck)
	want := outcome{phase: PhaseRolledBack, current: "2", previous: "1", rejected: "3", problem: ProblemRollback,
		records: "failed 3 from 2 by owner: rollback, updated 2 from 1 by owner"}
	expect(t, run(t, service, RequestInstall), want)
	host.answers = map[string]answer{installs("1"): aptLocked}
	cut(t, &host.scripted, installs("1"), func() { run(t, service, RequestRevert) })
	want.records = "failed 1 from 2 by owner: install, " + want.records
	expect(t, run(t, service, RequestTick), want)
}

// The release's own packages follow it; an optional one only when it is
// installed, and the radio only to releases that have it. Not being able to
// tell must not leave an installed package behind.
func TestThePackagesOfARelease(t *testing.T) {
	plain, suggests := answer{output: "Package: a-nas\n"}, answer{output: "Package: a-nas\nSuggests: a-nas-hotspot-radio (= 2)\n"}
	listed := answer{output: "a-nas-hotspot-radio | 2 | file:/fixture dev/main amd64 Packages\n"}
	unreadable := answer{"E: The package lists could not be read.\n", exitStatus(100)}
	for _, tc := range []struct {
		name, installed string
		show, madison   answer
		want            string
	}{
		{"neither optional package installed", "", suggests, listed, ""},
		{"the console", "a-nas-console", plain, answer{}, " a-nas-console=2"},
		{"the radio the release suggests", hotspotRadio, suggests, answer{}, " a-nas-hotspot-radio=2"},
		{"the radio the source has", hotspotRadio, plain, listed, " a-nas-hotspot-radio=2"},
		{"the radio when the release cannot be read", hotspotRadio, unreadable, answer{}, " a-nas-hotspot-radio=2"},
		{"the radio when the source cannot be searched", hotspotRadio, plain, unreadable, " a-nas-hotspot-radio=2"},
		{"a release without the radio", hotspotRadio, plain, answer{}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			if tc.installed != "" {
				host.installed[tc.installed] = "1"
			}
			host.answers = map[string]answer{"apt-cache show a-nas=2": tc.show, "apt-cache madison " + hotspotRadio: tc.madison}
			packages, err := (&Service{Commands: host}).releaseArguments(t.Context(), "2")
			if got, want := strings.Join(packages, " "), "a-nas=2 a-nas-host=2"+tc.want; err != nil || got != want {
				t.Fatalf("packages = %q, %v; want %q", got, err, want)
			}
		})
	}
}

func TestADownloadShowsHowFarItHasCome(t *testing.T) {
	host := newFakeHost()
	host.answers = map[string]answer{aptPlan: {output: "'https://example.invalid/a.deb' a-nas_2_amd64.deb 100 SHA256:00\n" +
		"'https://example.invalid/b.deb' a-nas-host_2_amd64.deb 50 SHA256:00\n'file:/x/c.deb' c.deb 7 SHA256:00\n"}}
	service, _ := newService(t, host)
	service.Archives = filepath.Join(t.TempDir(), "archives")
	service.ProgressEvery = 5 * time.Millisecond
	settings := DefaultSettings()
	settings.AutoDownload = false
	if err := service.Store.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}
	// Until it is downloaded there is nothing to install.
	available := outcome{phase: PhaseAvailable, current: "1", candidate: "2"}
	expect(t, run(t, service, RequestTick), available)
	expect(t, run(t, service, RequestInstall), available)

	seen := int64(-1)
	host.when(aptDownload, func() {
		// apt finished one file and has 40 bytes of the other.
		writeFile(t, filepath.Join(service.Archives, "a-nas-host_2_amd64.deb"), strings.Repeat("h", 50))
		writeFile(t, filepath.Join(service.Archives, "partial", "a-nas_2_amd64.deb"), strings.Repeat("a", 40))
		for deadline := time.Now().Add(5 * time.Second); seen != 90 && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			if state, err := service.Store.Load(); err == nil {
				seen = state.DownloadedBytes
			}
		}
	})
	settings.AutoDownload = true
	if err := service.Store.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}
	state := run(t, service, RequestTick)
	expect(t, state, outcome{phase: PhaseReady, current: "1", candidate: "2", records: "downloaded 2 by automatic"})
	if seen != 90 || state.DownloadedBytes != 150 || state.DownloadBytes != 150 {
		t.Fatalf("the page saw %d bytes during the download, want 90; then %d of %d, want all 150",
			seen, state.DownloadedBytes, state.DownloadBytes)
	}
	if !host.ran("apt-get install -y --no-install-recommends --allow-downgrades -o Dpkg::Options::=--force-confold " +
		"-o DPkg::Lock::Timeout=600 --download-only a-nas=2 a-nas-host=2") {
		t.Fatalf("no download: %v", host.calls)
	}
}

func TestAStaleRequestIsDroppedNotCarriedOut(t *testing.T) {
	store := Store{Dir: t.TempDir()}
	put := func() {
		t.Helper()
		if err := store.PutRequest(Request{Kind: RequestInstall, By: "owner"}); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	put()
	request, ok, err := store.TakeRequest(now.Add(-time.Minute))
	if err != nil || !ok || request.Kind != RequestInstall || request.By != "owner" {
		t.Fatalf("a fresh request = %+v, %v, %v", request, ok, err)
	}
	if _, ok, err := store.TakeRequest(now.Add(-time.Minute)); err != nil || ok {
		t.Fatalf("a request taken twice: %v, %v", ok, err)
	}
	// Left an hour ago for a unit that did not start.
	put()
	left := filepath.Join(store.Dir, "request.json")
	if err := os.Chtimes(left, now.Add(-time.Hour), now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.TakeRequest(now.Add(-10 * time.Minute)); ok || !errors.Is(err, ErrStaleRequest) {
		t.Fatalf("a stale request = %v, %v; want dropped", ok, err)
	}
	gone(t, left)
}

func TestTheInstallWindowRunsPastMidnight(t *testing.T) {
	at := func(hour, minute int) time.Time { return time.Date(2026, 11, 13, hour, minute, 0, 0, time.UTC) }
	night := Settings{WindowStart: "23:00", WindowEnd: "02:00"}
	for _, test := range []struct {
		settings Settings
		at       time.Time
		want     bool
	}{
		{DefaultSettings(), at(3, 0), true},
		{DefaultSettings(), at(4, 59), true},
		{DefaultSettings(), at(5, 0), false},
		{DefaultSettings(), at(2, 59), false},
		{night, at(23, 30), true},
		{night, at(1, 0), true},
		{night, at(2, 0), false},
	} {
		if got := test.settings.InWindow(test.at); got != test.want {
			t.Errorf("%+v at %s: %v, want %v", test.settings, test.at.Format("15:04"), got, test.want)
		}
	}
	// The window that is open opened today, or yesterday past midnight.
	if got := DefaultSettings().WindowOpened(at(4, 30)); !got.Equal(at(3, 0)) {
		t.Errorf("the 03:00 window at 04:30 opened %s", got)
	}
	if got := night.WindowOpened(at(1, 0)); !got.Equal(at(23, 0).AddDate(0, 0, -1)) {
		t.Errorf("the 23:00 window at 01:00 opened %s", got)
	}
	if (Settings{WindowStart: "3:00", WindowEnd: "05:00"}).Validate() == nil {
		t.Fatal("a window time without two digits was accepted")
	}
}

// --- The push.

// repositories are the staging directory and the local source, neither made
// yet, with files in them.
func repositories(t *testing.T, staged, had map[string]string) (staging, local string) {
	t.Helper()
	directory := t.TempDir()
	staging, local = filepath.Join(directory, "staging"), filepath.Join(directory, "local")
	for name, content := range staged {
		writeFile(t, filepath.Join(staging, name), content)
	}
	for name, content := range had {
		writeFile(t, filepath.Join(local, name), content)
	}
	return staging, local
}

func TestSyncTakesOnlyRegularFilesFromInsideTheStagingDirectory(t *testing.T) {
	push := map[string]string{"dists/dev/InRelease": "signed", "pool/main/a/a-nas/a-nas_2_amd64.deb": "package"}
	staging, local := repositories(t, push, nil)
	writeFile(t, filepath.Join(staging, "notes.txt"), "not part of a repository")
	secret := filepath.Join(filepath.Dir(staging), "secret")
	writeFile(t, secret, "root's own")
	if err := errors.Join(
		os.Symlink(secret, filepath.Join(staging, "pool/main/a/a-nas/stolen.deb")),
		os.Symlink(filepath.Dir(staging), filepath.Join(staging, "pool/outside")),
		syscall.Mkfifo(filepath.Join(staging, "dists/dev/Packages"), 0o644),
	); err != nil {
		t.Fatal(err)
	}
	if _, err := Sync(staging, local, nil); err != nil {
		t.Fatal(err)
	}
	if got := filesBelow(t, local); !maps.Equal(got, push) {
		t.Fatalf("the local source holds %v, want the two regular files", got)
	}
}

func TestSyncCopiesWhatChangedAndRemovesWhatThePushNoLongerHas(t *testing.T) {
	const index, kept, changed, dropped = "dists/dev/InRelease", "pool/kept.deb", "pool/changed.deb", "pool/old/dropped.deb"
	staging, local := repositories(t, map[string]string{index: "signed", kept: "kept", changed: "one", dropped: "old"}, nil)
	at := time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	stamp := func(name string, at time.Time) {
		t.Helper()
		if err := os.Chtimes(name, at, at); err != nil {
			t.Fatal(err)
		}
	}
	stamp(filepath.Join(staging, kept), at)
	stamp(filepath.Join(staging, changed), at)
	if result, err := Sync(staging, local, nil); err != nil || result.Files != 4 {
		t.Fatalf("Sync() = %+v, %v; want 4 files copied", result, err)
	}
	// A file of the size and time the push has is not copied again: these
	// other bytes stay.
	writeFile(t, filepath.Join(local, kept), "KEPT")
	stamp(filepath.Join(local, kept), at)
	if result, err := Sync(staging, local, nil); err != nil || result != (SyncResult{}) {
		t.Fatalf("Sync() of the same push = %+v, %v; want nothing done", result, err)
	}
	remove(t, filepath.Join(staging, dropped))
	writeFile(t, filepath.Join(staging, changed), "two") // the same size
	stamp(filepath.Join(staging, changed), at.Add(time.Second))
	if result, err := Sync(staging, local, nil); err != nil || result != (SyncResult{Files: 1, Bytes: 3, Removed: 1}) {
		t.Fatalf("Sync() of the next push = %+v, %v; want one file copied and one removed", result, err)
	}
	if got, want := filesBelow(t, local), map[string]string{index: "signed", kept: "KEPT", changed: "two"}; !maps.Equal(got, want) {
		t.Fatalf("the local source holds %v, want %v", got, want)
	}
	gone(t, filepath.Join(local, "pool/old"))
}

// A push arrives file by file. One whose packages are there before what names
// them is not taken, and removes nothing the local source has.
func TestSyncRefusesAPushWithoutTheDirectoryItCannotLack(t *testing.T) {
	for _, tc := range []struct {
		name, required string
		sync           func(staging, local string, room func(int64) error) (SyncResult, error)
		had            map[string]string
		pushed         string
	}{
		{"packages", "dists", Sync, map[string]string{"dists/dev/InRelease": "signed", "pool/a-nas_1_amd64.deb": "1"},
			"pool/a-nas_2_amd64.deb"},
		{"images", "product", SyncImage, map[string]string{"product/SHA256SUMS": "signed", "os/a-nas_1001.efi": "1"},
			"os/a-nas_1002.efi"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			staging, local := repositories(t, map[string]string{tc.pushed: "2"}, tc.had)
			if _, err := tc.sync(staging, local, nil); err == nil || !strings.Contains(err.Error(), "has no "+tc.required+" directory") {
				t.Fatalf("sync = %v; want the push refused", err)
			}
			if got := filesBelow(t, local); !maps.Equal(got, tc.had) {
				t.Fatalf("the local source holds %v, want it as it was", got)
			}
		})
	}
}

// What names the files of a push is copied after them: a push that stops
// halfway, here at a file that grew, leaves no list of files that are not
// there.
func TestSyncRefusesAPushThatGrewAfterCheckingRoom(t *testing.T) {
	for _, tc := range []struct {
		name, list, file string
		sync             func(staging, local string, room func(int64) error) (SyncResult, error)
	}{
		{"packages", "dists/dev/InRelease", "pool/package.deb", Sync},
		{"images", "product/SHA256SUMS", "product/a-nas-product_1002.raw", SyncImage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			staging, local := repositories(t, map[string]string{tc.list: "signed", tc.file: "small"}, nil)
			result, err := tc.sync(staging, local, func(int64) error {
				writeFile(t, filepath.Join(staging, tc.file), strings.Repeat("larger", 100))
				return nil
			})
			if err == nil || result != (SyncResult{}) {
				t.Fatalf("sync = %+v, %v; want the changed push refused", result, err)
			}
			gone(t, local)
		})
	}
}

// A push that has room only once the files it drops are gone removes them
// first; one that has none even then changes nothing.
func TestSyncCountsTheRoomThePushFrees(t *testing.T) {
	const index, oldModel, newModel = "dists/dev/InRelease", "pool/model-v1.deb", "pool/model-v2.deb"
	had := map[string]string{index: "signed", oldModel: strings.Repeat("1", 40)}
	// 73 bytes, 33 more than the old model.
	push := map[string]string{index: "signed, the second push", newModel: strings.Repeat("2", 50)}
	staging, local := repositories(t, push, had)
	full := errors.New("no room")
	free := int64(32)
	room := func(need int64) error {
		available := free
		if _, err := os.Stat(filepath.Join(local, oldModel)); errors.Is(err, os.ErrNotExist) {
			available += 40
		}
		if need > available {
			return full
		}
		return nil
	}
	if _, err := Sync(staging, local, room); !errors.Is(err, full) {
		t.Fatalf("Sync() a byte short = %v, want it refused", err)
	}
	if got := filesBelow(t, local); !maps.Equal(got, had) {
		t.Fatalf("the local source holds %v after a refused push, want it as it was", got)
	}
	free++
	if result, err := Sync(staging, local, room); err != nil || result.Files != 2 || result.Removed != 1 {
		t.Fatalf("Sync() = %+v, %v; want the new model in the old one's place", result, err)
	}
	if got := filesBelow(t, local); !maps.Equal(got, push) {
		t.Fatalf("the local source holds %v, want the push", got)
	}
}

// A push the system disk has no room for is not taken. It fails the check,
// which looks no further, but a version already on offer stays, with the push
// only in the history.
func TestAPushTheSystemDiskHasNoRoomForIsNotTaken(t *testing.T) {
	packages, _ := newService(t, newFakeHost())
	packages.Staging = t.TempDir()
	images, _ := newImageService(t)
	for _, tc := range []struct {
		name    string
		service *Service
		run     func(kind string) State
		push    func()
		local   string
		model   string // what a later push adds, 100 bytes
		offered outcome
	}{
		{"packages", packages, func(kind string) State { return run(t, packages, kind) },
			func() { writeFile(t, filepath.Join(packages.Staging, "dists/dev/InRelease"), "signed") },
			packages.Local, "pool/model.deb", outcome{phase: PhaseReady, current: "1", candidate: "2"}},
		{"images", &images.Service, func(kind string) State { return runImage(t, images, kind) },
			func() { publish(t, images.Staging, "1002", "1001", "1001") },
			images.Updates, "content-model/later.raw", outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.2"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			free := spaceMargin
			tc.service.FreeBytes = func(path string) (int64, error) {
				if !strings.HasPrefix(path, filepath.Dir(tc.local)) {
					t.Errorf("checked space on %s, want the file system holding %s", path, tc.local)
				}
				_, err := os.Stat(path) // statfs fails on a path that is not there
				return free, err
			}
			tc.push()
			const first = "check-failed by automatic: disk_space"
			refused := outcome{phase: PhaseCheckFailed, problem: ProblemDiskSpace, records: first}
			expect(t, tc.run(RequestTick), refused)
			expect(t, tc.run(RequestCheck), refused)
			gone(t, tc.local)

			free = 1 << 40
			tc.offered.records = first
			expect(t, tc.run(RequestCheck), tc.offered)
			writeFile(t, filepath.Join(tc.service.Staging, tc.model), strings.Repeat("m", 100))
			free = spaceMargin + 50
			tc.offered.records = first + ", " + first
			expect(t, tc.run(RequestTick), tc.offered, "50")
			gone(t, filepath.Join(tc.local, tc.model))
		})
	}
}
