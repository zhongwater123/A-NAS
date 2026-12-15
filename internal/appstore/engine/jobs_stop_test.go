package engine_test

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/appstore"
	"github.com/zhongwater123/A-NAS/internal/appstore/engine"
)

const stopTestApp = "uptimekuma"

type jobSaveFixture struct {
	store  *engine.Store
	docker *fakeDocker
	runner *fakeRunner
	state  string
}

func (f jobSaveFixture) finishWithoutJobRecord(t *testing.T, start func()) func() {
	t.Helper()
	// The initial running record is written before start returns. Hold
	// Compose until the record directory is unwritable, even as root.
	gate := make(chan struct{})
	f.runner.gate = gate
	defer func() {
		close(gate)
		f.store.Wait()
		f.runner.gate = nil
	}()
	start()
	directory := filepath.Join(f.state, "jobs")
	saved := filepath.Join(f.state, "saved-jobs")
	if err := os.Rename(directory, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(directory, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if err := os.Remove(directory); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(saved, directory); err != nil {
			t.Fatal(err)
		}
	}
}

func stopTestStatus(t *testing.T, store *engine.Store) appstore.AppStatus {
	t.Helper()
	apps, err := store.Apps(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	status := find(apps, stopTestApp)
	if status.Job == nil {
		t.Fatalf("no job for %s", stopTestApp)
	}
	return status
}

func requireUnsavedSuccess(t *testing.T, job *appstore.Job, action appstore.JobAction) {
	t.Helper()
	if job.Action != action || job.State != appstore.JobSucceeded ||
		!slices.ContainsFunc(job.Output, isSaveProblem) {
		t.Fatalf("job = %+v, want successful %s with a failed record write", job, action)
	}
}

// requireNoSaveProblem checks a record that Stop wrote: it no longer says
// that it could not be written.
func requireNoSaveProblem(t *testing.T, job *appstore.Job) {
	t.Helper()
	if slices.ContainsFunc(job.Output, isSaveProblem) {
		t.Fatalf("the written record still says it could not be written: %q", job.Output)
	}
}

func isSaveProblem(line string) bool { return strings.HasPrefix(line, "无法保存任务记录：") }

func newJobSaveFixture(t *testing.T) (jobSaveFixture, func()) {
	t.Helper()
	docker := &fakeDocker{}
	runner := &fakeRunner{after: composeOn(docker, []engine.ContainerInfo{
		{Name: stopTestApp, AppID: stopTestApp, Running: true},
	})}
	store, state := newStore(t, docker, runner)
	f := jobSaveFixture{store: store, docker: docker, runner: runner, state: state}
	plan, err := store.Plan(t.Context(), stopTestApp, identity)
	if err != nil {
		t.Fatal(err)
	}
	restore := f.finishWithoutJobRecord(t, func() {
		if _, err := store.Install(t.Context(), stopTestApp, plan.Digest, identity); err != nil {
			t.Fatal(err)
		}
	})
	status := stopTestStatus(t, store)
	if status.State != appstore.StateInstalled || status.Running != 1 {
		t.Fatalf("install did not pass its checks: %+v", status)
	}
	requireUnsavedSuccess(t, status.Job, appstore.JobInstall)
	if len(status.Job.Output) != 40 {
		t.Fatalf("after a failed save got %d log lines, want the last 40 including the warning", len(status.Job.Output))
	}
	return f, restore
}

func (f jobSaveFixture) restart(t *testing.T) (appstore.AppStatus, []string) {
	t.Helper()
	runner := &fakeRunner{}
	store := newStoreIn(t, f.state, f.docker, runner)
	if err := store.Recover(); err != nil {
		t.Fatal(err)
	}
	store.Wait()
	return stopTestStatus(t, store), runner.verbs()
}

func TestStopPersistsAnInstallThatAlreadyPassedItsChecks(t *testing.T) {
	for _, tc := range []struct {
		name         string
		restoreFirst bool
		stop         bool
		keepsInstall bool
	}{
		{"writes work again by Stop", true, true, true},
		{"writes still fail at Stop", false, true, false},
		{"agent exits without Stop", true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, restore := newJobSaveFixture(t)
			if tc.restoreFirst {
				restore()
			}
			if tc.stop {
				if err := f.store.Stop(); (err == nil) != tc.restoreFirst {
					t.Fatalf("Stop = %v; want an error only while the record cannot be written", err)
				}
			}
			if !tc.restoreFirst {
				restore()
			}
			status, verbs := f.restart(t)
			if tc.keepsInstall {
				if status.State != appstore.StateInstalled || status.Running != 1 ||
					status.Job.State != appstore.JobSucceeded || len(verbs) != 0 {
					t.Fatalf("after graceful restart: status=%s running=%d job=%+v Compose=%v; want the checked install kept",
						status.State, status.Running, status.Job, verbs)
				}
				requireNoSaveProblem(t, status.Job)
			} else if status.State != appstore.StateAvailable || status.Job.State != appstore.JobFailed ||
				!strings.Contains(status.Job.Error, "安装已回滚") || !slices.Equal(verbs, []string{"down"}) {
				t.Fatalf("after restart without a terminal record: status=%s job=%+v Compose=%v; want the conservative rollback",
					status.State, status.Job, verbs)
			}
		})
	}
}

func TestStopNeverRewritesAnUninstallWithAnOlderInstall(t *testing.T) {
	for _, tc := range []struct {
		name  string
		retry bool
	}{
		{"uninstall record saved", false},
		{"uninstall record needs retry", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, restore := newJobSaveFixture(t)
			restore()
			uninstall := func() {
				if _, err := f.store.Uninstall(t.Context(), stopTestApp); err != nil {
					t.Fatal(err)
				}
			}
			path := filepath.Join(f.state, "jobs", stopTestApp+".json")
			var persisted os.FileInfo
			if tc.retry {
				restore := f.finishWithoutJobRecord(t, uninstall)
				requireUnsavedSuccess(t, stopTestStatus(t, f.store).Job, appstore.JobUninstall)
				restore()
			} else {
				uninstall()
				f.store.Wait()
				info, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				persisted = info
			}

			if err := f.store.Stop(); err != nil {
				t.Fatal(err)
			}
			if persisted != nil {
				info, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				if !os.SameFile(info, persisted) {
					t.Fatal("Stop rewrote an already saved record")
				}
			}
			status, verbs := f.restart(t)
			if status.State != appstore.StateAvailable || status.Job.Action != appstore.JobUninstall ||
				status.Job.State != appstore.JobSucceeded || len(verbs) != 0 {
				t.Fatalf("after restart: status=%s job=%+v Compose=%v; want only the completed uninstall",
					status.State, status.Job, verbs)
			}
			requireNoSaveProblem(t, status.Job)
		})
	}
}
