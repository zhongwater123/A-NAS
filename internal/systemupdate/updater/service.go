package updater

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Commands runs the host's commands; a non-zero exit is an error. Run returns
// standard output and standard error together. Output returns standard output
// alone, for output that is parsed whole, and what a failed command said on
// standard error after it.
type Commands interface {
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
	Output(ctx context.Context, name string, args ...string) ([]byte, error)
}

// The packages of an A-NAS release, at one version; the last only where it is
// installed. a-nas-assistant-trial is no longer one: the assistant is part of
// a-nas, and apt removes the empty package that replaced the trial when the
// next release no longer satisfies it.
var releasePackages = []string{"a-nas", "a-nas-host", "a-nas-console"}

const hotspotRadio = "a-nas-hotspot-radio"

// contentPatterns are the content packages a release depends on
// (scripts/lib/content.sh): installed at version 1, named by their content.
var contentPatterns = []string{"a-nas-model-*", "a-nas-ai-runtime-*", "a-nas-search-runtime-*", "a-nas-qdrant-*",
	"a-nas-llama-*", "a-nas-assistant-runtime-*"}

// checkInterval is how often the timer checks without a push.
const checkInterval = 24 * time.Hour

// spaceMargin is what the system disk keeps free beyond what an update needs.
const spaceMargin int64 = 2 << 30

// progressEvery is how often a download saves how far it has come.
const progressEvery = 2 * time.Second

// Service carries out requests on a device installed with apt.
type Service struct {
	Store    Store
	Commands Commands
	// Staging is the staging account's directory a development machine
	// pushes the repository into (ANAS_UPDATE_STAGING); "" when not set.
	Staging string
	// Local is the directory the file: source reads, Sources the source's
	// file, Backups where the a-nas package's preinst copies the databases.
	Local   string
	Sources string
	Backups string
	// Archives is apt's cache of downloaded packages, whose files show how
	// far a download has come; "" shows none until it ends.
	Archives string
	Now      func() time.Time
	// FreeBytes returns the free space of the file system holding a path.
	FreeBytes func(path string) (int64, error)
	// ProgressEvery is how often a download saves its progress; 0 is
	// progressEvery.
	ProgressEvery time.Duration
}

// Run carries out a request and leaves the state for the Host Agent. Only
// one run is ever in progress (anas-update.service), so a state that says an
// install or rollback is under way was left by a run that a power cut,
// reboot or kill stopped: that is finished first.
func (s *Service) Run(ctx context.Context, request Request) error {
	state, err := s.Store.Load()
	if err != nil {
		return err
	}
	previousCurrent, previousCandidate := state.Current, state.Candidate
	if request.By == "" {
		request.By = ByAutomatic
	}
	if state.Unsettled("") && request.Kind != RequestBoot {
		err = s.boot(ctx, &state)
		if err == nil {
			s.refreshSpacePreviewIfChanged(ctx, &state, previousCurrent, previousCandidate)
		}
		if saveErr := s.Store.Save(state); err == nil {
			err = saveErr
		}
		if err != nil {
			return err
		}
		previousCurrent, previousCandidate = state.Current, state.Candidate
	}
	switch request.Kind {
	case RequestTick:
		err = s.tick(ctx, &state)
	case RequestCheck:
		s.check(ctx, &state, request)
	case RequestDownload:
		err = s.download(ctx, &state)
	case RequestInstall:
		err = s.install(ctx, &state, request.By)
	case RequestRevert:
		err = s.revert(ctx, &state, request.By)
	case RequestBoot:
		err = s.boot(ctx, &state)
	case RequestRestart:
		// apt installs without a restart.
	default:
		return fmt.Errorf("no such update request: %q", request.Kind)
	}
	if err == nil && (request.Kind == RequestRevert || request.Kind == RequestBoot) {
		s.refreshSpacePreviewIfChanged(ctx, &state, previousCurrent, previousCandidate)
	}
	if saveErr := s.Store.Save(state); err == nil {
		err = saveErr
	}
	return err
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// tick takes a push, checks when the last check is a day old or the push
// brought something, and downloads when the settings say so.
func (s *Service) tick(ctx context.Context, state *State) error {
	if state.Phase.Busy() {
		return nil
	}
	pushed, err := s.syncStaging(state, ByAutomatic)
	if err != nil {
		return nil // recorded in the state; the next tick tries again
	}
	if pushed || s.now().Sub(state.CheckedAt) >= checkInterval || state.Phase == PhaseCheckFailed {
		s.check(ctx, state, Request{Kind: RequestTick, By: ByAutomatic})
	}
	if state.Phase == PhaseAvailable && state.Settings.AutoDownload {
		return s.download(ctx, state)
	}
	return nil
}

// syncStaging copies a push into the local source, and reports whether it
// brought a file. No staging directory, or none pushed yet, is no push.
func (s *Service) syncStaging(state *State, by string) (bool, error) {
	if s.Staging == "" {
		return false, nil
	}
	if _, err := os.Stat(filepath.Join(s.Staging, "dists")); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	result, err := Sync(s.Staging, s.Local, func(need int64) error {
		destination := s.Local
		if _, err := os.Stat(destination); errors.Is(err, os.ErrNotExist) {
			destination = filepath.Dir(destination)
		}
		missing, err := s.missingSpace(destination, need)
		if err != nil {
			return fmt.Errorf("read free space for the pushed repository: %w", err)
		}
		if missing > 0 {
			return &spaceError{missing: missing}
		}
		return nil
	})
	if err != nil {
		problem := &Problem{Code: ProblemStaging, Detail: err.Error()}
		if space, ok := errors.AsType[*spaceError](err); ok {
			problem = &Problem{Code: ProblemDiskSpace, Detail: strconv.FormatInt(space.missing, 10)}
		}
		if result.Files == 0 && result.Removed == 0 && (state.Phase == PhaseAvailable || state.Phase == PhaseReady) {
			// A push not taken leaves the local source as the last check
			// read it, so the version that check found still stands; the
			// push's problem is in the records.
			s.recordCheckFailed(state, by, problem)
		} else {
			s.checkFailed(state, by, problem)
		}
		return false, err
	}
	return result.Files > 0 || result.Removed > 0, nil
}

// spaceError refuses a push the system disk has no room for.
type spaceError struct{ missing int64 }

func (e *spaceError) Error() string {
	return fmt.Sprintf("the system disk lacks %d bytes for the push", e.missing)
}

// checkFailed leaves the problem a check met in the state and records it,
// once: a source that stays unreachable is one record, not one an hour. A
// rollback stays on the page; the failed check is in the records.
func (s *Service) checkFailed(state *State, by string, problem *Problem) {
	if state.Phase != PhaseRolledBack {
		state.Phase, state.Problem = PhaseCheckFailed, problem
	}
	s.recordCheckFailed(state, by, problem)
}

// recordCheckFailed records a new check failure even when its category
// matches the last one or a successful check fell between the two.
func (s *Service) recordCheckFailed(state *State, by string, problem *Problem) {
	if state.LastCheckProblem != nil && *state.LastCheckProblem == *problem {
		return
	}
	state.LastCheckProblem = problem
	state.Record(Record{At: s.now(), Kind: RecordCheckFailed, By: by, Problem: problem})
}

// A newer candidate replaces an ordinary rollback warning. A rollback that
// failed must pass the device's health check before either backend clears it.
func keepRollbackWarning(ctx context.Context, state *State, newer bool, health func(context.Context) *Problem) bool {
	if state.Phase != PhaseRolledBack {
		return false
	}
	if state.Problem != nil && state.Problem.Code == ProblemRollback {
		return health(ctx) != nil
	}
	return !newer
}

// check previews legacy metadata for the candidate after reading the signed
// source. It does not require the preview to be complete, and every action
// still checks its own fresh plan.
func (s *Service) check(ctx context.Context, state *State, request Request) {
	s.checkSource(ctx, state, request)
	if state.LastCheckProblem == nil {
		s.previewCandidateSpace(ctx, state)
	}
}

// checkSource reads the source's signed index and finds the candidate.
func (s *Service) checkSource(ctx context.Context, state *State, request Request) {
	if state.Phase.Busy() {
		return
	}
	if request.Kind == RequestCheck {
		if _, err := s.syncStaging(state, request.By); err != nil {
			state.CheckedAt = s.now()
			return
		}
	}
	state.CheckedAt = s.now()
	current, err := s.installedVersion(ctx, "a-nas")
	if err != nil {
		s.checkFailed(state, request.By, &Problem{Code: ProblemCandidate, Detail: err.Error()})
		return
	}
	if current == "" {
		s.checkFailed(state, request.By, &Problem{Code: ProblemNotInstalled, Detail: "a-nas is not installed with apt"})
		return
	}
	state.Current = current
	state.Suites = s.suites()
	output, err := s.Commands.Run(ctx, "apt-get", "update", "-o", "Dir::Etc::sourcelist="+s.Sources,
		"-o", "Dir::Etc::sourceparts=-", "-o", "APT::Get::List-Cleanup=0", "-o", "APT::Update::Error-Mode=any")
	if problem := updateProblem(output, err); problem != nil {
		s.checkFailed(state, request.By, problem)
		return
	}
	// Forget the rollback target only on a successful lookup. A failed read
	// says nothing about it and must not prevent planning a newer release.
	var previousErr error
	if state.Previous != "" {
		var available bool
		available, previousErr = s.packageAvailable(ctx, "a-nas", state.Previous)
		if previousErr == nil && !available {
			state.Previous = ""
		}
	}
	candidate, err := s.candidate(ctx)
	if err != nil {
		s.checkFailed(state, request.By, &Problem{Code: ProblemCandidate, Detail: err.Error()})
		return
	}
	newer := false
	if candidate != "" && !slices.Contains(state.Rejected, candidate) {
		newer, err = s.newer(ctx, candidate, current)
		if err != nil {
			s.checkFailed(state, request.By, &Problem{Code: ProblemCandidate, Detail: err.Error()})
			return
		}
	}
	keepWarning := keepRollbackWarning(ctx, state, newer, s.checkInstalled)
	if !newer || keepWarning {
		withdrawCandidate(state)
		if previousErr != nil {
			s.checkFailed(state, request.By, &Problem{Code: ProblemCandidate, Detail: previousErr.Error()})
			return
		}
		state.LastCheckProblem = nil
		if !keepWarning {
			state.Phase, state.Problem = PhaseUpToDate, nil
		}
		return
	}
	if problem := s.offerCandidate(ctx, state, candidate); problem != nil {
		s.checkFailed(state, request.By, problem)
	}
}

// offerCandidate re-evaluates the download from apt's existing package lists
// and the packages currently installed. It does not fetch or install anything.
// A plan that works ends the series of failures LastCheckProblem stands for.
func (s *Service) offerCandidate(ctx context.Context, state *State, candidate string) *Problem {
	packages, err := s.releaseArguments(ctx, candidate)
	if err != nil {
		return &Problem{Code: ProblemInstall, Detail: err.Error()}
	}
	files, err := s.downloads(ctx, packages, false)
	if err != nil {
		return &Problem{Code: ProblemInstall, Detail: err.Error()}
	}
	state.Candidate, state.Problem, state.LastCheckProblem = candidate, nil, nil
	state.DownloadBytes, state.DownloadedBytes = downloadTotal(files), 0
	if state.DownloadBytes == 0 {
		state.Phase = PhaseReady
	} else {
		state.Phase = PhaseAvailable
	}
	return nil
}

// withdrawCandidate stops offering the candidate, and takes what the page
// says about it along.
func withdrawCandidate(state *State) {
	state.Candidate, state.DownloadBytes, state.DownloadedBytes, state.SpaceEstimateIncomplete = "", 0, 0, false
}

// updateProblem reads what apt-get update said: a signature it refused, or a
// source it could not reach.
func updateProblem(output []byte, err error) *Problem {
	text := string(output)
	detail := lastLines(text, 3)
	for _, sign := range []string{"OpenPGP signature verification failed", "NO_PUBKEY", "is not signed",
		"The following signatures were invalid", "Signed-By"} {
		if strings.Contains(text, sign) {
			return &Problem{Code: ProblemSignature, Detail: detail}
		}
	}
	if err != nil || strings.Contains(text, "Failed to fetch") || strings.Contains(text, "\nE: ") ||
		strings.HasPrefix(text, "E: ") {
		return &Problem{Code: ProblemUnreachable, Detail: detail}
	}
	return nil
}

// lastLines returns the last n non-empty lines, for a problem's detail.
func lastLines(text string, n int) string {
	var lines []string
	for line := range strings.Lines(text) {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// suites lists the distributions the source file names.
func (s *Service) suites() []string {
	data, err := os.ReadFile(s.Sources)
	if err != nil {
		return nil
	}
	var suites []string
	for line := range strings.Lines(string(data)) {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "Suites:"); ok {
			for suite := range strings.FieldsSeq(value) {
				if suite == "./" {
					continue
				}
				if !slices.Contains(suites, suite) {
					suites = append(suites, suite)
				}
			}
		}
	}
	return suites
}

// packageState is what dpkg records of a package: its status, such as
// installed, unpacked or half-installed, and its version; "" for a package
// dpkg does not know, which dpkg-query says with exit status 1. Any other
// failure, such as a database it cannot read, says nothing of the package.
func (s *Service) packageState(ctx context.Context, name string) (status, version string, err error) {
	output, err := s.Commands.Run(ctx, "dpkg-query", "--show", "--showformat=${db:Status-Status} ${Version}", name)
	if exited(err, 1) {
		return "", "", nil
	}
	if err != nil {
		return "", "", fmt.Errorf("read what dpkg records of %s: %w: %s", name, err, lastLines(string(output), 3))
	}
	status, version, _ = strings.Cut(strings.TrimSpace(string(output)), " ")
	return status, version, nil
}

// exited reports whether a command ended with this exit status.
func exited(err error, status int) bool {
	var exit interface{ ExitCode() int }
	return errors.As(err, &exit) && exit.ExitCode() == status
}

// present reports whether dpkg has a package in a status, whole or not.
func present(status string) bool {
	return status != "" && status != "not-installed" && status != "config-files"
}

// installedVersion is the version dpkg has installed, or "" for a package
// it does not know or has not installed whole.
func (s *Service) installedVersion(ctx context.Context, name string) (string, error) {
	status, version, err := s.packageState(ctx, name)
	if err != nil || status != "installed" {
		return "", err
	}
	return version, nil
}

// landed reports whether the release is installed whole at version: a-nas
// and a-nas-host, and a-nas-console where dpkg has it in any status.
func (s *Service) landed(ctx context.Context, version string) (bool, error) {
	for i, name := range releasePackages {
		status, installed, err := s.packageState(ctx, name)
		if err != nil {
			return false, err
		}
		if i >= 2 && !present(status) {
			continue
		}
		if status != "installed" || installed != version {
			return false, nil
		}
	}
	follows, err := s.updatesHotspotRadio(ctx, version)
	if err != nil || !follows {
		return err == nil, err
	}
	radio, err := s.installedVersion(ctx, hotspotRadio)
	return radio == version, err
}

// dpkgDigest sums what dpkg records of every package it knows: status,
// name and version. An unreadable database is not evidence of a change.
func (s *Service) dpkgDigest(ctx context.Context) (string, error) {
	output, err := s.Commands.Run(ctx, "dpkg-query", "--show", "--showformat=${db:Status-Status} ${binary:Package} ${Version}\n")
	if err != nil {
		return "", fmt.Errorf("read all package versions: %w", err)
	}
	sum := sha256.Sum256(output)
	return hex.EncodeToString(sum[:]), nil
}

// untouched reports whether an install or revert that stopped changed
// nothing: dpkg records every package as it did before, the release and
// each dependency. It is asked after dpkg --configure -a, which finishes a
// dependency apt had unpacked, so dpkg's audit could no longer tell. A state
// saved without the digest cannot tell either, and counts as changed.
func (s *Service) untouched(ctx context.Context, state *State) (bool, error) {
	if state.DpkgBefore == "" {
		return false, nil
	}
	current, err := s.dpkgDigest(ctx)
	return current == state.DpkgBefore, err
}

// candidate is the version of a-nas apt would install.
func (s *Service) candidate(ctx context.Context) (string, error) {
	output, err := s.Commands.Run(ctx, "apt-cache", "policy", "a-nas")
	if err != nil {
		return "", fmt.Errorf("read the candidate: %w: %s", err, lastLines(string(output), 3))
	}
	for line := range strings.Lines(string(output)) {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "Candidate:"); ok {
			if value = strings.TrimSpace(value); value != "(none)" {
				return value, nil
			}
		}
	}
	return "", nil
}

// packageAvailable reports whether a successful lookup found a package version.
func (s *Service) packageAvailable(ctx context.Context, name, version string) (bool, error) {
	output, err := s.Commands.Run(ctx, "apt-cache", "madison", name)
	if err != nil {
		return false, fmt.Errorf("read availability of %s %s: %w: %s", name, version, err, lastLines(string(output), 3))
	}
	for line := range strings.Lines(string(output)) {
		fields := strings.Split(line, "|")
		if len(fields) >= 2 && strings.TrimSpace(fields[1]) == version {
			return true, nil
		}
	}
	return false, nil
}

// A release that suggests its radio package must publish the matching build.
// Targets that never offered it leave the installed dependency package alone.
// The older product has no hotspot unit, and a later upgrade keeps the choice
// to install radio support. Metadata failure must not silently skip a package.
func (s *Service) updatesHotspotRadio(ctx context.Context, version string) (bool, error) {
	if status, _, err := s.packageState(ctx, hotspotRadio); err != nil || !present(status) {
		return false, err
	}
	metadata, err := s.Commands.Run(ctx, "apt-cache", "show", "a-nas="+version)
	if err != nil || len(bytes.TrimSpace(metadata)) == 0 {
		return true, nil
	}
	for line := range strings.Lines(string(metadata)) {
		if strings.HasPrefix(line, "Suggests:") && strings.Contains(line, hotspotRadio) {
			return true, nil
		}
	}
	available, err := s.packageAvailable(ctx, hotspotRadio, version)
	return err != nil || available, nil
}

// newer reports whether a is a later Debian version than b.
func (s *Service) newer(ctx context.Context, a, b string) (bool, error) {
	_, err := s.Commands.Run(ctx, "dpkg", "--compare-versions", a, "gt", b)
	if err == nil {
		return true, nil
	}
	// Only exit 1 means the comparison was false.
	if exited(err, 1) {
		return false, nil
	}
	return false, fmt.Errorf("compare package versions %s and %s: %w", a, b, err)
}

// releaseArguments are the release's packages at a version, as apt-get
// install takes them: a-nas and a-nas-host always, a-nas-console where dpkg
// has it. One that a failed install or a cut left unpacked or half installed
// counts, so that going back rewrites it.
func (s *Service) releaseArguments(ctx context.Context, version string) ([]string, error) {
	var arguments []string
	for i, name := range releasePackages {
		if i >= 2 {
			status, _, err := s.packageState(ctx, name)
			if err != nil {
				return nil, err
			}
			if !present(status) {
				continue
			}
		}
		arguments = append(arguments, name+"="+version)
	}
	radio, err := s.updatesHotspotRadio(ctx, version)
	if err != nil {
		return nil, err
	}
	if radio {
		arguments = append(arguments, hotspotRadio+"="+version)
	}
	return arguments, nil
}

// aptInstall is the deploy runbook's install command (step 6) for the
// release's packages. It waits for an apt the administrator runs by hand
// rather than failing on its lock.
func aptInstall(packages []string, extra ...string) []string {
	arguments := []string{"install", "-y", "--no-install-recommends", "--allow-downgrades",
		"-o", "Dpkg::Options::=--force-confold", "-o", "DPkg::Lock::Timeout=600"}
	arguments = append(arguments, extra...)
	return append(arguments, packages...)
}

// download is a file installing a release fetches over the network: its
// name in apt's cache and its size.
type download struct {
	name string
	size int64
}

// downloads lists what installing the packages has to fetch over the
// network; a file: source has nothing to fetch. With reinstall it plans what
// installPackages runs, which also needs the archives of packages already at
// their version.
func (s *Service) downloads(ctx context.Context, packages []string, reinstall bool) ([]download, error) {
	flags := []string{"--print-uris", "-qq"}
	if reinstall {
		flags = append(flags, "--reinstall")
	}
	output, err := s.Commands.Run(ctx, "apt-get", aptInstall(packages, flags...)...)
	if err != nil {
		return nil, fmt.Errorf("apt cannot install %s: %s", strings.Join(packages, " "), lastLines(string(output), 3))
	}
	var files []download
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 3 || !strings.HasPrefix(fields[0], "'") || strings.HasPrefix(fields[0], "'file:") {
			continue
		}
		if size, err := strconv.ParseInt(fields[2], 10, 64); err == nil {
			files = append(files, download{name: filepath.Base(fields[1]), size: size})
		}
	}
	return files, nil
}

func downloadTotal(files []download) int64 {
	var total int64
	for _, file := range files {
		total += file.size
	}
	return total
}

// download fetches the candidate's packages into apt's cache.
func (s *Service) download(ctx context.Context, state *State) error {
	if state.Phase != PhaseAvailable || state.Candidate == "" {
		return nil
	}
	packages, err := s.releaseArguments(ctx, state.Candidate)
	if err != nil {
		state.Problem = &Problem{Code: ProblemDownload, Detail: err.Error()}
		return nil
	}
	files, ok := s.roomFor(ctx, state, packages, false, ProblemDownload)
	if !ok {
		return nil
	}
	state.Phase, state.StartedAt = PhaseDownloading, s.now()
	state.DownloadBytes, state.DownloadedBytes = downloadTotal(files), 0
	if err := s.Store.Save(*state); err != nil {
		return err
	}
	output, err := s.fetch(ctx, state, packages, files)
	if err != nil {
		state.Phase = PhaseAvailable
		state.Problem = &Problem{Code: ProblemDownload, Detail: lastLines(string(output), 3)}
		return nil
	}
	state.Phase, state.DownloadedBytes, state.Problem = PhaseReady, state.DownloadBytes, nil
	state.Record(Record{At: s.now(), Kind: RecordDownloaded, Version: state.Candidate, By: ByAutomatic})
	return nil
}

// fetch runs apt's download and, every few seconds, saves how far it has
// come for the page.
func (s *Service) fetch(ctx context.Context, state *State, packages []string, files []download) ([]byte, error) {
	var (
		output []byte
		err    error
	)
	done := make(chan struct{})
	go func() {
		defer close(done)
		output, err = s.Commands.Run(ctx, "apt-get", aptInstall(packages, "--download-only")...)
	}()
	every := s.ProgressEvery
	if every <= 0 {
		every = progressEvery
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return output, err
		case <-ticker.C:
			if fetched := s.fetched(files); fetched != state.DownloadedBytes {
				state.DownloadedBytes = fetched
				// Only the page's progress: the download goes on without it.
				_ = s.Store.Save(*state)
			}
		}
	}
}

// fetched adds up what apt has of the files: each one it finished in its
// cache, and the part it has of the one it fetches into partial/.
func (s *Service) fetched(files []download) int64 {
	if s.Archives == "" {
		return 0
	}
	var total int64
	for _, file := range files {
		for _, path := range []string{filepath.Join(s.Archives, file.name), filepath.Join(s.Archives, "partial", file.name)} {
			if info, err := os.Stat(path); err == nil {
				total += min(info.Size(), file.size)
				break
			}
		}
	}
	return total
}

// missingSpace is how many bytes the file system lacks for need and the
// margin; 0 when it has room.
func (s *Service) missingSpace(path string, need int64) (int64, error) {
	free, err := s.FreeBytes(path)
	if err != nil {
		return 0, err
	}
	return max(need+spaceMargin-free, 0), nil
}

// enoughSpace checks the system disk for need bytes and the margin, and
// leaves a problem in the state when it is short.
func (s *Service) enoughSpace(state *State, need int64) bool {
	if missing, _ := s.missingSpace("/", need); missing > 0 {
		state.Problem = &Problem{Code: ProblemDiskSpace, Detail: strconv.FormatInt(missing, 10)}
		return false
	}
	return true
}

// install installs the candidate, checks it, and goes back to the version
// before when the check fails.
func (s *Service) install(ctx context.Context, state *State, by string) error {
	if state.Phase != PhaseReady || state.Candidate == "" {
		return nil
	}
	packages, err := s.releaseArguments(ctx, state.Candidate)
	if err != nil {
		state.Problem = &Problem{Code: ProblemInstall, Detail: err.Error()}
		return nil
	}
	if _, ok := s.roomFor(ctx, state, packages, true, ProblemInstall); !ok {
		return nil
	}
	before, err := s.dpkgDigest(ctx)
	if err != nil {
		state.Problem = &Problem{Code: ProblemInstall, Detail: err.Error()}
		return nil
	}
	state.Phase, state.Target, state.From, state.By = PhaseInstalling, state.Candidate, state.Current, by
	state.StartedAt, state.Problem, state.BackupName = s.now(), nil, ""
	state.DpkgBefore = before
	if err := s.Store.Save(*state); err != nil {
		return err
	}
	if problem := s.installPackages(ctx, packages); problem != nil {
		unchanged, err := s.untouched(ctx, state)
		if err != nil {
			return err
		}
		if unchanged {
			s.notInstalled(state, problem)
			return nil
		}
		return s.goBack(ctx, state, problem)
	}
	return s.verify(ctx, state)
}

// notInstalled ends an install that stopped before it changed anything, as
// on apt's lock or a file the source lacks: the device is still as it was on
// From, so nothing goes back, and the version is offered again.
func (s *Service) notInstalled(state *State, problem *Problem) {
	state.Record(Record{At: s.now(), Kind: RecordFailed, Version: state.Target, From: state.From, By: state.By, Problem: problem})
	state.Phase, state.Problem = PhaseReady, problem
	state.Target, state.From, state.By, state.BackupName, state.DpkgBefore = "", "", "", "", ""
}

// installVersion installs the release at version and reports what went wrong.
// --reinstall: a run cut short while dpkg unpacked a package leaves it half
// installed at the version dpkg still records, which apt takes for installed
// when the way back asks for that version.
func (s *Service) installVersion(ctx context.Context, version string) *Problem {
	packages, err := s.releaseArguments(ctx, version)
	if err != nil {
		return &Problem{Code: ProblemInstall, Detail: err.Error()}
	}
	return s.installPackages(ctx, packages)
}

func (s *Service) installPackages(ctx context.Context, packages []string) *Problem {
	output, err := s.Commands.Run(ctx, "apt-get", aptInstall(packages, "--reinstall")...)
	if err != nil {
		// A package left half done must not stop the next apt command.
		_, _ = s.Commands.Run(ctx, "dpkg", "--configure", "-a")
		return &Problem{Code: ProblemInstall, Detail: lastLines(string(output), 5)}
	}
	return nil
}

// verify runs a-nas-check on the version just installed: it passes, or the
// device goes back to the version before.
func (s *Service) verify(ctx context.Context, state *State) error {
	state.BackupName = s.backupOf(state.From, state.StartedAt)
	if problem := s.checkInstalled(ctx); problem != nil {
		return s.goBack(ctx, state, problem)
	}
	s.keepContent(ctx, state.Target, state.From)
	state.Record(Record{At: s.now(), Kind: RecordUpdated, Version: state.Target, From: state.From, By: state.By})
	state.Previous, state.Current, state.InstalledAt = state.From, state.Target, s.now()
	state.Phase = PhaseUpToDate
	withdrawCandidate(state)
	state.Target, state.From, state.By, state.BackupName, state.DpkgBefore = "", "", "", "", ""
	return nil
}

// checkInstalled checks both the product and package manager after a change.
func (s *Service) checkInstalled(ctx context.Context) *Problem {
	if problem := s.healthCheck(ctx); problem != nil {
		return problem
	}
	return s.auditPackages(ctx)
}

// healthCheck checks the product services, which may require restoring their databases.
func (s *Service) healthCheck(ctx context.Context) *Problem {
	output, err := s.Commands.Run(ctx, "a-nas-check")
	if err == nil {
		return nil
	}
	var failed []string
	for line := range strings.Lines(string(output)) {
		if strings.HasPrefix(line, "FAIL ") {
			failed = append(failed, strings.TrimSpace(line))
		}
	}
	if len(failed) == 0 {
		failed = []string{lastLines(string(output), 3)}
	}
	return &Problem{Code: ProblemCheck, Detail: strings.Join(failed, "\n")}
}

func (s *Service) auditPackages(ctx context.Context) *Problem {
	output, err := s.Commands.Run(ctx, "dpkg", "--audit")
	detail := strings.TrimSpace(string(output))
	if err == nil && detail == "" {
		return nil
	}
	if detail == "" {
		detail = err.Error()
	}
	return &Problem{Code: ProblemCheck, Detail: "dpkg --audit: " + detail}
}

// goBack installs the version the install started from after a failed
// install or check, and restores the database copies when that version's
// check fails too. A run that a power cut stops here resumes it, with the
// cause and the copy it saved.
func (s *Service) goBack(ctx context.Context, state *State, cause *Problem) error {
	if cause == nil {
		cause = &Problem{Code: ProblemInstall, Detail: "the install was interrupted"}
	}
	failed := state.Target
	state.Phase, state.Problem, state.Reverting = PhaseRollingBack, cause, false
	state.Reject(failed)
	// An install cut short before its check has not looked for the copy yet.
	if state.BackupName == "" {
		state.BackupName = s.backupOf(state.From, state.StartedAt)
	}
	if err := s.Store.Save(*state); err != nil {
		return err
	}
	// A service of the failed version that kept failing has used up its
	// start limit, and the version before's postinst could not restart it.
	_, _ = s.Commands.Run(ctx, "systemctl", "reset-failed")
	kind, problem := RecordRolledBack, cause
	if failure := s.installVersion(ctx, state.From); failure != nil {
		kind, problem = RecordFailed, &Problem{Code: ProblemRollback, Detail: cause.Detail + "\n" + failure.Detail}
	} else if failure := s.healthCheck(ctx); failure != nil {
		if restored := s.restoreDatabases(ctx, state.BackupName); restored != nil || s.healthCheck(ctx) != nil {
			// Back on the version before, which fails its check too: the
			// record says so, as the page does.
			kind, problem = RecordFailed, &Problem{Code: ProblemRollback, Detail: cause.Detail + "\n" + failure.Detail}
		}
	}
	if kind == RecordRolledBack {
		if failure := s.auditPackages(ctx); failure != nil {
			// Package metadata can remain incomplete even when the product is
			// healthy. Database restoration cannot repair dpkg.
			kind, problem = RecordFailed, &Problem{Code: ProblemRollback, Detail: cause.Detail + "\n" + failure.Detail}
		}
	}
	state.Record(Record{At: s.now(), Kind: kind, Version: failed, From: state.From, By: state.By, Problem: problem})
	state.Current, state.Phase, state.Problem = state.From, PhaseRolledBack, problem
	withdrawCandidate(state)
	state.Target, state.From, state.By, state.BackupName, state.DpkgBefore = "", "", "", "", ""
	return nil
}

// revertRefused records a revert that did not start, as the version to go
// back to was not found, as a failed check. A version on offer still stands:
// the failure is then only in the records.
func (s *Service) revertRefused(state *State, by, detail string) {
	problem := &Problem{Code: ProblemCandidate, Detail: detail}
	if state.Phase == PhaseAvailable || state.Phase == PhaseReady {
		s.recordCheckFailed(state, by, problem)
		return
	}
	s.checkFailed(state, by, problem)
}

// revert goes back to the version before the last install that passed, as
// the administrator asked; the version left is not offered again.
func (s *Service) revert(ctx context.Context, state *State, by string) error {
	if state.Phase.Busy() || state.Previous == "" {
		return nil
	}
	available, err := s.packageAvailable(ctx, "a-nas", state.Previous)
	if err != nil {
		err = fmt.Errorf("cannot start the revert: %w", err)
		s.revertRefused(state, by, err.Error())
		return err
	}
	if !available {
		s.revertRefused(state, by, "cannot start the revert: a-nas "+state.Previous+" is no longer in the package source")
		state.Previous = ""
		return nil
	}
	before, err := s.dpkgDigest(ctx)
	if err != nil {
		s.revertRefused(state, by, err.Error())
		return err
	}
	state.RevertBefore = &RevertDisplay{Phase: state.Phase, Problem: state.Problem}
	state.Phase, state.Reverting, state.Target, state.From, state.By = PhaseRollingBack, true, state.Previous, state.Current, by
	state.StartedAt, state.Problem, state.DpkgBefore = s.now(), nil, before
	if err := s.Store.Save(*state); err != nil {
		return err
	}
	return s.reverting(ctx, state)
}

// reverting installs the version an administrator went back to: after
// revert, or in a run that finds a revert a power cut stopped.
func (s *Service) reverting(ctx context.Context, state *State) error {
	if state.Problem != nil {
		return s.restoreAfterRevert(ctx, state)
	}
	problem := s.installVersion(ctx, state.Target)
	if problem == nil {
		problem = s.checkInstalled(ctx)
	}
	if problem != nil {
		unchanged, err := s.untouched(ctx, state)
		if err != nil {
			return err
		}
		state.Problem = problem
		if !unchanged {
			// Persist the reason and the direction before apt touches From.
			if err := s.Store.Save(*state); err != nil {
				return err
			}
			return s.restoreAfterRevert(ctx, state)
		}
		s.finishFailedRevert(state, nil, true)
		return nil
	}
	state.Reject(state.From)
	state.Record(Record{At: s.now(), Kind: RecordReverted, Version: state.Target, From: state.From, By: state.By})
	candidate := state.Candidate
	state.Current, state.Previous, state.InstalledAt, state.Phase = state.Target, "", s.now(), PhaseUpToDate
	state.RevertBefore = nil
	state.Reverting, state.Target, state.From, state.By, state.DpkgBefore = false, "", "", "", ""
	withdrawCandidate(state)
	// Keep a newer release visible, but don't reuse the download plan from
	// before reverting: apt may now need different packages.
	if candidate != "" && !slices.Contains(state.Rejected, candidate) {
		// Commit the successful revert and the pending local plan together.
		// A cut can repeat planning without replaying the completed revert.
		state.RevertReplan = candidate
		if err := s.Store.Save(*state); err != nil {
			return err
		}
		s.replanAfterRevert(ctx, state)
	}
	return nil
}

// restoreAfterRevert resumes the second leg of a failed administrator revert.
func (s *Service) restoreAfterRevert(ctx context.Context, state *State) error {
	failure := s.installVersion(ctx, state.From)
	if failure == nil {
		failure = s.checkInstalled(ctx)
	}
	s.finishFailedRevert(state, failure, false)
	return nil
}

func (s *Service) finishFailedRevert(state *State, failure *Problem, untouched bool) {
	state.Phase = PhaseUpToDate
	if failure != nil {
		state.Problem = &Problem{Code: ProblemRollback, Detail: state.Problem.Detail + "\n" + failure.Detail}
		state.Phase = PhaseRolledBack
	}
	state.Record(Record{At: s.now(), Kind: RecordFailed, Version: state.Target, From: state.From, By: state.By, Problem: state.Problem})
	if untouched && state.RevertBefore != nil {
		state.Phase, state.Problem = state.RevertBefore.Phase, state.RevertBefore.Problem
	}
	state.RevertBefore = nil
	state.Reverting, state.Target, state.From, state.By, state.DpkgBefore = false, "", "", "", ""
}

// replanAfterRevert completes the read-only half of a package revert.
func (s *Service) replanAfterRevert(ctx context.Context, state *State) {
	candidate := state.RevertReplan
	state.RevertReplan = ""
	// Run resumes planning before it accepts another request. The first
	// record was saved with the candidate and names the version we left.
	if len(state.Records) == 0 || state.Records[0].Kind != RecordReverted || state.Records[0].From == "" {
		s.checkFailed(state, ByAutomatic, &Problem{Code: ProblemCandidate, Detail: "missing completed revert record"})
		return
	}
	newer, err := s.newer(ctx, candidate, state.Records[0].From)
	if err != nil {
		s.checkFailed(state, ByAutomatic, &Problem{Code: ProblemCandidate, Detail: err.Error()})
		return
	}
	if !newer {
		return
	}
	if problem := s.offerCandidate(ctx, state, candidate); problem != nil {
		s.checkFailed(state, ByAutomatic, problem)
	}
}

// boot finishes interrupted update work. After a completed package revert
// only the pending candidate plan is read. For a package operation that was
// in progress dpkg completes what it had unpacked; an install that landed whole
// is checked as after any install, one after which dpkg records every
// package as before is offered again, and any other goes back. While dpkg
// cannot be read nothing tells these apart: the state stays, for the next
// run to look again.
func (s *Service) boot(ctx context.Context, state *State) error {
	if state.RevertReplan != "" {
		s.replanAfterRevert(ctx, state)
		return nil
	}
	if !state.Phase.Busy() || state.Phase == PhaseDownloading {
		if state.Phase == PhaseDownloading {
			state.Phase = PhaseAvailable
		}
		return nil
	}
	output, configureErr := s.Commands.Run(ctx, "dpkg", "--configure", "-a")
	audit := s.auditPackages(ctx)
	clean := configureErr == nil && audit == nil
	if state.Phase == PhaseInstalling && clean {
		landed, err := s.landed(ctx, state.Target)
		if err != nil {
			return fmt.Errorf("cannot tell how far the interrupted install of %s came: %w", state.Target, err)
		}
		if landed {
			return s.verify(ctx, state)
		}
		unchanged, err := s.untouched(ctx, state)
		if err != nil {
			return err
		}
		if unchanged {
			s.notInstalled(state, &Problem{Code: ProblemInstall, Detail: "the install was interrupted before it changed anything"})
			return nil
		}
	}
	switch {
	case state.Phase == PhaseInstalling:
		detail := "the install was interrupted"
		if configureErr != nil {
			detail += "\ndpkg --configure -a: " + configureErr.Error() + "\n" + lastLines(string(output), 3)
		}
		if audit != nil {
			detail += "\n" + audit.Detail
		}
		return s.goBack(ctx, state, &Problem{Code: ProblemInstall, Detail: detail})
	case state.Reverting:
		return s.reverting(ctx, state)
	}
	// Going back after a failed install was interrupted: finish it.
	return s.goBack(ctx, state, state.Problem)
}

// backupOf finds the database copy the a-nas package's preinst made for the
// install that started at started from version: the newest
// <time>-<version> directory made since.
func (s *Service) backupOf(version string, started time.Time) string {
	entries, err := os.ReadDir(s.Backups)
	if err != nil || version == "" {
		return ""
	}
	best := ""
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !strings.HasSuffix(name, "-"+version) {
			continue
		}
		if info, err := entry.Info(); err == nil && !info.ModTime().Before(started.Add(-time.Minute)) && name > best {
			best = name
		}
	}
	return best
}

// restoreDatabases puts back the copies the a-nas package's preinst made
// before the install, as the deploy runbook's recovery does: the services
// that hold them stop, their journals go, the copies replace them.
func (s *Service) restoreDatabases(ctx context.Context, backup string) error {
	if backup == "" {
		return errors.New("no copy of the databases from before the install")
	}
	// The VideoCut service came later (ADR 0038): a release before it has no
	// unit to stop or start, which systemctl says with exit status 5. Any
	// other failure may leave it writing videocut.db, so nothing is restored.
	// It stops first: a request of its on the photo service's grant socket
	// would start the photo service again. And before it its socket for
	// members' scheduled tasks, through which a round of a member's tasks
	// would start it again while videocut.db is restored; the socket starts
	// again with the service.
	// The shared workspace service (ADR 0040) came later still, and stops for
	// the same reason.
	for _, unit := range []string{"anas-videocut-assistant.socket", "anas-videocut", "anas-workspace"} {
		if output, err := s.Commands.Run(ctx, "systemctl", "stop", unit); err != nil && !unitNotLoaded(err) {
			return fmt.Errorf("stop %s: %w: %s", unit, err, lastLines(string(output), 3))
		}
	}
	services := []string{"anas-api", "anas-photos", "anas-shares", "anas-family", "anas-host-agent"}
	if output, err := s.Commands.Run(ctx, "systemctl", append([]string{"stop"}, services...)...); err != nil {
		return fmt.Errorf("stop the services: %w: %s", err, lastLines(string(output), 3))
	}
	script := `set -e
name=$1
rm -f /var/lib/a-nas/*.db-wal /var/lib/a-nas/*.db-shm \
  /srv/a-nas/data/photos/catalog.db-wal /srv/a-nas/data/photos/catalog.db-shm \
  /srv/a-nas/data/shares/catalog.db-wal /srv/a-nas/data/shares/catalog.db-shm \
  /srv/a-nas/data/family/family.db-wal /srv/a-nas/data/family/family.db-shm \
  /srv/a-nas/data/videocut/videocut.db-wal /srv/a-nas/data/videocut/videocut.db-shm \
  /srv/a-nas/data/workspace/workspace.db-wal /srv/a-nas/data/workspace/workspace.db-shm
cp -a "/var/backups/a-nas/$name/system-disk/." /var/lib/a-nas/
for store in photos shares family videocut workspace; do
  if [ -d "/srv/a-nas/data/.a-nas-backups/$name/$store" ]; then
    cp -a "/srv/a-nas/data/.a-nas-backups/$name/$store/." "/srv/a-nas/data/$store/"
  fi
done`
	output, err := s.Commands.Run(ctx, "sh", "-c", script, "restore", backup)
	slices.Reverse(services)
	_, _ = s.Commands.Run(ctx, "systemctl", append([]string{"start"}, services...)...)
	_, _ = s.Commands.Run(ctx, "systemctl", "start", "anas-videocut")
	_, _ = s.Commands.Run(ctx, "systemctl", "start", "anas-workspace")
	if err != nil {
		return fmt.Errorf("restore the databases: %w: %s", err, lastLines(string(output), 3))
	}
	return nil
}

// unitNotLoaded reports systemctl's exit status 5: the unit is not loaded,
// so nothing of it runs. A unit whose file went while its process still
// runs stays loaded, and stopping it succeeds.
func unitNotLoaded(err error) bool {
	return exited(err, 5)
}

// keepContent removes the content packages neither the version installed
// nor the one before needs, so that going back needs no download and older
// models do not pile up.
func (s *Service) keepContent(ctx context.Context, current, previous string) {
	needed := map[string]bool{}
	for _, version := range []string{current, previous} {
		if version == "" {
			continue
		}
		// Before the assistant was part of a-nas, a release depended on its
		// runtime through a-nas-assistant-trial.
		for _, name := range []string{"a-nas", "a-nas-assistant-trial"} {
			output, err := s.Commands.Run(ctx, "apt-cache", "depends", "--no-recommends", "--no-suggests",
				"--no-conflicts", "--no-breaks", "--no-replaces", "--no-enhances", name+"="+version)
			if err != nil {
				if name == "a-nas" {
					return // unknown dependencies: remove nothing
				}
				continue
			}
			for line := range strings.Lines(string(output)) {
				if dependency, ok := strings.CutPrefix(strings.TrimSpace(line), "Depends: "); ok {
					needed[strings.Trim(dependency, "<>")] = true
				}
			}
		}
	}
	output, err := s.Commands.Run(ctx, "dpkg-query", append([]string{"--show", "--showformat=${db:Status-Status} ${Package}\n"},
		contentPatterns...)...)
	if err != nil && len(output) == 0 {
		return
	}
	var remove []string
	for line := range strings.Lines(string(output)) {
		status, name, _ := strings.Cut(strings.TrimSpace(line), " ")
		if status == "installed" && name != "" && !needed[name] {
			remove = append(remove, name)
		}
	}
	if len(remove) == 0 {
		return
	}
	// Only when apt would remove these alone.
	simulated, err := s.Commands.Run(ctx, "apt-get", append([]string{"remove", "-s"}, remove...)...)
	if err != nil {
		return
	}
	for line := range strings.Lines(string(simulated)) {
		if name, ok := strings.CutPrefix(line, "Remv "); ok {
			if name, _, _ = strings.Cut(name, " "); !slices.Contains(remove, name) {
				return
			}
		}
	}
	_, _ = s.Commands.Run(ctx, "apt-get", append([]string{"remove", "-y"}, remove...)...)
}
