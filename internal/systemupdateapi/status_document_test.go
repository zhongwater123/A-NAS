package systemupdateapi

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

func TestStatusDocumentDistinguishesPackageAndImageDevices(t *testing.T) {
	for _, tc := range []struct {
		name        string
		image       *systemupdate.Image
		suites      []string
		wantRestart string
	}{
		{name: "package device", suites: []string{"release", "dev"}},
		{name: "image without a new base", image: &systemupdate.Image{Base: "1001"}, wantRestart: "false"},
		{name: "image with a new base", image: &systemupdate.Image{Base: "1001", Restart: true}, wantRestart: "true"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status := ready()
			status.Suites, status.Image = tc.suites, tc.image
			got := readStatusDocument(t, status)
			wantSuites := `[]`
			if tc.suites != nil {
				wantSuites = `["release","dev"]`
			}
			if tc.wantRestart == "" {
				assertStatusField(t, got, "image", "")
			} else {
				var image map[string]json.RawMessage
				if err := json.Unmarshal(got["image"], &image); err != nil {
					t.Fatalf("image: %v", err)
				}
				assertStatusField(t, image, "base", `"1001"`)
				assertStatusField(t, image, "restart", tc.wantRestart)
			}
			for key, want := range map[string]string{"suites": wantSuites, "records": `[]`, "waiting": `[]`} {
				assertStatusField(t, got, key, want)
			}
			for _, key := range []string{"checkedAt", "installedAt", "startedAt"} {
				assertStatusField(t, got, key, "")
			}
		})
	}
}

func TestStatusDocumentShowsStartTimeOnlyDuringAnOperation(t *testing.T) {
	started := time.Date(2026, 11, 14, 3, 10, 0, 0, time.UTC)
	for _, tc := range []struct {
		name    string
		phase   systemupdate.Phase
		running bool
		started bool
	}{
		{name: "settled after install", phase: systemupdate.PhaseUpToDate},
		{name: "checking", phase: systemupdate.PhaseUpToDate, running: true, started: true},
		{name: "interrupted install", phase: systemupdate.PhaseInstalling, started: true},
		{name: "interrupted download", phase: systemupdate.PhaseDownloading, started: true},
		{name: "interrupted rollback", phase: systemupdate.PhaseRollingBack, started: true},
		{name: "waiting for restart", phase: systemupdate.PhaseRestartPending, started: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status := ready()
			status.Phase, status.Running, status.StartedAt = tc.phase, tc.running, started
			status.CheckedAt, status.InstalledAt = started.Add(-time.Hour), started.Add(-2*time.Hour)
			if tc.phase == systemupdate.PhaseRestartPending {
				status.Image = &systemupdate.Image{Base: "1001", Restart: true}
			}
			got := readStatusDocument(t, status)
			assertStatusField(t, got, "checkedAt", `"2026-11-14T02:10:00Z"`)
			assertStatusField(t, got, "installedAt", `"2026-11-14T01:10:00Z"`)
			want := ""
			if tc.started {
				want = `"2026-11-14T03:10:00Z"`
			}
			assertStatusField(t, got, "startedAt", want)
		})
	}

	t.Run("download without a recorded start", func(t *testing.T) {
		status := ready()
		status.Phase = systemupdate.PhaseDownloading
		assertStatusField(t, readStatusDocument(t, status), "startedAt", "")
	})
}

func readStatusDocument(t *testing.T, status systemupdate.Status) map[string]json.RawMessage {
	t.Helper()
	api := New(&decliningUpdater{status: status}, nil, nil, slog.New(slog.DiscardHandler))
	response := ask(t, api, http.MethodGet, statePath, "")
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", response.Code, response.Body)
	}
	openapitest.Check(t, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080"+statePath, nil), response)
	var got map[string]json.RawMessage
	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got
}

func assertStatusField(t *testing.T, fields map[string]json.RawMessage, key, want string) {
	t.Helper()
	if got := string(fields[key]); got != want {
		t.Errorf("%s = %q, want %q (empty means absent)", key, got, want)
	}
}
