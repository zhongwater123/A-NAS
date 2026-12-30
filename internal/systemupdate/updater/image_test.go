package updater

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// fakeImage plays systemd-pull, systemd-sysext, systemd-sysupdate,
// systemctl, the product's maintainer scripts and the boot health check for
// the image service, on a device whose directories are temporary ones.
type fakeImage struct {
	scripted
	service *ImageService
	// failing are the product sequences whose boot health check fails.
	failing      map[string]bool
	base, merged string
	boots        int
	// counted: this boot's UKI had a boot counter, so boot-complete.target
	// is part of it; a boot of a UKI without one never reaches that target.
	counted bool
	// checking: the boot health check of a counted boot still runs.
	checking bool
}

func (h *fakeImage) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	if reply, ok := h.answer(name, args); ok {
		return []byte(reply.output), reply.err
	}
	s := h.service
	switch filepath.Base(name) {
	case "systemd-pull":
		data, err := os.ReadFile(strings.TrimPrefix(args[len(args)-2], "file://"))
		if err != nil {
			return []byte("Failed to retrieve image file."), exitStatus(1)
		}
		return nil, os.WriteFile(args[len(args)-1], data, 0o644)
	case "systemd-sysext":
		target, err := os.Readlink(filepath.Join(s.Extensions, "a-nas-product.raw"))
		if err != nil {
			return []byte("no product"), err
		}
		h.merge(strings.TrimSuffix(strings.TrimPrefix(filepath.Base(target), "a-nas-product_"), ".raw"))
	case "health":
		if args[0] == "assess" && h.failing[h.merged] {
			return []byte("FAIL anas-api.service is failed; see journalctl -u anas-api.service\n" +
				"a-nas-health: this version fails: unit:anas-api.service\n"), exitStatus(1)
		}
	case "systemd-sysupdate":
		return nil, os.WriteFile(h.uki(args[1]+"+3-0"), []byte("uki"), 0o644)
	case "systemctl":
		if args[0] == "is-active" {
			if !h.counted || h.checking {
				return []byte("inactive\n"), exitStatus(3)
			}
			return []byte("active\n"), nil
		}
	}
	return nil, nil
}

func (h *fakeImage) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	return h.Run(ctx, name, args...)
}

// uki is the file of a base's UKI, named with its boot counter.
func (h *fakeImage) uki(name string) string {
	return filepath.Join(h.service.ESP, "EFI", "Linux", "a-nas_"+name+".efi")
}

// versionOf is the Debian version of a release's product.
func versionOf(sequence string) string { return "1.0." + sequence[3:] }

// merge makes product sequence the one the release file names, as
// systemd-sysext does when it merges it.
func (h *fakeImage) merge(sequence string) {
	h.merged = sequence
	release := fmt.Sprintf("ID=debian\nA_NAS_VERSION=%s\nA_NAS_SEQUENCE=%s\n", versionOf(sequence), sequence)
	if err := os.WriteFile(h.service.ProductRelease, []byte(release), 0o644); err != nil {
		panic(err)
	}
}

// boot starts the device on base, as systemd-boot, a-nas-product-select and
// systemd-sysext do: the product linked to that base is merged. A base whose
// boot completes loses its counter, as systemd-bless-boot does.
func (h *fakeImage) boot(base string) {
	h.base = base
	h.boots++
	h.counted = h.service.ukiTries(base) != ukiBlessed
	if !h.checking {
		_ = os.Rename(h.uki(base+"+3-0"), h.uki(base))
	}
	release := "ID=debian\nIMAGE_ID=\"a-nas\"\nIMAGE_VERSION=\"" + base + "\"\n"
	if err := os.WriteFile(h.service.OSRelease, []byte(release), 0o644); err != nil {
		panic(err)
	}
	if target, err := os.Readlink(filepath.Join(h.service.Products, base)); err == nil {
		if err := link(target, filepath.Join(h.service.Extensions, "a-nas-product.raw")); err != nil {
			panic(err)
		}
	}
	if _, err := h.Run(context.Background(), "systemd-sysext", "refresh"); err != nil {
		panic(err)
	}
}

// product is the sequence of the product the device runs, or "mixed" when
// the one merged, the one linked and the one the next boot of the base
// starts are not the same.
func (h *fakeImage) product() string {
	merges, boots := filepath.Join(h.service.Extensions, "a-nas-product.raw"), filepath.Join(h.service.Products, h.base)
	for _, name := range []string{merges, boots} {
		if target, err := os.Readlink(name); err != nil || filepath.Base(target) != productFile(h.merged) {
			return "mixed"
		}
	}
	return h.merged
}

// newImageService is a device that runs base and product 1001 with one kind
// of content, as its first disk left it, and a push directory.
func newImageService(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	directory := t.TempDir()
	host := &fakeImage{failing: map[string]bool{}}
	now := time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC)
	s := &ImageService{
		Store:          Store{Dir: filepath.Join(directory, "state")},
		Commands:       host,
		Staging:        filepath.Join(directory, "staging"),
		Backups:        filepath.Join(directory, "backups"),
		Now:            func() time.Time { return now },
		FreeBytes:      func(string) (int64, error) { return 1 << 40, nil },
		Updates:        filepath.Join(directory, "updates"),
		Sysext:         filepath.Join(directory, "sysext"),
		Extensions:     filepath.Join(directory, "extensions"),
		Products:       filepath.Join(directory, "products"),
		ESP:            filepath.Join(directory, "esp"),
		OSRelease:      filepath.Join(directory, "os-release"),
		ProductRelease: filepath.Join(directory, "extension-release.a-nas-product"),
		Health:         "/usr/lib/a-nas-image/health",
		Sysupdate:      "/usr/lib/systemd/systemd-sysupdate",
		Pull:           "/usr/lib/systemd/systemd-pull",
		Release:        "/usr/lib/a-nas/release",
		BootID:         func() string { return fmt.Sprintf("boot-%d", host.boots) },
		HTTP:           http.DefaultClient,
		BootWait:       time.Millisecond,
	}
	host.service = s
	writeFile(t, filepath.Join(s.Sysext, productFile("1001")), "product 1001")
	writeFile(t, filepath.Join(s.Extensions, contentFile("model", "1001")), "model 1001")
	writeFile(t, host.uki("1001"), "uki")
	if err := s.productFor("1001", "1001"); err != nil {
		t.Fatal(err)
	}
	host.boot("1001")
	return s, host
}

// publish puts release sequence into dir as scripts/build-image.sh does:
// its product, its base and its model where dir lacks them, its release
// file, which change alters first, and the signed lists.
func publish(t *testing.T, dir, sequence, base, model string, change ...func(*release)) {
	t.Helper()
	r := release{Sequence: sequence, Version: versionOf(sequence), Architecture: systemdArchitecture(), HostID: "host-" + base,
		Base: base, Content: map[string]string{"model": model}, Files: map[string]releaseFile{}}
	sum := func(name string) (string, int64) {
		data := readFile(t, filepath.Join(dir, name))
		return fmt.Sprintf("%x", sha256.Sum256([]byte(data))), int64(len(data))
	}
	for _, name := range slices.Concat(r.basePaths(), r.contentPaths(), []string{r.productPath()}) {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			writeFile(t, filepath.Join(dir, name), "bytes of "+name)
		}
		hash, size := sum(name)
		r.Files[name] = releaseFile{Size: size, SHA256: hash}
	}
	for _, alter := range change {
		alter(&r)
	}
	data, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "product", releaseFileName(sequence)), string(data))
	signed, err := filepath.Glob(filepath.Join(dir, "product", "a-nas-*"))
	if err != nil {
		t.Fatal(err)
	}
	var sums strings.Builder
	for _, name := range signed {
		hash, _ := sum("product/" + filepath.Base(name))
		fmt.Fprintf(&sums, "%s  %s\n", hash, filepath.Base(name))
	}
	writeFile(t, filepath.Join(dir, "product", "SHA256SUMS"), sums.String())
	for _, name := range []string{"product/SHA256SUMS.gpg", "os/SHA256SUMS", "os/SHA256SUMS.gpg"} {
		writeFile(t, filepath.Join(dir, name), "signature")
	}
}

func readFile(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func runImage(t *testing.T, s *ImageService, kind string) State {
	t.Helper()
	return runAs(t, s, s.Store, kind, asker(kind))
}

// offered1002 is a device with release 1002 ready to install from a push: a
// new product and model for the base that runs.
func offered1002(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := newImageService(t)
	publish(t, s.Staging, "1002", "1001", "1002")
	state := runImage(t, s, RequestCheck)
	expect(t, state, outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.2"})
	if state.DownloadBytes != 0 || state.Image.Restart {
		t.Fatalf("state = %+v %+v, want no download and no restart", state, state.Image)
	}
	host.calls = nil
	return s, host
}

// installed1002 is a device that updated from 1001 to 1002.
func installed1002(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := offered1002(t)
	expect(t, runImage(t, s, RequestInstall),
		outcome{phase: PhaseUpToDate, current: "1.0.2", previous: "1.0.1", records: "updated 1.0.2 from 1.0.1 by owner"})
	return s, host
}

// offerBase pushes and checks a release with a base and a model of its own.
func offerBase(t *testing.T, s *ImageService, sequence string) {
	t.Helper()
	publish(t, s.Staging, sequence, sequence, sequence)
	if state := runImage(t, s, RequestCheck); state.Phase != PhaseReady || !state.Image.Restart {
		t.Fatalf("check: %+v %+v; want %s ready, with a restart", state, state.Image, sequence)
	}
}

// boot1003 is a device that restarted from base 1001 into the new base 1003.
func boot1003(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := newImageService(t)
	offerBase(t, s, "1003")
	runImage(t, s, RequestInstall)
	host.boot("1003")
	expect(t, runImage(t, s, RequestTick),
		outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.1", records: "updated 1.0.3 from 1.0.1 by owner"})
	host.calls = nil
	return s, host
}

// fromNetwork makes the device download its update files from a new
// directory. The function it returns lists the requests made so far: each
// path, followed by the Range header when the request carried one.
func fromNetwork(t *testing.T, s *ImageService) (published string, requests func() []string) {
	t.Helper()
	published = t.TempDir()
	var asked []string
	files := http.FileServer(http.Dir(published))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, strings.TrimSpace(r.URL.Path+" "+r.Header.Get("Range")))
		files.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	s.Source, s.Staging = func() (string, error) { return server.URL, nil }, ""
	return published, func() []string { return asked }
}

func TestImageProductInstallsWithoutARestart(t *testing.T) {
	s, host := installed1002(t)
	if host.product() != "1002" {
		t.Fatalf("the device runs product %s", host.product())
	}
	model := contentFile("model", "1002")
	if got := readFile(t, filepath.Join(s.Extensions, model)); got != "bytes of content-model/"+model {
		t.Fatalf("the new content is %q", got)
	}
	for _, call := range []string{
		"health record", "preinst upgrade 1.0.1", "systemd-sysext refresh", "postinst configure 1.0.1", "health assess",
	} {
		if !host.ran(call) {
			t.Fatalf("%q did not run: %v", call, host.calls)
		}
	}
	if host.ran("systemd-sysupdate") || host.ran("systemctl reboot") {
		t.Fatalf("a product alone wrote a base or restarted: %v", host.calls)
	}
}

// As on a device installed with apt: a rollback stays on the page until a
// newer version is found, and one that went wrong until the check passes.
func TestImageRollbackStaysOnThePage(t *testing.T) {
	s, host := offered1002(t)
	copyOf(t, s.Backups, "20261117T120000Z-1.0.1", s.now())
	host.failing["1002"] = true
	want := outcome{phase: PhaseRolledBack, current: "1.0.1", rejected: "1.0.2", problem: ProblemCheck,
		records: "rolled-back 1.0.2 from 1.0.1 by owner: check"}
	expect(t, runImage(t, s, RequestInstall), want)
	if got := host.restored(); got != "" {
		t.Fatalf("put back the databases of %s although 1.0.1 passes its check", got)
	}
	expect(t, runImage(t, s, RequestCheck), want)
	publish(t, s.Staging, "1003", "1001", "1001")
	expect(t, runImage(t, s, RequestCheck),
		outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.3", rejected: "1.0.2", records: want.records})
	host.failing["1001"], host.failing["1003"] = true, true
	want.rejected, want.problem = "1.0.2 1.0.3", ProblemRollback
	want.records = "failed 1.0.3 from 1.0.1 by owner: rollback, " + want.records
	expect(t, runImage(t, s, RequestInstall), want)
	publish(t, s.Staging, "1004", "1001", "1001")
	expect(t, runImage(t, s, RequestCheck), want)
	host.failing["1001"] = false
	expect(t, runImage(t, s, RequestCheck),
		outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.4", rejected: want.rejected, records: want.records})
}

func TestImageNewBaseIsKeptOnceItsBootCompletes(t *testing.T) {
	s, host := newImageService(t)
	offerBase(t, s, "1003")
	waiting := outcome{phase: PhaseRestartPending, current: "1.0.1", candidate: "1.0.3"}
	expect(t, runImage(t, s, RequestInstall), waiting)
	if host.product() != "1001" || !host.ran("health record") || !host.ran("preinst upgrade 1.0.1") || host.ran("systemctl reboot") {
		t.Fatalf("product %s, calls = %v; want nothing changed for what runs", host.product(), host.calls)
	}
	runImage(t, s, RequestRestart)
	if !host.ran("systemctl reboot") {
		t.Fatalf("no restart: %v", host.calls)
	}
	// Started by hand into the base before: the new one still waits.
	host.boot("1001")
	expect(t, runImage(t, s, RequestTick), waiting)
	host.checking = true
	host.boot("1003")
	expect(t, runImage(t, s, RequestTick), waiting)
	host.checking = false
	expect(t, runImage(t, s, RequestTick),
		outcome{phase: PhaseUpToDate, current: "1.0.3", previous: "1.0.1", records: "updated 1.0.3 from 1.0.1 by owner"})
	if host.product() != "1003" {
		t.Fatalf("base 1003 runs product %s", host.product())
	}
}

// The device keeps the product, the content and the base of the version that
// runs and of the one before, and can go back to that one alone.
func TestImageKeepsTheVersionBeforeAndGoesBackToItsBase(t *testing.T) {
	s, host := boot1003(t)
	offerBase(t, s, "1005")
	runImage(t, s, RequestInstall)
	host.boot("1005")
	const updates = "updated 1.0.5 from 1.0.3 by owner, updated 1.0.3 from 1.0.1 by owner"
	expect(t, runImage(t, s, RequestTick), outcome{phase: PhaseUpToDate, current: "1.0.5", previous: "1.0.3", records: updates})
	for dir, want := range map[string][]string{
		s.Sysext:     {productFile("1003"), productFile("1005")},
		s.Extensions: {contentFile("model", "1003"), contentFile("model", "1005"), "a-nas-product.raw"},
		s.Products:   {"1003", "1005"},
	} {
		entries, err := os.ReadDir(dir)
		var names []string
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		if err != nil || !slices.Equal(names, want) {
			t.Errorf("%s holds %v, %v; want %v", filepath.Base(dir), names, err, want)
		}
	}

	expect(t, runImage(t, s, RequestRevert),
		outcome{phase: PhaseRestartPending, current: "1.0.5", previous: "1.0.3", records: updates})
	if _, err := os.Stat(host.uki("1005+0-0")); err != nil {
		t.Fatalf("the base left is not marked as one not to start: %v", err)
	}
	host.boot("1003")
	expect(t, runImage(t, s, RequestTick),
		outcome{phase: PhaseUpToDate, current: "1.0.3", rejected: "1.0.5",
			records: "reverted 1.0.3 from 1.0.5 by owner, " + updates})
	if host.product() != "1003" {
		t.Fatalf("base 1003 runs product %s", host.product())
	}
}

// "Back to the version before" on the same base switches the product at
// once; one that goes wrong puts back what ran.
func TestImageRevert(t *testing.T) {
	const updated = "updated 1.0.2 from 1.0.1 by owner"
	failed := func(phase Phase, problem string) outcome {
		return outcome{phase: phase, current: "1.0.2", previous: "1.0.1", problem: problem,
			records: "failed 1.0.1 from 1.0.2 by owner: " + problem + ", " + updated}
	}
	for _, tc := range []struct {
		name    string
		arrange func(t *testing.T, s *ImageService, host *fakeImage)
		want    outcome
		product string
		detail  string
	}{
		{"the product before passes", func(*testing.T, *ImageService, *fakeImage) {},
			outcome{phase: PhaseUpToDate, current: "1.0.1", rejected: "1.0.2",
				records: "reverted 1.0.1 from 1.0.2 by owner, " + updated}, "1001", ""},
		{"it fails its check", func(_ *testing.T, _ *ImageService, host *fakeImage) { host.failing["1001"] = true },
			failed(PhaseUpToDate, ProblemCheck), "1002", "FAIL anas-api.service"},
		{"the product that ran fails its check too", func(_ *testing.T, _ *ImageService, host *fakeImage) {
			host.failing["1001"], host.failing["1002"] = true, true
		}, failed(PhaseRolledBack, ProblemRollback), "1002", "FAIL anas-api.service"},
		{"the databases are not copied", func(_ *testing.T, _ *ImageService, host *fakeImage) {
			host.answers = map[string]answer{"preinst upgrade 1.0.2": diskFull}
		}, failed(PhaseUpToDate, ProblemInstall), "1002", "copy the databases: cp: error writing"},
		{"the product before is gone", func(t *testing.T, s *ImageService, _ *fakeImage) {
			remove(t, filepath.Join(s.Sysext, productFile("1001")))
		}, outcome{phase: PhaseCheckFailed, current: "1.0.2", problem: ProblemCandidate,
			records: "check-failed by owner: candidate, " + updated}, "1002", "cannot start the revert: 1.0.1 is no longer on this device"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := installed1002(t)
			tc.arrange(t, s, host)
			host.calls = nil
			expect(t, runImage(t, s, RequestRevert), tc.want, tc.detail)
			if host.product() != tc.product {
				t.Fatalf("the device runs product %s, want %s", host.product(), tc.product)
			}
			// Without a copy of the databases nothing is switched, and
			// without the product before nothing is run.
			if tc.want.problem == ProblemInstall && host.ran("systemd-sysext") ||
				tc.want.problem == ProblemCandidate && len(host.calls) != 0 {
				t.Fatalf("calls = %v", host.calls)
			}
		})
	}
}

// Going back to a base that a newer one overwrote would leave none to start:
// the base that runs keeps its tries and the device does not restart.
func TestImageRevertWithoutTheBaseBeforeIsAFailedCheck(t *testing.T) {
	s, host := boot1003(t)
	remove(t, host.uki("1001"))
	expect(t, runImage(t, s, RequestRevert), outcome{phase: PhaseCheckFailed, current: "1.0.3", problem: ProblemCandidate,
		records: "check-failed by owner: candidate, updated 1.0.3 from 1.0.1 by owner"}, "1.0.1 is no longer on this device")
	if _, err := os.Stat(host.uki("1003")); err != nil || len(host.calls) != 0 {
		t.Fatalf("the running base was marked as failed (%v); calls = %v", err, host.calls)
	}
}

// A download the source ends early goes on from the part it has. A file is
// as large as the release file says, not as a signed list may be.
func TestImageDownloadGoesOnWhereItStopped(t *testing.T) {
	s, _ := newImageService(t)
	published, requests := fromNetwork(t, s)
	name := "product/" + productFile("1003")
	whole := strings.Repeat("0123456789abcdef", 3<<15) // a megabyte and a half
	writeFile(t, filepath.Join(published, name), whole)
	publish(t, published, "1003", "1003", "1003")
	expect(t, runImage(t, s, RequestCheck), outcome{phase: PhaseAvailable, current: "1.0.1", candidate: "1.0.3"})

	writeFile(t, filepath.Join(published, name), whole[:100])
	expect(t, runImage(t, s, RequestDownload),
		outcome{phase: PhaseAvailable, current: "1.0.1", candidate: "1.0.3", problem: ProblemDownload},
		fmt.Sprintf("got 100 of %d bytes", len(whole)))
	writeFile(t, filepath.Join(published, name), whole)
	state := runImage(t, s, RequestDownload)
	expect(t, state, outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.3", records: "downloaded 1.0.3 by automatic"})
	if state.DownloadedBytes != state.DownloadBytes || state.DownloadBytes < int64(len(whole)) {
		t.Fatalf("downloaded %d of %d bytes", state.DownloadedBytes, state.DownloadBytes)
	}
	if asked := requests(); !slices.Contains(asked, "/"+name+" bytes=100-") {
		t.Fatalf("requests = %v; want the product from byte 100", asked)
	}
	model := "content-model/" + contentFile("model", "1003")
	for _, name := range []string{name, model, "os/SHA256SUMS", "os/a-nas_1003.efi", "os/a-nas_1003.usr.raw.xz"} {
		if readFile(t, filepath.Join(s.Updates, name)) != readFile(t, filepath.Join(published, name)) {
			t.Fatalf("%s is not what was published", name)
		}
	}
	if state := runImage(t, s, RequestInstall); state.Phase != PhaseRestartPending {
		t.Fatalf("install: %+v", state)
	}
}

// stalling is an update source that sends the start of a file and then nothing;
// with nothing to send it never answers.
type stalling string

func (sent stalling) RoundTrip(r *http.Request) (*http.Response, error) {
	silence := readerFunc(func([]byte) (int, error) {
		<-r.Context().Done()
		return 0, r.Context().Err()
	})
	if sent == "" {
		_, err := silence(nil)
		return nil, err
	}
	body := io.NopCloser(io.MultiReader(strings.NewReader(string(sent)), silence))
	return &http.Response{StatusCode: http.StatusOK, Body: body, Request: r}, nil
}

type readerFunc func([]byte) (int, error)

func (read readerFunc) Read(p []byte) (int, error) { return read(p) }

func TestImageDownloadThatStallsEndsAndKeepsWhatItHas(t *testing.T) {
	for name, sent := range map[string]string{"before the answer": "", "within the file": "prod"} {
		t.Run(name, func(t *testing.T) {
			// The clock of the bubble moves only while everything waits.
			synctest.Test(t, func(t *testing.T) {
				s, _ := newImageService(t)
				s.HTTP = &http.Client{Transport: stalling(sent)}
				s.Source = func() (string, error) { return "https://updates.example.invalid", nil }
				target := filepath.Join(t.TempDir(), "file")
				// Without the limit the download waits for this context.
				ctx, cancel := context.WithTimeout(t.Context(), time.Hour)
				defer cancel()
				if err := s.get(ctx, "file", target, 12, nil); err == nil || !strings.Contains(err.Error(), "no data for 2m0s") {
					t.Fatalf("get() = %v; want it to end for want of data", err)
				}
				if got, _ := os.ReadFile(target + ".partial"); string(got) != sent {
					t.Fatalf("kept %q of the file, want %q", got, sent)
				}
			})
		})
	}
}

func TestUpdateSourceAppendsTheArchitecture(t *testing.T) {
	got, err := updateSource("https://updates.example.invalid/a-nas/")
	if err != nil || got != "https://updates.example.invalid/a-nas/"+systemdArchitecture() {
		t.Fatalf("updateSource = %q, %v", got, err)
	}
	for _, bad := range []string{"ftp://example.invalid/", "/var/lib/a-nas-updates", "https://example.invalid/?x=1"} {
		if _, err := updateSource(bad); err == nil {
			t.Fatalf("%q was taken", bad)
		}
	}
}
