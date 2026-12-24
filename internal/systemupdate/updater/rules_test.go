package updater

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// The tests in this file each hold checks of the update service that could
// be taken out with every test still passing: the 26 found on 2026-11-30
// among the statements that refuse, and the weightier ones among the 262
// found on 2026-12-01 among all of the module's conditions.

// answer is what a host command says and how it ends.
type answer struct {
	output string
	err    error
}

// answering answers the commands whose line starts with a key of answers,
// and passes every other one on to the fake host. A line is the command's
// base name and its arguments, as the fake hosts record them. Where several
// keys start a line, the longest answers. seen, when set, hears every line
// first.
//
// A command that is answered does not reach the fake host, so the host's
// calls and ran know nothing of it: a test that has to know whether such a
// command ran listens with seen.
type answering struct {
	Commands
	answers map[string]answer
	seen    func(line string)
}

func (h answering) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	line := strings.Join(append([]string{filepath.Base(name)}, args...), " ")
	if h.seen != nil {
		h.seen(line)
	}
	longest, answered := "", false
	for prefix := range h.answers {
		if strings.HasPrefix(line, prefix) && (!answered || len(prefix) > len(longest)) {
			longest, answered = prefix, true
		}
	}
	if answered {
		reply := h.answers[longest]
		return []byte(reply.output), reply.err
	}
	return h.Commands.Run(ctx, name, args...)
}

func (h answering) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	return h.Run(ctx, name, args...)
}

var errExit = errors.New("exit status 1")

// rewriteRelease changes release sequence's file in dir and writes the
// product directory's SHA256SUMS anew, as scripts/build-image.sh signs what
// it publishes: the file still matches its sum.
func rewriteRelease(t *testing.T, dir, sequence string, change func(*release)) {
	t.Helper()
	product := filepath.Join(dir, "product")
	name := filepath.Join(product, releaseFileName(sequence))
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	var r release
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	change(&r)
	if data, err = json.Marshal(r); err != nil {
		t.Fatal(err)
	}
	writeFile(t, name, string(data))
	entries, err := os.ReadDir(product)
	if err != nil {
		t.Fatal(err)
	}
	var sums strings.Builder
	for _, entry := range entries {
		if name := entry.Name(); name != "SHA256SUMS" && name != "SHA256SUMS.gpg" {
			got, err := os.ReadFile(filepath.Join(product, name))
			if err != nil {
				t.Fatal(err)
			}
			fmt.Fprintf(&sums, "%x  %s\n", sha256.Sum256(got), name)
		}
	}
	writeFile(t, filepath.Join(product, "SHA256SUMS"), sums.String())
}

// fromNetwork makes the device download its update files from dir. The
// function it returns lists the requests made so far: each path, followed by
// the Range header when the request carried one.
func fromNetwork(t *testing.T, s *ImageService, dir string) func() []string {
	t.Helper()
	var (
		mu       sync.Mutex
		requests []string
	)
	files := http.FileServer(http.Dir(dir))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, strings.TrimSpace(r.URL.Path+" "+r.Header.Get("Range")))
		mu.Unlock()
		files.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	s.Source, s.Staging = func() (string, error) { return server.URL, nil }, ""
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(requests)
	}
}

// tooFull is a system disk with a byte less free than the margin an update
// leaves: no update fits, whatever the margin is.
func tooFull(string) (int64, error) { return spaceMargin - 1, nil }

// leftAlone fails unless a request left the state as it was and ran no
// command of the host.
func leftAlone(t *testing.T, before, after State, calls []string) {
	t.Helper()
	if !reflect.DeepEqual(before, after) {
		t.Errorf("the state changed:\nbefore: %+v, image %+v\nafter:  %+v, image %+v", before, before.Image, after, after.Image)
	}
	if len(calls) != 0 {
		t.Errorf("commands ran: %v", calls)
	}
}

// The command lines of apt's download, of its plan of one and of an install,
// as the fake host records them, up to the packages.
var (
	aptDownload  = "apt-get " + strings.Join(aptInstall(nil, "--download-only"), " ")
	aptPlan      = "apt-get " + strings.Join(aptInstall(nil, "--print-uris", "-qq"), " ")
	aptReinstall = "apt-get " + strings.Join(aptInstall(nil, "--reinstall"), " ")
)

// networkPackage is what apt's plan lists for a version it has to download.
const networkPackage = "'https://example.invalid/a-nas_2_amd64.deb' a-nas_2_amd64.deb 45000000 SHA256:00\n"

func gone(t *testing.T, name string) {
	t.Helper()
	if _, err := os.Lstat(name); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s is there: %v", name, err)
	}
}

func TestPackageTickRecoversWhenNoNewVersionIsAvailable(t *testing.T) {
	host := newFakeHost()
	host.versions = []string{"1"}
	host.updateErr = errExit
	s, now := newService(t, host)
	before := run(t, s, RequestCheck)
	if before.Phase != PhaseCheckFailed || before.Problem == nil || before.Problem.Code != ProblemUnreachable {
		t.Fatalf("failed check = %+v", before)
	}

	host.updateErr = nil
	*now = now.Add(time.Hour)
	assertCheckRecovered(t, run(t, s, RequestTick), *now, "1")
}

func TestImageTickRecoversWhenNoNewVersionIsAvailable(t *testing.T) {
	s, host := newImageService(t)
	s.FreeBytes = func(string) (int64, error) { return 1 << 40, nil }
	now := s.Now()
	s.Now = func() time.Time { return now }
	publish(t, s.Staging, "1001", "1.0.1", "1001", nil)
	host.badSignature = true
	before := runImage(t, s, RequestCheck, "owner")
	if before.Phase != PhaseCheckFailed || before.Problem == nil || before.Problem.Code != ProblemSignature {
		t.Fatalf("failed check = %+v", before)
	}

	host.badSignature = false
	now = now.Add(time.Hour)
	// The push was copied during the failed check. With no new files and
	// less than a day elapsed, only the recorded failure can prompt a retry.
	assertCheckRecovered(t, runImage(t, s, RequestTick, ""), now, "1.0.1")
}

func assertCheckRecovered(t *testing.T, state State, now time.Time, current string) {
	t.Helper()
	if state.Phase != PhaseUpToDate || state.Current != current || state.Candidate != "" ||
		state.Problem != nil || state.LastCheckProblem != nil || !state.CheckedAt.Equal(now) {
		t.Fatalf("recovered check = %+v, want up to date at %v with no current problem", state, now)
	}
	if len(state.Records) != 1 || state.Records[0].Kind != RecordCheckFailed {
		t.Fatalf("earlier failure was not kept in the history: %+v", state.Records)
	}
}

func TestImageTickChecksAfterADayAndHonorsAutomaticDownload(t *testing.T) {
	for _, tc := range []struct {
		name string
		auto bool
	}{
		{name: "download on", auto: true},
		{name: "download off", auto: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := newImageService(t)
			s.FreeBytes = func(string) (int64, error) { return 1 << 40, nil }
			checked := s.Now()
			now := checked
			s.Now = func() time.Time { return now }
			settings := DefaultSettings()
			settings.AutoDownload = tc.auto
			if err := s.Store.SaveSettings(settings); err != nil {
				t.Fatal(err)
			}
			published := t.TempDir()
			publish(t, published, "1001", "1.0.1", "1001", nil)
			requests := fromNetwork(t, s, published)
			if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseUpToDate || !state.CheckedAt.Equal(checked) {
				t.Fatalf("initial check = %+v", state)
			}

			publish(t, published, "1002", "1.0.2", "1001", nil)
			n := len(requests())
			now = checked.Add(23 * time.Hour)
			if state := runImage(t, s, RequestTick, ""); !state.CheckedAt.Equal(checked) || len(requests()) != n {
				t.Fatalf("checked again within a day: state %+v, requests %v", state, requests()[n:])
			}
			now = checked.Add(24 * time.Hour)
			state := runImage(t, s, RequestTick, "")
			if !state.CheckedAt.Equal(now) || state.Candidate != "1.0.2" {
				t.Fatalf("daily check did not find the new version: %+v", state)
			}
			product := filepath.Join(s.Updates, "product", productFile("1002"))
			if tc.auto {
				got, err := os.ReadFile(product)
				if state.Phase != PhaseReady || state.DownloadedBytes == 0 || string(got) != "product 1002" || err != nil {
					t.Fatalf("automatic download: state %+v, product %q, error %v", state, got, err)
				}
			} else {
				if state.Phase != PhaseAvailable || state.DownloadedBytes != 0 {
					t.Fatalf("download disabled but candidate was not left available: %+v", state)
				}
				gone(t, product)
			}
		})
	}
}

// --- The image device.

func TestImagePushTheSystemDiskHasNoRoomForIsNotTaken(t *testing.T) {
	s, _ := newImageService(t)
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	s.FreeBytes = func(path string) (int64, error) {
		if path != filepath.Dir(s.Updates) {
			t.Errorf("checked space on %s, want the file system holding %s", path, s.Updates)
		}
		return tooFull(path)
	}
	state := runImage(t, s, RequestCheck, "owner")
	if state.Phase != PhaseCheckFailed || state.Problem == nil || state.Problem.Code != ProblemDiskSpace || state.Candidate != "" {
		t.Fatalf("state = %+v, want the push held for space", state)
	}
	gone(t, filepath.Join(s.Updates, "product", productFile("1002")))
}

// The list is checked where it was downloaded to, before it takes the place
// of the one the device has: a later run reads only a list the key accepted.
func TestImageDownloadedListTheKeyRefusesDoesNotReplaceTheOneTheDeviceHas(t *testing.T) {
	s, host := newImageService(t)
	published := t.TempDir()
	publish(t, published, "1002", "1.0.2", "1001", nil)
	fromNetwork(t, s, published)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseAvailable {
		t.Fatalf("check: %+v", state)
	}
	list := filepath.Join(s.Updates, "product", "SHA256SUMS")
	accepted, err := os.ReadFile(list)
	if err != nil {
		t.Fatal(err)
	}
	// The source now has another list, which the key refuses.
	publish(t, published, "1003", "1.0.3", "1001", nil)
	host.badSignature = true
	state := runImage(t, s, RequestCheck, "owner")
	if state.Phase != PhaseCheckFailed || state.Problem == nil || state.Problem.Code != ProblemSignature {
		t.Fatalf("state = %+v, want the signature refused", state)
	}
	if kept, err := os.ReadFile(list); err != nil || string(kept) != string(accepted) {
		t.Fatalf("the list the key refused replaced the one it had accepted (%v):\n%s", err, kept)
	}
}

// Several refusals of a release file share the problem's code, so the detail
// is checked too: without the check each of these files fails later, for
// another reason, or is taken.
func TestImageReleaseFileThatNamesNoReleaseOrAnotherArchitectureIsRefused(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*release)
		detail string
	}{
		{"another sequence than its name", func(r *release) { r.Sequence = "1009" }, "names no release"},
		{"no version", func(r *release) { r.Version = "" }, "names no release"},
		{"no base", func(r *release) { r.Base = "" }, "names no release"},
		{"another architecture", func(r *release) { r.Architecture = "riscv64" }, "is for riscv64, not " + systemdArchitecture()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := newImageService(t)
			publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
			rewriteRelease(t, s.Staging, "1002", tc.change)
			state := runImage(t, s, RequestCheck, "owner")
			if state.Phase != PhaseCheckFailed || state.Problem == nil || state.Problem.Code != ProblemStaging ||
				!strings.Contains(state.Problem.Detail, tc.detail) || state.Candidate != "" {
				t.Fatalf("state = %+v, problem = %+v; want the release file refused: %s", state, state.Problem, tc.detail)
			}
		})
	}
}

// A release file that does not list a file it needs is refused at the check.
// Without that, a push is blamed for lacking the file, and a download offers
// an install that cannot place it.
func TestImageReleaseFileThatDoesNotListAFileItNeedsIsRefused(t *testing.T) {
	for _, tc := range []struct {
		name    string
		network bool
	}{{"pushed", false}, {"downloaded", true}} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := newImageService(t)
			published := s.Staging
			if tc.network {
				published = t.TempDir()
				fromNetwork(t, s, published)
			}
			publish(t, published, "1002", "1.0.2", "1001", nil)
			rewriteRelease(t, published, "1002", func(r *release) { delete(r.Files, r.productPath()) })
			state := runImage(t, s, RequestCheck, "owner")
			want := releaseFileName("1002") + " does not list product/" + productFile("1002")
			if state.Phase != PhaseCheckFailed || state.Problem == nil || state.Problem.Code != ProblemStaging ||
				state.Problem.Detail != want || state.Candidate != "" {
				t.Fatalf("state = %+v, problem = %+v; want %q", state, state.Problem, want)
			}
		})
	}
}

func TestImageDiskSpaceStopsADownload(t *testing.T) {
	s, _ := newImageService(t)
	published := t.TempDir()
	publish(t, published, "1002", "1.0.2", "1001", nil)
	fromNetwork(t, s, published)
	s.FreeBytes = tooFull
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseAvailable {
		t.Fatalf("check: %+v", state)
	}
	state := runImage(t, s, RequestDownload, "owner")
	if state.Phase != PhaseAvailable || state.Problem == nil || state.Problem.Code != ProblemDiskSpace {
		t.Fatalf("state = %+v, want the download held for space", state)
	}
	gone(t, filepath.Join(s.Updates, "product", productFile("1002")))
	gone(t, filepath.Join(s.Updates, "product", productFile("1002")+".partial"))
}

// A source that ends a file before its size leaves the part for the next
// try, and says how far it came. Without that check the part would be taken
// for the file, fail its sum and be discarded.
func TestImageDownloadTheSourceEndsEarlyKeepsItsPartForTheNextTry(t *testing.T) {
	s, _ := newImageService(t)
	published := t.TempDir()
	publish(t, published, "1002", "1.0.2", "1001", nil)
	requests := fromNetwork(t, s, published)
	runImage(t, s, RequestCheck, "owner")
	source := filepath.Join(published, "product", productFile("1002"))
	target := filepath.Join(s.Updates, "product", productFile("1002"))
	writeFile(t, source, "prod")
	state := runImage(t, s, RequestDownload, "owner")
	if state.Phase != PhaseAvailable || state.Problem == nil || state.Problem.Code != ProblemDownload ||
		!strings.Contains(state.Problem.Detail, "got 4 of 12 bytes") {
		t.Fatalf("state = %+v, problem = %+v; want a download that ended early", state, state.Problem)
	}
	gone(t, target)
	if part, err := os.ReadFile(target + ".partial"); err != nil || string(part) != "prod" {
		t.Fatalf("the part downloaded = %q, %v; want it kept", part, err)
	}
	// The source has the whole file again: the download goes on from the
	// part, asking only for the bytes after it. Downloading the whole file
	// again would end with the same bytes on the disk.
	writeFile(t, source, "product 1002")
	if state = runImage(t, s, RequestDownload, "owner"); state.Phase != PhaseReady || state.Problem != nil {
		t.Fatalf("the next try = %+v", state)
	}
	if got, _ := os.ReadFile(target); string(got) != "product 1002" {
		t.Fatalf("the download holds %q", got)
	}
	if asked, want := requests(), "/product/"+productFile("1002")+" bytes=4-"; asked[len(asked)-1] != want {
		t.Fatalf("the next try asked for %q, want %q", asked, want)
	}
}

// A file stops at its size, not at the megabyte a signed list may take.
func TestImageDownloadTakesAFileLargerThanASignedListMayBe(t *testing.T) {
	s, _ := newImageService(t)
	published := t.TempDir()
	// publish keeps a product that is there: one of a megabyte and a half.
	large := strings.Repeat("0123456789abcdef", 3<<15)
	writeFile(t, filepath.Join(published, "product", productFile("1002")), large)
	publish(t, published, "1002", "1.0.2", "1001", nil)
	fromNetwork(t, s, published)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseAvailable || state.DownloadBytes != int64(len(large)) {
		t.Fatalf("check: %+v", state)
	}
	state := runImage(t, s, RequestDownload, "owner")
	if state.Phase != PhaseReady || state.Problem != nil || state.DownloadedBytes != int64(len(large)) {
		t.Fatalf("state = %+v, problem = %+v; want the whole product downloaded", state, state.Problem)
	}
	if got, err := os.ReadFile(filepath.Join(s.Updates, "product", productFile("1002"))); err != nil || string(got) != large {
		t.Fatalf("the download holds %d bytes, %v; want %d", len(got), err, len(large))
	}
}

// The signed list is checked again before a download and before an install:
// one the key refuses by then stops either, with its reason.
func TestImageDownloadChecksTheSignedListAgain(t *testing.T) {
	s, host := newImageService(t)
	published := t.TempDir()
	publish(t, published, "1002", "1.0.2", "1001", nil)
	fromNetwork(t, s, published)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseAvailable {
		t.Fatalf("check: %+v", state)
	}
	host.badSignature = true
	state := runImage(t, s, RequestDownload, "owner")
	if state.Phase != PhaseAvailable || state.Problem == nil || state.Problem.Code != ProblemSignature || len(state.Records) != 0 {
		t.Fatalf("state = %+v, problem = %+v; want the download stopped for the signature", state, state.Problem)
	}
	gone(t, filepath.Join(s.Updates, "product", productFile("1002")))
}

func TestImageInstallChecksTheSignedListAgain(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	host.badSignature = true
	state := runImage(t, s, RequestInstall, "owner")
	// A release file that does not match the list has the same code: the
	// detail is what systemd-pull said of the list.
	if state.Phase != PhaseReady || state.Problem == nil || state.Problem.Code != ProblemSignature ||
		!strings.Contains(state.Problem.Detail, "Signature verification failed") || state.Current != "1.0.1" || len(state.Records) != 0 {
		t.Fatalf("state = %+v, problem = %+v; want the install stopped for the signature", state, state.Problem)
	}
	gone(t, filepath.Join(s.Sysext, productFile("1002")))
	if host.ran("preinst") {
		t.Fatalf("the install went on: %v", host.calls)
	}
}

// The release file an install reads is the one the check offered: one that
// names another version by then, under a list the key accepts, is not
// installed.
func TestImageReleaseFileChangedSinceTheCheckIsNotInstalled(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady || state.Candidate != "1.0.2" {
		t.Fatalf("check: %+v", state)
	}
	rewriteRelease(t, s.Updates, "1002", func(r *release) { r.Version = "1.0.9" })
	state := runImage(t, s, RequestInstall, "owner")
	if state.Phase != PhaseReady || state.Problem == nil || state.Problem.Code != ProblemStaging ||
		state.Problem.Detail != "the release file changed since the check" || state.Current != "1.0.1" || len(state.Records) != 0 {
		t.Fatalf("state = %+v, problem = %+v; want the install stopped for the changed release file", state, state.Problem)
	}
	gone(t, filepath.Join(s.Sysext, productFile("1002")))
	if host.ran("preinst") {
		t.Fatalf("the install went on: %v", host.calls)
	}
}

func TestImageDiskSpaceStopsAnInstall(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", map[string]string{"model": "1002"})
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	s.FreeBytes = tooFull
	state := runImage(t, s, RequestInstall, "owner")
	if state.Phase != PhaseReady || state.Problem == nil || state.Problem.Code != ProblemDiskSpace ||
		state.Current != "1.0.1" || state.Target != "" || len(state.Records) != 0 {
		t.Fatalf("state = %+v, want the install held for space", state)
	}
	gone(t, filepath.Join(s.Sysext, productFile("1002")))
	gone(t, filepath.Join(s.Extensions, contentFile("model", "1002")))
	if host.ran("preinst") {
		t.Fatalf("the install went on without room: %v", host.calls)
	}
}

// notInstalledImage checks that an install stopped before it changed what
// runs: product 1001 is still linked and merged, and 1.0.2 is offered again.
func notInstalledImage(t *testing.T, s *ImageService, host *fakeImage, state State, detail string) {
	t.Helper()
	if state.Phase != PhaseReady || state.Problem == nil || state.Problem.Code != ProblemInstall ||
		!strings.Contains(state.Problem.Detail, detail) {
		t.Fatalf("state = %+v, problem = %+v; want the install stopped: %s", state, state.Problem, detail)
	}
	if state.Current != "1.0.1" || state.Target != "" || slices.Contains(state.Rejected, state.Candidate) ||
		len(state.Records) == 0 || state.Records[0].Kind != RecordFailed {
		t.Fatalf("state = %+v, want still on 1.0.1 with the install recorded as not done", state)
	}
	if got := linked(t, filepath.Join(s.Extensions, "a-nas-product.raw")); got != productFile("1001") || host.merged != "1001" {
		t.Fatalf("the product link points at %s and %s is merged", got, host.merged)
	}
	if host.ran("postinst") || host.ran("systemctl reboot") {
		t.Fatalf("the install went on: %v", host.calls)
	}
}

func TestImageUpdateFileChangedSinceTheCheckIsNotInstalled(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	// The same size, other bytes, where the device installs from.
	writeFile(t, filepath.Join(s.Updates, "product", productFile("1002")), "produkt 1002")
	state := runImage(t, s, RequestInstall, "owner")
	notInstalledImage(t, s, host, state, "does not match the release file")
	gone(t, filepath.Join(s.Sysext, productFile("1002")))
	if host.ran("preinst") {
		t.Fatalf("the databases were copied for a product that was not placed: %v", host.calls)
	}
}

func TestImageInstallStopsWhenTheDatabasesAreNotCopied(t *testing.T) {
	for _, tc := range []struct {
		name    string
		install func(t *testing.T, s *ImageService, host *fakeImage) State
	}{
		{"a product alone", func(t *testing.T, s *ImageService, host *fakeImage) State {
			host.versions["1002"] = "1.0.2"
			publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
			if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
				t.Fatalf("check: %+v", state)
			}
			return runImage(t, s, RequestInstall, "owner")
		}},
		{"a new base", func(t *testing.T, s *ImageService, host *fakeImage) State {
			return installBase(t, s, host, ByAutomatic)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			s.Commands = answering{Commands: host, answers: map[string]answer{
				"preinst upgrade": {"cp: error writing '/var/backups/a-nas': No space left on device\n", errExit},
			}}
			state := tc.install(t, s, host)
			notInstalledImage(t, s, host, state, "copy the databases: cp: error writing")
			if host.ran("systemd-sysupdate") {
				t.Fatalf("a base was written without a copy of the databases: %v", host.calls)
			}
		})
	}
}

// A base that waits for its restart is left as it is by what comes in
// meanwhile, and the service acts on a request only in the state that has
// something for it. The Product Service refuses these requests first
// (actionReady); the service, which runs as root, does not rely on that.
func TestImageRequestTheStateHasNothingForChangesNothing(t *testing.T) {
	// pushed: release 1002 is ready to install from a push.
	pushed := func(t *testing.T, s *ImageService, host *fakeImage) {
		host.versions["1002"] = "1.0.2"
		publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
		if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
			t.Fatalf("check: %+v", state)
		}
	}
	// waiting: 1.0.2 is installed over 1.0.1, and base 1003 is written and
	// waits for its restart.
	waiting := func(t *testing.T, s *ImageService, host *fakeImage) {
		pushed(t, s, host)
		if state := runImage(t, s, RequestInstall, "owner"); state.Previous != "1.0.1" {
			t.Fatalf("install: %+v", state)
		}
		if state := installBase(t, s, host, "owner"); state.Phase != PhaseRestartPending {
			t.Fatalf("the new base: %+v", state)
		}
	}
	for _, tc := range []struct {
		name    string
		arrange func(t *testing.T, s *ImageService, host *fakeImage)
		request string
	}{
		{"a restart when no base waits for one", pushed, RequestRestart},
		{"a download on a device that takes pushes", pushed, RequestDownload},
		{"an install of a release that is not downloaded", func(t *testing.T, s *ImageService, _ *fakeImage) {
			published := t.TempDir()
			publish(t, published, "1002", "1.0.2", "1001", nil)
			fromNetwork(t, s, published)
			if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseAvailable {
				t.Fatalf("check: %+v", state)
			}
		}, RequestInstall},
		{"a download of a release that is downloaded", func(t *testing.T, s *ImageService, _ *fakeImage) {
			published := t.TempDir()
			publish(t, published, "1002", "1.0.2", "1001", nil)
			fromNetwork(t, s, published)
			runImage(t, s, RequestCheck, "owner")
			if state := runImage(t, s, RequestDownload, "owner"); state.Phase != PhaseReady {
				t.Fatalf("download: %+v", state)
			}
		}, RequestDownload},
		{"a check while a base waits for its restart", waiting, RequestCheck},
		{"going back while a base waits for its restart", waiting, RequestRevert},
		// A push that comes in meanwhile is not taken. One that fits would
		// be copied without a change to the state; one the disk has no room
		// for would leave a failed check in place of the restart that waits.
		{"a tick with a push that fits while a base waits for its restart", func(t *testing.T, s *ImageService, host *fakeImage) {
			waiting(t, s, host)
			publish(t, s.Staging, "1004", "1.0.4", "1003", nil)
		}, RequestTick},
		{"a tick with a push the disk has no room for while a base waits for its restart", func(t *testing.T, s *ImageService, host *fakeImage) {
			waiting(t, s, host)
			publish(t, s.Staging, "1004", "1.0.4", "1003", nil)
			s.FreeBytes = tooFull
		}, RequestTick},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			tc.arrange(t, s, host)
			before, err := s.Store.Load()
			if err != nil {
				t.Fatal(err)
			}
			host.calls = nil
			after := runImage(t, s, tc.request, "owner")
			leftAlone(t, before, after, host.calls)
			// Release 1004 is the push of the last two cases: none of its
			// files is among the device's update files.
			gone(t, filepath.Join(s.Updates, "product", releaseFileName("1004")))
			gone(t, filepath.Join(s.Updates, "product", productFile("1004")))
		})
	}
}

// A product whose switch fails, here in its postinst, is gone back from even
// though the boot health check would pass.
func TestImageProductWhoseSwitchFailsGoesBack(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	// postinst is told the version it leaves: 1.0.1 on the way to the new
	// product, which fails; 1.0.2 on the way back.
	s.Commands = answering{Commands: host, answers: map[string]answer{
		"postinst configure 1.0.1": {"Job for anas-api.service failed.\n", errExit},
	}}
	state := runImage(t, s, RequestInstall, "owner")
	if state.Phase != PhaseRolledBack || state.Current != "1.0.1" || !slices.Contains(state.Rejected, "1.0.2") {
		t.Fatalf("state = %+v, want back on 1.0.1 and 1.0.2 not offered again", state)
	}
	if state.Problem == nil || state.Problem.Code != ProblemInstall || !strings.Contains(state.Problem.Detail, "postinst: Job for anas-api.service failed.") ||
		state.Records[0].Kind != RecordRolledBack {
		t.Fatalf("problem = %+v, records = %+v", state.Problem, state.Records)
	}
	if got := linked(t, filepath.Join(s.Extensions, "a-nas-product.raw")); got != productFile("1001") || host.merged != "1001" {
		t.Fatalf("the product link points at %s and %s is merged", got, host.merged)
	}
	if got := linked(t, filepath.Join(s.Products, "1001")); got != productFile("1001") {
		t.Fatalf("base 1001 starts %s", got)
	}
	if !host.ran("postinst configure 1.0.2") {
		t.Fatalf("the product before was not configured again: %v", host.calls)
	}
}

// A base systemd-sysupdate did not write whole does not wait for a restart,
// which an automatic install would carry out at once.
func TestImageBaseThatWasNotWrittenDoesNotWaitForARestart(t *testing.T) {
	for _, tc := range []struct {
		name string
		// earlier: a UKI of the base is on the ESP from a try before.
		earlier bool
		answer  answer
	}{
		{"systemd-sysupdate failed", true, answer{"Failed to acquire partition: No space left on device\n", errExit}},
		// The UKI is written last: without it, systemd-boot starts what runs.
		{"systemd-sysupdate left no UKI", false, answer{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			if tc.earlier {
				writeFile(t, filepath.Join(s.ESP, "EFI", "Linux", "a-nas_1003+3-0.efi"), "uki")
			}
			s.Commands = answering{Commands: host, answers: map[string]answer{"systemd-sysupdate update 1003": tc.answer}}
			state := installBase(t, s, host, ByAutomatic)
			notInstalledImage(t, s, host, state, "systemd-sysupdate: "+strings.TrimSpace(tc.answer.output))
		})
	}
}

// A run that finds an install in progress and no product merged, as after a
// power cut during the switch, puts the product before back; it does not
// offer the install again as one that changed nothing.
func TestImageInstallCutOffWithNoProductMergedGoesBack(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	state := runImage(t, s, RequestCheck, "owner")
	if state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	state.Phase, state.Target, state.From, state.By = PhaseInstalling, "1.0.2", "1.0.1", "owner"
	state.Image.TargetProduct, state.Image.TargetBase, state.Image.FromBase = "1002", "1001", "1001"
	if err := s.Store.Save(state); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(s.ProductRelease); err != nil {
		t.Fatal(err)
	}
	host.merged, host.calls = "", nil
	state = runImage(t, s, RequestBoot, "")
	if state.Phase != PhaseRolledBack || state.Current != "1.0.1" || !slices.Contains(state.Rejected, "1.0.2") {
		t.Fatalf("state = %+v, want back on 1.0.1 and 1.0.2 not offered again", state)
	}
	if record := state.Records[0]; record.Kind != RecordRolledBack || record.Problem == nil || record.Problem.Code != ProblemNotInstalled {
		t.Fatalf("record = %+v, want the rollback from a device with no product", record)
	}
	if got := linked(t, filepath.Join(s.Extensions, "a-nas-product.raw")); got != productFile("1001") || host.merged != "1001" {
		t.Fatalf("the product link points at %s and %q is merged", got, host.merged)
	}
}

// revertRefused fails unless the page shows that the owner's revert did not
// start, once: as the failed check on top and in the records.
func revertRefused(t *testing.T, state State, detail string) {
	t.Helper()
	want := Problem{Code: ProblemCandidate, Detail: "cannot start the revert: " + detail}
	if state.Phase != PhaseCheckFailed || state.Problem == nil || *state.Problem != want {
		t.Fatalf("phase %s, problem %+v; want check-failed with %+v", state.Phase, state.Problem, want)
	}
	if len(state.Records) != 2 || state.Records[1].Kind != RecordUpdated || state.Records[0].Kind != RecordCheckFailed ||
		state.Records[0].By != "owner" || state.Records[0].Problem == nil || *state.Records[0].Problem != want {
		t.Fatalf("records = %+v, want one failed check by owner after the install", state.Records)
	}
}

// "Back to the version before" switches nothing and runs no command once
// what it goes back to is gone: the product's file, or the other base, which
// the write of a newer base replaces (docs/specs/system-update.md, 保留).
// The state no longer names a version before, so the page stops offering to
// go back, and the administrator who asked sees a failed check.
func TestImageRevertWithoutTheProductBeforeIsAFailedCheck(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	runImage(t, s, RequestCheck, "owner")
	if state := runImage(t, s, RequestInstall, "owner"); state.Previous != "1.0.1" {
		t.Fatalf("install: %+v", state)
	}
	if err := os.Remove(filepath.Join(s.Sysext, productFile("1001"))); err != nil {
		t.Fatal(err)
	}
	host.calls = nil
	state := runImage(t, s, RequestRevert, "owner")
	if state.Current != "1.0.2" || state.Previous != "" || len(state.Rejected) != 0 {
		t.Fatalf("state = %+v, want still on 1.0.2 with no version to go back to", state)
	}
	revertRefused(t, state, "1.0.1 is no longer on this device")
	if got := linked(t, filepath.Join(s.Extensions, "a-nas-product.raw")); got != productFile("1002") || len(host.calls) != 0 {
		t.Fatalf("the product link points at %s; calls = %v", got, host.calls)
	}
}

func TestImageRevertWithoutTheBaseBeforeIsAFailedCheck(t *testing.T) {
	s, host := newImageService(t)
	installBase(t, s, host, "owner")
	runImage(t, s, RequestRestart, "owner")
	host.boot("1003")
	if state := runImage(t, s, RequestTick, ""); state.Current != "1.0.3" || state.Previous != "1.0.1" || state.Image.PreviousBase != "1001" {
		t.Fatalf("after the restart: %+v %+v", state, state.Image)
	}
	uki := filepath.Join(s.ESP, "EFI", "Linux")
	if err := os.Remove(filepath.Join(uki, "a-nas_1001.efi")); err != nil {
		t.Fatal(err)
	}
	host.calls = nil
	state := runImage(t, s, RequestRevert, "owner")
	if state.Current != "1.0.3" || state.Previous != "" || state.Reverting {
		t.Fatalf("state = %+v, want still on 1.0.3 with no version to go back to", state)
	}
	revertRefused(t, state, "1.0.1 is no longer on this device")
	// The base that runs keeps its tries: it is the only one left to start.
	if _, err := os.Stat(filepath.Join(uki, "a-nas_1003+3-0.efi")); err != nil || len(host.calls) != 0 {
		t.Fatalf("the running base was marked as failed (%v); calls = %v", err, host.calls)
	}
}

// installed1002 is a device that installed product 1002 over 1001, which
// "back to the version before" goes back to.
func installed1002(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	runImage(t, s, RequestCheck, "owner")
	if state := runImage(t, s, RequestInstall, "owner"); state.Phase != PhaseUpToDate || state.Previous != "1.0.1" {
		t.Fatalf("install: %+v", state)
	}
	return s, host
}

// runs1002 fails unless product 1002 is the one linked and merged.
func runs1002(t *testing.T, s *ImageService, host *fakeImage) {
	t.Helper()
	if got := linked(t, filepath.Join(s.Extensions, "a-nas-product.raw")); got != productFile("1002") || host.merged != "1002" {
		t.Fatalf("the product link points at %s and %s is merged, want 1002", got, host.merged)
	}
}

// A power cut after the switch back failed, and before the product that ran
// was put back, leaves the reason in the state: the next run puts that
// product back and does not try the one before again.
//
// This test stands before the next one on purpose. Without the check it
// holds (reverting, "The switch back failed before"), the next test never
// returns, and the package ends in go test's timeout: this one has failed by
// then and says why.
func TestImageNextRunFinishesARevertWhoseSwitchFailedBeforeACut(t *testing.T) {
	s, host := installed1002(t)
	state, err := s.Store.Load()
	if err != nil {
		t.Fatal(err)
	}
	state.Phase, state.Reverting, state.Target, state.From, state.By = PhaseRollingBack, true, "1.0.1", "1.0.2", "owner"
	state.Problem = &Problem{Code: ProblemCheck, Detail: "FAIL anas-api.service is failed"}
	state.Image.TargetProduct, state.Image.TargetBase, state.Image.FromBase = "1001", "1001", "1001"
	if err := s.Store.Save(state); err != nil {
		t.Fatal(err)
	}
	// What the cut left merged is the product before.
	if problem := s.useProduct(context.Background(), "1001", "1001", "1.0.2"); problem != nil {
		t.Fatal(problem)
	}
	state = runImage(t, s, RequestTick, "")
	if state.Phase != PhaseUpToDate || state.Current != "1.0.2" || state.Reverting || state.Target != "" {
		t.Fatalf("state = %+v, want back on 1.0.2", state)
	}
	if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "1.0.1" || record.Problem == nil || record.Problem.Code != ProblemCheck {
		t.Fatalf("record = %+v, want going back to 1.0.1 recorded as not done, with its reason", record)
	}
	runs1002(t, s, host)
}

// Going back to a product that fails its check puts back the one that ran;
// when that one fails its check too, the page says going back went wrong
// (docs/specs/system-update.md, 回到上一版本).
func TestImageRevertWhoseProductFailsItsCheckPutsBackWhatRan(t *testing.T) {
	for _, tc := range []struct {
		name    string
		failing []string
		phase   Phase
		code    string
	}{
		{"the product before fails its check", []string{"1001"}, PhaseUpToDate, ProblemCheck},
		{"the product that ran fails its check too", []string{"1001", "1002"}, PhaseRolledBack, ProblemRollback},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := installed1002(t)
			for _, sequence := range tc.failing {
				host.failing[sequence] = true
			}
			state := runImage(t, s, RequestRevert, "owner")
			if state.Phase != tc.phase || state.Current != "1.0.2" || state.Reverting || state.Problem == nil || state.Problem.Code != tc.code ||
				slices.Contains(state.Rejected, "1.0.2") {
				t.Fatalf("state = %+v, problem = %+v; want still on 1.0.2, %s with %s", state, state.Problem, tc.phase, tc.code)
			}
			if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "1.0.1" || record.From != "1.0.2" {
				t.Fatalf("record = %+v, want going back to 1.0.1 recorded as not done", record)
			}
			runs1002(t, s, host)
		})
	}
}

func TestImageRevertStopsWhenTheDatabasesAreNotCopied(t *testing.T) {
	s, host := installed1002(t)
	// preinst is told the version it leaves.
	s.Commands = answering{Commands: host, answers: map[string]answer{
		"preinst upgrade 1.0.2": {"cp: error writing '/var/backups/a-nas': No space left on device\n", errExit},
	}}
	host.calls = nil
	state := runImage(t, s, RequestRevert, "owner")
	if state.Phase != PhaseUpToDate || state.Current != "1.0.2" || state.Previous != "1.0.1" || state.Reverting ||
		state.Problem == nil || state.Problem.Code != ProblemInstall || !strings.Contains(state.Problem.Detail, "copy the databases: cp: error writing") {
		t.Fatalf("state = %+v, problem = %+v; want still on 1.0.2 with the copy's problem", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "1.0.1" {
		t.Fatalf("record = %+v, want going back to 1.0.1 recorded as not done", record)
	}
	runs1002(t, s, host)
	if host.ran("systemd-sysext") || host.ran("postinst") {
		t.Fatalf("the product was switched without a copy of the databases: %v", host.calls)
	}
}

// A rollback that cannot switch back to the product before is recorded as
// one that failed, whatever the boot health check says afterwards.
func TestImageRollbackThatCannotSwitchBackIsRecordedAsFailed(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	host.failing["1002"] = true
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	if state := runImage(t, s, RequestCheck, "owner"); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	// postinst is told the version it leaves: 1.0.2 on the way back.
	s.Commands = answering{Commands: host, answers: map[string]answer{
		"postinst configure 1.0.2": {"Job for anas-photos.service failed.\n", errExit},
	}}
	state := runImage(t, s, RequestInstall, "owner")
	if state.Phase != PhaseRolledBack || state.Problem == nil || state.Problem.Code != ProblemRollback ||
		!strings.Contains(state.Problem.Detail, "anas-api.service") || !strings.Contains(state.Problem.Detail, "postinst: Job for anas-photos.service failed.") {
		t.Fatalf("state = %+v, problem = %+v; want a rollback that failed, with both reasons", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "1.0.2" || !slices.Contains(state.Rejected, "1.0.2") {
		t.Fatalf("record = %+v, rejected = %v", record, state.Rejected)
	}
}

// An install the power cut off has not looked for the copy of the databases
// yet: the run that goes back finds the copy made for it, and puts it back
// when the product before needs it to pass its check.
func TestImageInstallCutOffPutsBackTheDatabasesTheProductBeforeNeeds(t *testing.T) {
	s, host := newImageService(t)
	host.versions["1002"] = "1.0.2"
	publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
	state := runImage(t, s, RequestCheck, "owner")
	if state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	state.Phase, state.Target, state.From, state.By, state.StartedAt = PhaseInstalling, "1.0.2", "1.0.1", "owner", s.now()
	state.Image.TargetProduct, state.Image.TargetBase, state.Image.FromBase = "1002", "1001", "1001"
	if err := s.Store.Save(state); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(s.ProductRelease); err != nil {
		t.Fatal(err)
	}
	host.merged = ""
	backup := filepath.Join(s.Backups, "20261117T120000Z-1.0.1")
	writeFile(t, filepath.Join(backup, "system-disk", "control.db"), "the copy")
	// Made as the install began, by the service's clock and not the test's.
	if err := os.Chtimes(backup, s.now(), s.now()); err != nil {
		t.Fatal(err)
	}
	// 1001 fails its check until its databases are back.
	host.failing["1001"] = true
	restored := ""
	s.Commands = answering{Commands: host, seen: func(line string) {
		if strings.HasPrefix(line, "sh -c") {
			host.failing["1001"], restored = false, line
		}
	}}
	state = runImage(t, s, RequestBoot, "")
	if state.Phase != PhaseRolledBack || state.Current != "1.0.1" || state.Records[0].Kind != RecordRolledBack {
		t.Fatalf("state = %+v, records = %+v; want back on 1.0.1 with its databases", state, state.Records)
	}
	if !strings.HasSuffix(restored, " restore 20261117T120000Z-1.0.1") {
		t.Fatalf("restored with %q, want the copy made for this install", restored)
	}
}

// --- The device installed with apt.

func TestDiskSpaceStopsAnInstall(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	if state := run(t, service, RequestCheck); state.Phase != PhaseReady {
		t.Fatalf("check: %+v", state)
	}
	service.FreeBytes = tooFull
	host.calls = nil
	state := run(t, service, RequestInstall)
	if state.Phase != PhaseReady || state.Candidate != "2" || state.Problem == nil || state.Problem.Code != ProblemDiskSpace ||
		state.Target != "" || len(state.Records) != 0 {
		t.Fatalf("state = %+v, want the install held for space", state)
	}
	// apt only plans, to name the whole shortage.
	if host.installed["a-nas"] != "1" || host.ran(aptReinstall) {
		t.Fatalf("apt ran without room: %v", host.calls)
	}
}

// The page offers to go back from the last check's answer; the source may
// have dropped that version since. Then apt installs nothing, the state no
// longer names a version before, and the page shows a failed check.
func TestRevertToAVersionTheSourceDroppedIsAFailedCheck(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	if state := run(t, service, RequestInstall); state.Previous != "1" {
		t.Fatalf("install: %+v", state)
	}
	host.versions = []string{"2"}
	host.calls = nil
	state := run(t, service, RequestRevert)
	if state.Current != "2" || state.Previous != "" || len(state.Rejected) != 0 {
		t.Fatalf("state = %+v, want still on 2 with no version to go back to", state)
	}
	revertRefused(t, state, "a-nas 1 is no longer in the package source")
	if host.installed["a-nas"] != "2" || host.ran("apt-get install") {
		t.Fatalf("a-nas is %s; calls = %v", host.installed["a-nas"], host.calls)
	}
}

// Restoring stops the services and deletes the databases' journals before it
// copies: with no copy to put back, none of that may happen.
func TestARollbackWithoutACopyOfTheDatabasesStopsNothing(t *testing.T) {
	host := newFakeHost()
	host.checkFails["1"], host.checkFails["2"] = true, true
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	if state.Phase != PhaseRolledBack || state.Problem == nil || state.Problem.Code != ProblemRollback {
		t.Fatalf("state = %+v, want a rollback whose check fails too", state)
	}
	if host.ran("systemctl stop") || host.ran("sh -c") {
		t.Fatalf("the services stopped or the journals went with no copy to put back: %v", host.calls)
	}
	if err := service.restoreDatabases(context.Background(), ""); err == nil {
		t.Fatal("restoring no copy succeeded")
	}
}

// The service acts on a request only in the state that has something for it,
// as the Product Service checks before it asks (actionReady): an install of a
// version that was not downloaded would have apt download it, past the check
// of the disk's space.
func TestRequestTheStateHasNothingForChangesNothing(t *testing.T) {
	for _, tc := range []struct {
		name, uris, request string
		phase               Phase
	}{
		{"an install of a version that is not downloaded", networkPackage, RequestInstall, PhaseAvailable},
		{"a download of a version a push brought", "", RequestDownload, PhaseReady},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.uris = tc.uris
			service, _ := newService(t, host)
			before := run(t, service, RequestCheck)
			if before.Phase != tc.phase || before.Candidate != "2" {
				t.Fatalf("check: %+v", before)
			}
			host.calls = nil
			after := run(t, service, tc.request)
			leftAlone(t, before, after, host.calls)
			if host.installed["a-nas"] != "1" {
				t.Fatalf("a-nas is %s", host.installed["a-nas"])
			}
		})
	}
}

// A rollback is recorded as one that failed when apt cannot install the
// version before again, and when dpkg is left with a package half done: the
// page then says that going back went wrong, not that the device went back.
func TestARollbackThatCannotInstallTheVersionBeforeIsRecordedAsFailed(t *testing.T) {
	host := newFakeHost()
	host.checkFails["2"] = true
	host.brokenInstalls["1"] = true
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	// A version before that fails its check has the same code: the detail
	// names what apt said.
	if state.Phase != PhaseRolledBack || state.Problem == nil || state.Problem.Code != ProblemRollback ||
		!strings.Contains(state.Problem.Detail, "FAIL anas-api.service") || !strings.Contains(state.Problem.Detail, "dpkg returned an error code") {
		t.Fatalf("state = %+v, problem = %+v; want a rollback that failed, with both reasons", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "2" || !slices.Contains(state.Rejected, "2") {
		t.Fatalf("record = %+v, rejected = %v", record, state.Rejected)
	}
}

func TestARollbackThatLeavesDpkgIncompleteIsRecordedAsFailed(t *testing.T) {
	host := newFakeHost()
	host.checkFails["2"] = true
	host.auditOutput = "The following packages are only half configured:\n a-nas-model-v2\n"
	service, _ := newService(t, host)
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	if state.Phase != PhaseRolledBack || state.Current != "1" || host.installed["a-nas"] != "1" || state.Problem == nil ||
		state.Problem.Code != ProblemRollback || !strings.Contains(state.Problem.Detail, "dpkg --audit: The following packages are only half configured") {
		t.Fatalf("state = %+v, problem = %+v; want a rollback that failed for dpkg's audit", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordFailed || record.Version != "2" {
		t.Fatalf("record = %+v, want the rollback recorded as failed", record)
	}
}

// A rollback whose version before fails its check puts back the copy of the
// databases the a-nas package's preinst made for this install, and counts as
// done once the check passes with it. The install here failed in apt, so the
// copy had not been looked for yet. Of what the directory of copies holds,
// only a directory named for the version, made since the install began, is
// that copy.
func TestARollbackPutsBackTheCopyOfTheDatabasesMadeForThisInstall(t *testing.T) {
	host := newFakeHost()
	host.installed["a-nas-docker-policy"] = "1"
	// apt upgraded a dependency of 2, then failed.
	host.onInstall = func(version string) {
		if version == "2" {
			host.installed["a-nas-docker-policy"] = "2"
		}
	}
	host.installFails["2"] = true
	// 1 fails its check until its databases are back.
	host.checkFails["1"] = true
	service, now := newService(t, host)
	restored := ""
	service.Commands = answering{Commands: host, seen: func(line string) {
		if strings.HasPrefix(line, "sh -c") {
			host.checkFails["1"], restored = false, line
		}
	}}
	earlier := now.Add(-time.Hour)
	for name, made := range map[string]time.Time{
		"20261113T110000Z-1": earlier, // the copy of an install before this one
		"20261113T120000Z-1": *now,    // the copy of this install, by the service's clock
		"20261113T130000Z-0": *now,    // the copy of another version
		"20261113T110000Z-7": earlier,
	} {
		directory := filepath.Join(service.Backups, name)
		writeFile(t, filepath.Join(directory, "system-disk", "control.db"), "the copy")
		if err := os.Chtimes(directory, made, made); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(service.Backups, "20261113T140000Z-1"), "a file, not a copy")
	run(t, service, RequestCheck)
	state := run(t, service, RequestInstall)
	if state.Phase != PhaseRolledBack || state.Current != "1" || state.Problem == nil || state.Problem.Code != ProblemInstall {
		t.Fatalf("state = %+v, problem = %+v; want back on 1 after the failed install", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordRolledBack || record.Version != "2" {
		t.Fatalf("record = %+v, want the rollback recorded as done", record)
	}
	if !strings.HasSuffix(restored, " restore 20261113T120000Z-1") {
		t.Fatalf("restored with %q, want the copy made for this install", restored)
	}
	// A copy from before the install began is not this install's.
	if got := service.backupOf("7", *now); got != "" {
		t.Fatalf("the copy of an install of 7 = %q, want none: the only one is an hour older", got)
	}
}

// The services that hold the databases stop before the copies go back: when
// they do not, no journal is deleted and nothing is copied.
func TestRestoringTheDatabasesNeedsTheServicesStopped(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	// Named by the first of the services, so that the test holds when
	// another joins them.
	service.Commands = answering{Commands: host, answers: map[string]answer{
		"systemctl stop anas-api": {"Failed to stop anas-api.service: Transaction is destructive.\n", exitStatus(1)},
	}}
	err := service.restoreDatabases(context.Background(), "20261118T000000Z-1")
	if err == nil || !strings.Contains(err.Error(), "stop the services") || host.ran("sh -c") {
		t.Fatalf("err = %v, calls = %v; want the restore stopped before it changed anything", err, host.calls)
	}
}

// A version apt cannot install, as one whose dependency the source lacks,
// fails the check and is not offered.
func TestAVersionAptCannotInstallFailsTheCheck(t *testing.T) {
	host := newFakeHost()
	service, _ := newService(t, host)
	service.Commands = answering{Commands: host, answers: map[string]answer{
		aptPlan: {"E: Unable to correct problems, you have held broken packages.\n", errExit},
	}}
	state := run(t, service, RequestCheck)
	if state.Phase != PhaseCheckFailed || state.Candidate != "" || state.Problem == nil || state.Problem.Code != ProblemInstall ||
		!strings.Contains(state.Problem.Detail, "apt cannot install a-nas=2 a-nas-host=2: E: Unable to correct problems") {
		t.Fatalf("state = %+v, problem = %+v; want the check failed for what apt said", state, state.Problem)
	}
	if record := state.Records[0]; record.Kind != RecordCheckFailed {
		t.Fatalf("record = %+v", record)
	}
}

// A download apt does not finish, as when a file fails its SHA-256, leaves
// the version to download with what apt said
// (docs/specs/system-update.md, 下载); so does one apt cannot plan.
func TestADownloadAptDoesNotFinishLeavesTheVersionToDownload(t *testing.T) {
	for _, tc := range []struct {
		name, command, output, detail string
	}{
		{"the download fails", aptDownload, "E: Failed to fetch https://example.invalid/a-nas_2_amd64.deb  Hash Sum mismatch\nE: Unable to fetch some archives\n",
			"Hash Sum mismatch"},
		{"apt cannot plan the download", aptPlan, "E: Version '2' for 'a-nas-host' was not found\n",
			"apt cannot install a-nas=2 a-nas-host=2: E: Version '2' for 'a-nas-host' was not found"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.uris = networkPackage
			service, _ := newService(t, host)
			if state := run(t, service, RequestCheck); state.Phase != PhaseAvailable {
				t.Fatalf("check: %+v", state)
			}
			service.Commands = answering{Commands: host, answers: map[string]answer{tc.command: {tc.output, errExit}}}
			state := run(t, service, RequestDownload)
			if state.Phase != PhaseAvailable || state.Candidate != "2" || state.Problem == nil || state.Problem.Code != ProblemDownload ||
				!strings.Contains(state.Problem.Detail, tc.detail) || len(state.Records) != 0 {
				t.Fatalf("state = %+v, problem = %+v; want 2 still to download, with what apt said", state, state.Problem)
			}
		})
	}
}

// Content packages go only when apt says what the versions kept need, and
// only when removing them takes nothing else along.
func TestContentStaysWhenRemovingItIsNotKnownToBeSafe(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		answer        answer
	}{
		{"apt does not say what a version needs", "apt-cache depends", answer{"E: No packages found\n", errExit}},
		{"apt would remove another package with it", "apt-get remove -s", answer{"Remv a-nas-model-v0 [1]\nRemv a-nas [2]\n", nil}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.content = []string{"a-nas-model-v1", "a-nas-model-v2", "a-nas-model-v0"}
			service, _ := newService(t, host)
			service.Commands = answering{Commands: host, answers: map[string]answer{tc.command: tc.answer}}
			run(t, service, RequestCheck)
			if state := run(t, service, RequestInstall); state.Phase != PhaseUpToDate || state.Current != "2" {
				t.Fatalf("install: %+v", state)
			}
			if len(host.removed) != 0 || host.ran("apt-get remove -y") {
				t.Fatalf("removed %v; calls = %v", host.removed, host.calls)
			}
		})
	}
}

// --- The push.

// A push arrives file by file. One whose packages are there before what names
// them is not taken, and removes nothing the local source has.
func TestSyncRefusesAPushWithoutTheDirectoryItCannotLack(t *testing.T) {
	for _, tc := range []struct {
		name               string
		sync               func(staging, local string, room func(int64) error) (SyncResult, error)
		required           string
		index, file, later string
	}{
		{"apt", Sync, "dists", "dists/dev/InRelease", "pool/main/a/a-nas/a-nas_1_amd64.deb", "pool/main/a/a-nas/a-nas_2_amd64.deb"},
		{"image", SyncImage, "product", "product/SHA256SUMS", "os/a-nas_1001.efi", "os/a-nas_1002.efi"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			directory := t.TempDir()
			staging, local := filepath.Join(directory, "staging"), filepath.Join(directory, "local")
			writeFile(t, filepath.Join(staging, tc.index), "signed")
			writeFile(t, filepath.Join(staging, tc.file), "the first push")
			if _, err := tc.sync(staging, local, nil); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{tc.index, tc.file} {
				if err := os.Remove(filepath.Join(staging, name)); err != nil {
					t.Fatal(err)
				}
			}
			writeFile(t, filepath.Join(staging, tc.later), "the second push")
			result, err := tc.sync(staging, local, nil)
			if err == nil || !strings.Contains(err.Error(), "has no "+tc.required+" directory") || result != (SyncResult{}) {
				t.Fatalf("sync = %+v, %v; want the push refused", result, err)
			}
			for name, want := range map[string]bool{tc.index: true, tc.file: true, tc.later: false} {
				if _, err := os.Stat(filepath.Join(local, name)); (err == nil) != want {
					t.Errorf("%s in the local source: %v, want %v", name, err == nil, want)
				}
			}
		})
	}
}

// A file the push no longer has that cannot be removed fails the sync, and
// is not counted as removed. To make it one whatever account the tests run
// as, a directory that holds a file takes its place while the sync runs.
func TestSyncSaysWhenAFileThePushDroppedCannotBeRemoved(t *testing.T) {
	directory := t.TempDir()
	staging, local := filepath.Join(directory, "staging"), filepath.Join(directory, "local")
	dropped := "pool/main/a/a-nas-model-old/a-nas-model-old_1_all.deb"
	writeFile(t, filepath.Join(staging, "dists/dev/InRelease"), "signed 1")
	writeFile(t, filepath.Join(staging, dropped), "model")
	if _, err := Sync(staging, local, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(staging, dropped)); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(staging, "dists/dev/InRelease"), "signed, the second push")
	result, err := Sync(staging, local, func(int64) error {
		if err := os.Remove(filepath.Join(local, dropped)); err != nil {
			t.Error(err)
		}
		writeFile(t, filepath.Join(local, dropped, "in the way"), "kept")
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "remove "+dropped+", which the push no longer has") || result.Removed != 0 {
		t.Fatalf("sync = %+v, %v; want the file that stayed reported", result, err)
	}
}
