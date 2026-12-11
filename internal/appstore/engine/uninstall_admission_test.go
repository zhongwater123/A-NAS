package engine_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/appstore"
	"github.com/zhongwater123/A-NAS/internal/appstore/engine"
	"github.com/zhongwater123/A-NAS/internal/appstoreapi"
)

// heldUninstallRead returns the first list as it was when the request read
// it, but lets subsequent inspections run before that list is returned.
type heldUninstallRead struct {
	*fakeDocker
	calls  atomic.Int32
	read   chan struct{}
	resume <-chan struct{}
}

func (f *heldUninstallRead) Containers(ctx context.Context) ([]engine.ContainerInfo, error) {
	containers, err := f.fakeDocker.Containers(ctx)
	if f.calls.Add(1) == 1 {
		close(f.read)
		select {
		case <-f.resume:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return containers, err
}

func TestUninstallRejectsOutdatedInspection(t *testing.T) {
	for _, tc := range []struct {
		name      string
		reinstall bool
	}{
		{name: "after completed uninstall"},
		{name: "after completed reinstall", reinstall: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const id = "uptimekuma"
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			entries, err := appstore.Catalog()
			if err != nil {
				t.Fatal(err)
			}
			installed := []engine.ContainerInfo{{AppID: id, Name: id, Running: true}}
			docker := &fakeDocker{containers: slices.Clone(installed)}
			resume := make(chan struct{})
			var once sync.Once
			release := func() { once.Do(func() { close(resume) }) }
			held := &heldUninstallRead{fakeDocker: docker, read: make(chan struct{}), resume: resume}
			runner := &fakeRunner{after: composeOn(docker, installed), quiet: true}
			stateDir := t.TempDir()
			store := engine.New(entries, appstore.Policy{
				AppDataRoot: "/srv/a-nas/data/apps", DataRoot: "/srv/a-nas/data/spaces/shared", TZ: "UTC",
			}, stateDir, held, runner)
			store.SetStartupCheck(30*time.Millisecond, 10*time.Millisecond)
			handler := appstoreapi.New(store, appstoreapi.DataSourceSimulated, appstoreapi.Options{})
			request := func() *httptest.ResponseRecorder {
				req := httptest.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1/api/v1/apps/"+id+"/uninstall", strings.NewReader("{}"))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Origin", "http://127.0.0.1")
				recorder := httptest.NewRecorder()
				handler.ServeHTTP(recorder, req)
				return recorder
			}

			older := make(chan *httptest.ResponseRecorder, 1)
			done := make(chan struct{})
			go func() {
				defer close(done)
				older <- request()
			}()
			defer func() {
				release()
				<-done
				store.Wait()
			}()
			select {
			case <-held.read:
			case <-ctx.Done():
				t.Fatalf("wait for first inspection: %v", ctx.Err())
			}

			latest := request()
			if latest.Code != http.StatusAccepted {
				t.Fatalf("current uninstall = %d %s; want 202", latest.Code, latest.Body)
			}
			var receipt appstore.Job
			if err := json.Unmarshal(latest.Body.Bytes(), &receipt); err != nil || receipt.AppID != id ||
				receipt.Action != appstore.JobUninstall || receipt.State != appstore.JobRunning {
				t.Fatalf("current uninstall receipt = %+v, %v", receipt, err)
			}
			store.Wait()
			jobsPath := filepath.Join(stateDir, "jobs", id+".json")
			readRecord := func() []byte {
				t.Helper()
				data, err := os.ReadFile(jobsPath)
				if err != nil {
					t.Fatal(err)
				}
				return data
			}
			assertSucceeded := func(action appstore.JobAction) {
				t.Helper()
				var job appstore.Job
				if err := json.Unmarshal(readRecord(), &job); err != nil || job.Action != action || job.State != appstore.JobSucceeded {
					t.Fatalf("latest durable receipt = %+v, %v; want %s succeeded", job, err, action)
				}
			}
			assertSucceeded(appstore.JobUninstall)
			if tc.reinstall {
				plan, err := store.Plan(ctx, id, identity)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := store.Install(ctx, id, plan.Digest, identity); err != nil {
					t.Fatal(err)
				}
				store.Wait()
				assertSucceeded(appstore.JobInstall)
			}
			beforeRecord, beforeCommands := readRecord(), runner.verbs()

			release()
			select {
			case result := <-older:
				if result.Code != http.StatusConflict || !strings.Contains(result.Body.String(), `"code":"app_busy"`) {
					t.Errorf("stale uninstall = %d %s; want 409 app_busy", result.Code, result.Body)
				}
			case <-ctx.Done():
				t.Fatalf("wait for stale request: %v", ctx.Err())
			}
			store.Wait()
			if got := runner.verbs(); !slices.Equal(got, beforeCommands) {
				t.Errorf("stale uninstall changed Compose verbs from %v to %v", beforeCommands, got)
			}
			if got := readRecord(); !bytes.Equal(got, beforeRecord) {
				t.Errorf("stale uninstall replaced the last completed job: before %s, after %s", beforeRecord, got)
			}
			apps, err := store.Apps(ctx)
			if err != nil {
				t.Fatal(err)
			}
			want := appstore.StateAvailable
			if tc.reinstall {
				want = appstore.StateInstalled
			}
			if app := find(apps, id); app.State != want {
				t.Errorf("after stale uninstall app state = %s; want %s", app.State, want)
			}
		})
	}
}
