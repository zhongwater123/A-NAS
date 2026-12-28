package updater

import (
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// What each kind of device refuses, and what stops or undoes a request that
// has begun.

// tooFull is a system disk with a byte less free than the margin an update
// leaves: no update fits, whatever the margin is.
func tooFull(string) (int64, error) { return spaceMargin - 1, nil }

var (
	// diskFull is the preinst that cannot copy the databases.
	diskFull = answer{"cp: error writing '/var/backups/a-nas': No space left on device\n", exitStatus(1)}
	// badSignature is systemd-pull refusing a signed list.
	badSignature = map[string]answer{"systemd-pull": {"DOWNLOAD INVALID: Signature verification failed.", exitStatus(1)}}
)

// copyOf makes a copy of the databases, as a preinst does, made at that time.
func copyOf(t *testing.T, backups, name string, made time.Time) {
	t.Helper()
	writeFile(t, filepath.Join(backups, name, "system-disk", "control.db"), "the copy")
	if err := os.Chtimes(filepath.Join(backups, name), made, made); err != nil {
		t.Fatal(err)
	}
}

// leftAlone fails unless a request leaves the state as it is and runs no
// command.
func leftAlone(t *testing.T, service runner, store Store, host *scripted, request string) {
	t.Helper()
	before := load(t, store)
	host.calls = nil
	after := runAs(t, service, store, request, asker(request))
	if !reflect.DeepEqual(before, after) || len(host.calls) != 0 {
		t.Fatalf("before: %+v %+v\nafter:  %+v %+v\ncommands: %v", before, before.Image, after, after.Image, host.calls)
	}
}

// --- The device installed with apt.

func TestRequestTheStateHasNothingForChangesNothing(t *testing.T) {
	for _, tc := range []struct{ name, plan, request string }{
		{"an install of a version that is not downloaded", networkPackage, RequestInstall},
		{"a download of a version a push brought", "", RequestDownload},
		{"going back without a version before", "", RequestRevert},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.answers = map[string]answer{aptPlan: {output: tc.plan}}
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			leftAlone(t, service, service.Store, &host.scripted, tc.request)
		})
	}
}

// A download apt does not finish, or cannot plan, leaves the version to
// download with what apt said.
func TestADownloadAptDoesNotFinishLeavesTheVersionToDownload(t *testing.T) {
	for _, tc := range []struct{ name, command, output, detail string }{
		{"the download fails", aptDownload, "Get:1 a-nas 2\nGet:2 a-nas-host 2\nGet:3 a-nas-model-v2 2\n" +
			"E: Failed to fetch https://example.invalid/a-nas_2_amd64.deb  Hash Sum mismatch\n", "Hash Sum mismatch"},
		{"apt cannot plan it", aptPlan, "E: Version '2' for 'a-nas-host' was not found\n",
			"apt cannot install a-nas=2 a-nas-host=2: E: Version '2' for 'a-nas-host' was not found"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			host.answers = map[string]answer{aptPlan: {output: networkPackage}}
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			host.answers[tc.command] = answer{tc.output, exitStatus(100)}
			expect(t, run(t, service, RequestDownload),
				outcome{phase: PhaseAvailable, current: "1", candidate: "2", problem: ProblemDownload}, tc.detail)
		})
	}
}

// An update removes the content neither the version installed nor the one
// before needs, only when apt says what those need and that removing it
// takes nothing else along.
func TestAnUpdateRemovesContentNoVersionKeptNeeds(t *testing.T) {
	const kept = "a-nas-model-v1 a-nas-model-v2"
	for _, tc := range []struct {
		name, command string
		answer        answer
		want          string
	}{
		{"content of an older version", "none", answer{}, kept},
		{"apt does not say what a version needs", "apt-cache depends", answer{"E: No packages found\n", exitStatus(100)},
			"a-nas-model-v0 " + kept},
		{"apt would remove another package with it", "apt-get remove -s",
			answer{"Remv a-nas-model-v0 [1]\nRemv a-nas [2]\n", nil}, "a-nas-model-v0 " + kept},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			for _, name := range []string{"a-nas-model-v0", "a-nas-model-v1", "a-nas-model-v2"} {
				host.installed[name] = "1"
			}
			host.answers = map[string]answer{tc.command: tc.answer}
			service, _ := newService(t, host)
			run(t, service, RequestCheck)
			run(t, service, RequestInstall)
			content := slices.DeleteFunc(slices.Sorted(maps.Keys(host.installed)), func(name string) bool {
				return !strings.HasPrefix(name, "a-nas-model-")
			})
			if got := strings.Join(content, " "); got != tc.want || host.release() != "2" {
				t.Fatalf("installed: %v; want release 2 with %s", host.installed, tc.want)
			}
		})
	}
}

// The version before gets back the copy of its databases made for this
// install when it does not pass its check without.
func TestARollbackPutsBackTheCopyOfTheDatabasesMadeForThisInstall(t *testing.T) {
	host := newFakeHost()
	host.broken["2"], host.checkFails["1"] = true, true
	host.when("sh -c ", func() { host.checkFails["1"] = false })
	service, now := newService(t, host)
	for name, made := range map[string]time.Time{
		"20261113T110000Z-1": now.Add(-time.Hour), // of an install before this one
		"20261113T120000Z-1": *now,
		"20261113T130000Z-0": *now, // of another version
		"20261113T110000Z-7": now.Add(-time.Hour),
	} {
		copyOf(t, service.Backups, name, made)
	}
	writeFile(t, filepath.Join(service.Backups, "20261113T140000Z-1"), "a file, not a copy")
	run(t, service, RequestCheck)
	expect(t, run(t, service, RequestInstall),
		outcome{phase: PhaseRolledBack, current: "1", rejected: "2", problem: ProblemInstall,
			records: "rolled-back 2 from 1 by owner: install"})
	if got := host.restored(); got != "20261113T120000Z-1" {
		t.Fatalf("restored %q, want the copy made for this install", got)
	}
	// A copy from before the install began is not this install's.
	if got := service.backupOf("7", *now); got != "" {
		t.Fatalf("the copy of an install of 7 = %q, want none: the only one is an hour older", got)
	}
}

// --- The device that runs the A-NAS image.

func TestImageTickChecksAfterADayAndHonorsAutomaticDownload(t *testing.T) {
	for _, automatic := range []bool{false, true} {
		s, _ := newImageService(t)
		published, requests := fromNetwork(t, s)
		publish(t, published, "1001", "1001", "1001")
		settings := DefaultSettings()
		settings.AutoDownload = automatic
		if err := s.Store.SaveSettings(settings); err != nil {
			t.Fatal(err)
		}
		now := s.now()
		s.Now = func() time.Time { return now }
		none := outcome{phase: PhaseUpToDate, current: "1.0.1"}
		expect(t, runImage(t, s, RequestTick), none)
		publish(t, published, "1002", "1001", "1001")
		asked := len(requests())
		now = now.Add(23 * time.Hour)
		expect(t, runImage(t, s, RequestTick), none)
		if got := requests()[asked:]; len(got) != 0 {
			t.Fatalf("the source was asked for %v after 23 hours", got)
		}
		now = now.Add(time.Hour)
		want := outcome{phase: PhaseAvailable, current: "1.0.1", candidate: "1.0.2"}
		if automatic {
			want.phase, want.records = PhaseReady, "downloaded 1.0.2 by automatic"
		}
		expect(t, runImage(t, s, RequestTick), want)
	}
}

// A release the device cannot trust or use is refused at the check, with the
// reason; the next hourly check takes it once it is right.
func TestImageCheckRefusesARelease(t *testing.T) {
	product := "product/" + productFile("1002")
	for _, tc := range []struct {
		name            string
		change          func(*release)
		spoil           func(t *testing.T, s *ImageService, host *fakeImage)
		problem, detail string
	}{
		{"a list the key refuses", nil, func(_ *testing.T, _ *ImageService, host *fakeImage) { host.answers = badSignature },
			ProblemSignature, "Signature verification failed"},
		{"a file that is not the one signed", nil, func(t *testing.T, s *ImageService, _ *fakeImage) {
			writeFile(t, filepath.Join(s.Staging, "product", releaseFileName("1002")), "{}")
		}, ProblemSignature, "does not match the signed SHA256SUMS"},
		{"a push without a file it needs", nil, func(t *testing.T, s *ImageService, _ *fakeImage) {
			remove(t, filepath.Join(s.Staging, product))
		}, ProblemStaging, "the push lacks " + product},
		{"a file it needs is not listed", func(r *release) { delete(r.Files, product) }, nil,
			ProblemStaging, releaseFileName("1002") + " does not list " + product},
		{"another sequence than its name", func(r *release) { r.Sequence = "1009" }, nil, ProblemStaging, "names no release"},
		{"no version", func(r *release) { r.Version = "" }, nil, ProblemStaging, "names no release"},
		{"no base", func(r *release) { r.Base = "" }, nil, ProblemStaging, "names no release"},
		{"another architecture", func(r *release) { r.Architecture = "riscv64" }, nil,
			ProblemStaging, "is for riscv64, not " + systemdArchitecture()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			if tc.change != nil {
				publish(t, s.Staging, "1002", "1001", "1001", tc.change)
			} else {
				publish(t, s.Staging, "1002", "1001", "1001")
				tc.spoil(t, s, host)
			}
			failed := outcome{phase: PhaseCheckFailed, current: "1.0.1", problem: tc.problem,
				records: "check-failed by owner: " + tc.problem}
			expect(t, runImage(t, s, RequestCheck), failed, tc.detail)
			expect(t, runImage(t, s, RequestTick), failed, tc.detail)
			// A key that works again needs no new push.
			if host.answers == nil {
				publish(t, s.Staging, "1002", "1001", "1001")
			}
			host.answers = nil
			expect(t, runImage(t, s, RequestTick),
				outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.2", records: failed.records})
		})
	}
}

// What a downloaded release needs is checked before it is on disk, and
// before the list the device had is replaced.
func TestImageDownloadThatIsRefused(t *testing.T) {
	product := "product/" + productFile("1002")
	for _, tc := range []struct {
		name, request   string
		arrange         func(t *testing.T, s *ImageService, host *fakeImage, published string)
		phase           Phase
		problem, detail string
		records         string
	}{
		{"the source is not reached", RequestCheck, func(_ *testing.T, s *ImageService, _ *fakeImage, _ string) {
			s.Source = func() (string, error) { return "http://127.0.0.1:1", nil }
		}, PhaseCheckFailed, ProblemUnreachable, "download product/SHA256SUMS: ", "check-failed by owner: unreachable"},
		{"a new list the key refuses", RequestCheck, func(t *testing.T, _ *ImageService, host *fakeImage, published string) {
			publish(t, published, "1003", "1001", "1001")
			host.answers = badSignature
		}, PhaseCheckFailed, ProblemSignature, "Signature verification failed", "check-failed by owner: signature"},
		{"the list the key refuses by now", RequestDownload, func(_ *testing.T, _ *ImageService, host *fakeImage, _ string) {
			host.answers = badSignature
		}, PhaseAvailable, ProblemSignature, "Signature verification failed", ""},
		{"a file with other bytes", RequestDownload, func(t *testing.T, _ *ImageService, _ *fakeImage, published string) {
			name := filepath.Join(published, product)
			writeFile(t, name, strings.ToUpper(readFile(t, name)))
		}, PhaseAvailable, ProblemDownload, product + " does not match the release file", ""},
		{"no room", RequestDownload, func(_ *testing.T, s *ImageService, _ *fakeImage, _ string) { s.FreeBytes = tooFull },
			PhaseAvailable, ProblemDiskSpace, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			published, _ := fromNetwork(t, s)
			publish(t, published, "1002", "1001", "1001")
			runImage(t, s, RequestCheck)
			accepted := readFile(t, filepath.Join(s.Updates, "product/SHA256SUMS"))
			tc.arrange(t, s, host, published)
			want := outcome{phase: tc.phase, current: "1.0.1", candidate: "1.0.2", problem: tc.problem, records: tc.records}
			expect(t, runImage(t, s, tc.request), want, tc.detail)
			gone(t, filepath.Join(s.Updates, product))
			gone(t, filepath.Join(s.Updates, product+".partial"))
			if got := readFile(t, filepath.Join(s.Updates, "product/SHA256SUMS")); got != accepted {
				t.Fatalf("the list the device had accepted was replaced:\n%s", got)
			}
		})
	}
}

// An install that stops before it changes what runs says why and leaves the
// version on offer. One that began is a line of the history.
func TestImageInstallThatStopsLeavesWhatRuns(t *testing.T) {
	const automatic, sysupdate = "failed 1.0.3 from 1.0.1 by automatic: install", "systemd-sysupdate: "
	for _, tc := range []struct {
		name            string
		arrange         func(t *testing.T, s *ImageService, host *fakeImage)
		problem, detail string
		records         string
	}{
		{"no room", func(_ *testing.T, s *ImageService, _ *fakeImage) { s.FreeBytes = tooFull }, ProblemDiskSpace, "", ""},
		{"the key refuses the list by now", func(_ *testing.T, _ *ImageService, host *fakeImage) { host.answers = badSignature },
			ProblemSignature, "Signature verification failed", ""},
		{"the release file changed since the check", func(t *testing.T, s *ImageService, _ *fakeImage) {
			publish(t, s.Updates, "1003", "1003", "1003", func(r *release) { r.Version = "1.0.9" })
		}, ProblemStaging, "the release file changed since the check", ""},
		{"an update file changed since the check", func(t *testing.T, s *ImageService, _ *fakeImage) {
			name := filepath.Join(s.Updates, "content-model", contentFile("model", "1003"))
			writeFile(t, name, strings.ToUpper(readFile(t, name)))
		}, ProblemInstall, "does not match the release file", automatic},
		{"the databases are not copied", func(_ *testing.T, _ *ImageService, host *fakeImage) {
			host.answers = map[string]answer{"preinst upgrade": diskFull}
		}, ProblemInstall, "copy the databases: cp: error writing", automatic},
		// The base's UKI, written last, can be there from a try before.
		{"systemd-sysupdate fails", func(t *testing.T, _ *ImageService, host *fakeImage) {
			writeFile(t, host.uki("1003+3-0"), "uki")
			host.answers = map[string]answer{"systemd-sysupdate": {"Failed to acquire partition\n", exitStatus(1)}}
		}, ProblemInstall, sysupdate + "Failed to acquire partition", automatic},
		{"systemd-sysupdate leaves no UKI", func(_ *testing.T, _ *ImageService, host *fakeImage) {
			host.answers = map[string]answer{"systemd-sysupdate": {}}
		}, ProblemInstall, sysupdate, automatic},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			offerBase(t, s, "1003")
			tc.arrange(t, s, host)
			host.calls = nil
			// In the install window, which would restart at once.
			expect(t, runAs(t, s, s.Store, RequestInstall, ByAutomatic),
				outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.3", problem: tc.problem, records: tc.records}, tc.detail)
			if host.product() != "1001" || host.ran("systemctl reboot") || host.ran("systemd-sysext") {
				t.Fatalf("product %s, calls = %v; want nothing changed for what runs", host.product(), host.calls)
			}
			if tc.records == "" && host.ran("preinst") {
				t.Fatalf("the databases were copied for an install that did not begin: %v", host.calls)
			}
			if !strings.HasPrefix(tc.detail, sysupdate) && host.ran("systemd-sysupdate") {
				t.Fatalf("a base was written: %v", host.calls)
			}
			// What stops before the copy of the databases leaves no file
			// that the next merge would put over /usr.
			if !host.ran("preinst") {
				gone(t, filepath.Join(s.Extensions, contentFile("model", "1003")))
				gone(t, filepath.Join(s.Sysext, productFile("1003")))
			}
		})
	}
}

// The product switches only once the databases are copied.
func TestImageProductDoesNotSwitchWithoutACopyOfTheDatabases(t *testing.T) {
	s, host := offered1002(t)
	host.answers = map[string]answer{"preinst upgrade": diskFull}
	expect(t, runImage(t, s, RequestInstall), outcome{phase: PhaseReady, current: "1.0.1", candidate: "1.0.2", problem: ProblemInstall,
		records: "failed 1.0.2 from 1.0.1 by owner: install"}, "copy the databases: cp: error writing")
	if host.product() != "1001" || host.ran("systemd-sysext") {
		t.Fatalf("product %s, calls = %v; want nothing switched", host.product(), host.calls)
	}
}

func TestImageAutomaticInstallRestartsAtOnce(t *testing.T) {
	s, host := newImageService(t)
	offerBase(t, s, "1003")
	expect(t, runAs(t, s, s.Store, RequestInstall, ByAutomatic),
		outcome{phase: PhaseRestartPending, current: "1.0.1", candidate: "1.0.3"})
	if !host.ran("systemctl reboot") {
		t.Fatalf("no restart: %v", host.calls)
	}
}

// A product whose switch fails is gone back from, whatever its check would
// say; a way back that fails is recorded as such, with both reasons. The
// postinst is told the version it leaves.
func TestImageProductWhoseSwitchFailsGoesBack(t *testing.T) {
	const jobFailed = "Job for anas-api.service failed."
	for _, tc := range []struct {
		name, command   string
		unhealthy       bool
		record, problem string
		details         []string
	}{
		{"the new product's postinst fails", "postinst configure 1.0.1", false, RecordRolledBack, ProblemInstall,
			[]string{"postinst: " + jobFailed}},
		{"the way back fails", "postinst configure 1.0.2", true, RecordFailed, ProblemRollback,
			[]string{"FAIL anas-api.service", "postinst: " + jobFailed}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := offered1002(t)
			host.failing["1002"] = tc.unhealthy
			host.answers = map[string]answer{tc.command: {jobFailed, exitStatus(1)}}
			expect(t, runImage(t, s, RequestInstall), outcome{phase: PhaseRolledBack, current: "1.0.1", rejected: "1.0.2",
				problem: tc.problem, records: tc.record + " 1.0.2 from 1.0.1 by owner: " + tc.problem}, tc.details...)
			if host.product() != "1001" || !host.ran("postinst configure 1.0.2") {
				t.Fatalf("the device runs product %s; calls = %v", host.product(), host.calls)
			}
		})
	}
}

// A base that waits for its restart is left as it is by what comes in
// meanwhile, and the service, which runs as root, acts on a request only in
// the state that has something for it.
func TestImageRequestTheStateHasNothingForChangesNothing(t *testing.T) {
	// fromSource is a device that found 1.0.2 at its source, after these requests.
	fromSource := func(requests ...string) func(t *testing.T) (*ImageService, *fakeImage) {
		return func(t *testing.T) (*ImageService, *fakeImage) {
			s, host := newImageService(t)
			published, _ := fromNetwork(t, s)
			publish(t, published, "1002", "1001", "1001")
			for _, request := range requests {
				runImage(t, s, request)
			}
			return s, host
		}
	}
	for _, tc := range []struct {
		name, request string
		arrange       func(t *testing.T) (*ImageService, *fakeImage)
	}{
		{"a restart when no base waits for one", RequestRestart, offered1002},
		{"going back without a version before", RequestRevert, offered1002},
		{"an install of a release that is not downloaded", RequestInstall, fromSource(RequestCheck)},
		{"a download of a release that is downloaded", RequestDownload, fromSource(RequestCheck, RequestDownload)},
		{"a check while a base waits", RequestCheck, waiting},
		{"going back while a base waits", RequestRevert, waiting},
		{"a push while a base waits", RequestTick, waiting},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := tc.arrange(t)
			leftAlone(t, s, s.Store, &host.scripted, tc.request)
			gone(t, filepath.Join(s.Updates, "product", releaseFileName("1004")))
		})
	}
}

// waiting is a device that can go back to 1.0.1 and has a base written that
// waits for its restart, with a push that came in since.
func waiting(t *testing.T) (*ImageService, *fakeImage) {
	t.Helper()
	s, host := installed1002(t)
	offerBase(t, s, "1003")
	if state := runImage(t, s, RequestInstall); state.Phase != PhaseRestartPending || state.Previous != "1.0.1" {
		t.Fatalf("install: %+v", state)
	}
	publish(t, s.Staging, "1004", "1003", "1003")
	return s, host
}
