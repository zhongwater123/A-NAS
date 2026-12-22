package rootagent_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/hoststate/agent"
	"github.com/zhongwater123/A-NAS/internal/hoststate/agent/rootagent"
	"github.com/zhongwater123/A-NAS/internal/hoststate/agent/wire"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

// fakeUpdater stands in for the executor: it holds the state and is busy
// while running.
type fakeUpdater struct {
	status   systemupdate.Status
	requests []systemupdate.Request
}

func (f *fakeUpdater) SystemUpdate(context.Context) (systemupdate.Status, error) {
	return f.status, nil
}

func (f *fakeUpdater) RequestSystemUpdate(_ context.Context, request systemupdate.Request) (systemupdate.Status, error) {
	if f.status.Running {
		return systemupdate.Status{}, systemupdate.ErrBusy
	}
	f.requests = append(f.requests, request)
	f.status.Running = true
	return f.status, nil
}

func (f *fakeUpdater) SetSystemUpdateSettings(_ context.Context, settings systemupdate.Settings) (systemupdate.Status, error) {
	f.status.Settings = settings
	return f.status, nil
}

func TestClientDrivesTheSystemUpdateOverUnixSocket(t *testing.T) {
	updater := &fakeUpdater{status: systemupdate.Status{State: systemupdate.State{
		Phase: systemupdate.PhaseReady, Current: "1.0.1", Candidate: "1.0.2", SpaceEstimateIncomplete: true, Settings: systemupdate.DefaultSettings()}}}
	client := agent.NewClient(serve(t, rootagent.NewOperationsHandler(rootagent.Services{SystemUpdate: updater}, discardLogger())))
	ctx := context.Background()

	status, err := client.SystemUpdate(ctx)
	if err != nil || status.Phase != systemupdate.PhaseReady || status.Candidate != "1.0.2" || status.Running || !status.SpaceEstimateIncomplete {
		t.Fatalf("SystemUpdate() = %+v, %v", status, err)
	}
	status, err = client.RequestSystemUpdate(ctx, systemupdate.Request{Kind: systemupdate.RequestInstall, By: "owner"})
	if err != nil || !status.Running || len(updater.requests) != 1 || updater.requests[0].By != "owner" {
		t.Fatalf("RequestSystemUpdate() = %+v, %v; requests %+v", status, err, updater.requests)
	}
	if _, err := client.RequestSystemUpdate(ctx, systemupdate.Request{Kind: systemupdate.RequestCheck, By: "owner"}); !errors.Is(err, systemupdate.ErrBusy) {
		t.Fatalf("a request while running = %v, want ErrBusy", err)
	}
	// The timer's own requests, and unknown ones, are not the Product Service's to make.
	for _, kind := range []string{systemupdate.RequestTick, systemupdate.RequestBoot, "reboot"} {
		updater.status.Running = false
		if _, err := client.RequestSystemUpdate(ctx, systemupdate.Request{Kind: kind, By: "owner"}); err == nil {
			t.Errorf("request %q was accepted", kind)
		}
	}
	settings := systemupdate.Settings{AutoDownload: false, AutoInstall: true, WindowStart: "01:30", WindowEnd: "04:00"}
	status, err = client.SetSystemUpdateSettings(ctx, settings)
	if err != nil || status.Settings != settings {
		t.Fatalf("SetSystemUpdateSettings() = %+v, %v", status, err)
	}
	if _, err := client.SetSystemUpdateSettings(ctx, systemupdate.Settings{WindowStart: "25:00", WindowEnd: "04:00"}); err == nil {
		t.Fatal("an install window that is not a time of day was accepted")
	}
}

// Older Product Services strictly decode the original response, so they
// must not see an unknown field when upgrading or going back.
func TestSystemUpdateSizeNoticeKeepsTheOldHostResponseShape(t *testing.T) {
	for _, candidate := range []struct{ method, path, payload string }{
		{http.MethodGet, wire.SystemUpdatePath, ""},
		{http.MethodPost, wire.SystemUpdatePath, `{"kind":"check","by":"owner"}`},
		{http.MethodPut, wire.SystemUpdateSettingsPath, `{"autoDownload":true,"autoInstall":false,"windowStart":"03:00","windowEnd":"05:00"}`},
	} {
		t.Run(candidate.method, func(t *testing.T) {
			for _, optedIn := range []bool{false, true} {
				updater := &fakeUpdater{status: systemupdate.Status{State: systemupdate.State{
					Phase: systemupdate.PhaseReady, Current: "1", Candidate: "2", SpaceEstimateIncomplete: true,
					RevertBefore: &systemupdate.RevertDisplay{Phase: systemupdate.PhaseReady}, RevertReplan: "2"}}}
				handler := rootagent.NewOperationsHandler(rootagent.Services{SystemUpdate: updater}, discardLogger())
				target := candidate.path
				if optedIn {
					target += "?" + wire.SystemUpdateEstimateQuery + "=1"
				}
				res := httptest.NewRecorder()
				handler.ServeHTTP(res, httptest.NewRequest(candidate.method, target, strings.NewReader(candidate.payload)))
				if res.Code != http.StatusOK || strings.Contains(res.Body.String(), `"spaceEstimateIncomplete"`) != optedIn ||
					(optedIn && !strings.Contains(res.Body.String(), `"spaceEstimateIncomplete":true`)) {
					t.Fatalf("%s (%t) status=%d, body=%s", candidate.method, optedIn, res.Code, res.Body.String())
				}
				for _, field := range []string{"revertBefore", "revertReplan"} {
					if strings.Contains(res.Body.String(), field) {
						t.Errorf("%s (%t) sent the updater's own %s: %s", candidate.method, optedIn, field, res.Body.String())
					}
				}
			}
		})
	}
}
