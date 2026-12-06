package systemupdateapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

// The tests in this file each hold checks of the module that could be taken
// out with every test still passing (2026-11-30 and 2026-12-01). They call
// the module's own handlers: through the Product Service the service in
// memory refuses a second request too, so either check alone kept that test
// green.

var owner = accounts.Session{User: accounts.User{ID: "user:owner", Username: "owner", Role: accounts.RoleAdmin}}

const (
	statePath    = "/api/v1/system/update"
	actionsPath  = "/api/v1/system/update/actions"
	settingsPath = "/api/v1/system/update/settings"
	// nightly are settings the module accepts, other than the defaults.
	nightly = `{"autoDownload":false,"autoInstall":true,"windowStart":"01:00","windowEnd":"02:00"}`
)

// ask sends body to the route as the Web desktop does, past the Product
// Service's session check.
func ask(t *testing.T, api *API, method, pattern, body string) *httptest.ResponseRecorder {
	t.Helper()
	return askFrom(t, api, method, pattern, body, nil)
}

// askFrom is ask for a request that change makes come from elsewhere.
func askFrom(t *testing.T, api *API, method, pattern, body string, change func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	for _, route := range api.Routes() {
		if route.Method != method || route.Pattern != pattern {
			continue
		}
		request := httptest.NewRequest(method, "http://127.0.0.1"+pattern, strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		if change != nil {
			change(request)
		}
		recorder := httptest.NewRecorder()
		route.Handler(recorder, request, owner)
		return recorder
	}
	t.Fatalf("no route %s %s", method, pattern)
	return nil
}

func act(t *testing.T, api *API, action string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(actionRequest{Action: action})
	if err != nil {
		t.Fatal(err)
	}
	return ask(t, api, http.MethodPost, actionsPath, string(body))
}

func refusal(t *testing.T, recorder *httptest.ResponseRecorder) httpjson.ErrorDetail {
	t.Helper()
	var body httpjson.Error
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("%d %s: %v", recorder.Code, recorder.Body, err)
	}
	return body.Error
}

// ready is a device with version 2 downloaded and nothing running.
func ready() systemupdate.Status {
	return systemupdate.Status{
		Phase: systemupdate.PhaseReady, Current: "1", Candidate: "2", Settings: systemupdate.DefaultSettings(),
	}
}

// busyUpdater is the service a moment after its state was read: an operation
// started in between, and it refuses the request.
type busyUpdater struct{ decliningUpdater }

func (u *busyUpdater) RequestSystemUpdate(_ context.Context, request systemupdate.Request) (systemupdate.Status, error) {
	u.requests = append(u.requests, request)
	return systemupdate.Status{}, systemupdate.ErrBusy
}

// brokenUpdater fails where an error is set, as the client of the Host Agent
// does when it cannot reach it.
type brokenUpdater struct {
	decliningUpdater
	read, request, settings error
}

func (u *brokenUpdater) SystemUpdate(ctx context.Context) (systemupdate.Status, error) {
	if u.read != nil {
		return systemupdate.Status{}, u.read
	}
	return u.decliningUpdater.SystemUpdate(ctx)
}

func (u *brokenUpdater) RequestSystemUpdate(ctx context.Context, request systemupdate.Request) (systemupdate.Status, error) {
	if u.request != nil {
		return systemupdate.Status{}, u.request
	}
	return u.decliningUpdater.RequestSystemUpdate(ctx, request)
}

func (u *brokenUpdater) SetSystemUpdateSettings(ctx context.Context, settings systemupdate.Settings) (systemupdate.Status, error) {
	if u.settings != nil {
		return systemupdate.Status{}, u.settings
	}
	return u.decliningUpdater.SetSystemUpdateSettings(ctx, settings)
}

// An install restarts the device's services, and a setting lets one start by
// itself, so both writes take only what internal/localorigin lets through: a
// request that names this device by address, from the desktop's own origin,
// with a JSON body. Each request here is carried out when it comes from the
// desktop.
func TestWritesMustComeFromTheLocalDesktop(t *testing.T) {
	elsewhere := map[string]func(*http.Request){
		"a name rebound to this device":    func(r *http.Request) { r.Host = "nas.attacker.example" },
		"a page of another origin":         func(r *http.Request) { r.Header.Set("Origin", "http://attacker.example") },
		"a form, which needs no preflight": func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
	}
	for _, write := range []struct{ method, pattern, body string }{
		{http.MethodPost, actionsPath, `{"action":"install"}`},
		{http.MethodPut, settingsPath, nightly},
	} {
		for name, change := range elsewhere {
			updater := &decliningUpdater{status: ready()}
			events := &recorder{}
			api := New(updater, nil, events, slog.New(slog.DiscardHandler))
			got := askFrom(t, api, write.method, write.pattern, write.body, change)
			if problem := refusal(t, got); got.Code != http.StatusForbidden || problem.Code != "forbidden" ||
				!strings.Contains(problem.Message, "must come from the local desktop") {
				t.Errorf("%s %s from %s = %d %s", write.method, write.pattern, name, got.Code, got.Body)
			}
			if len(updater.requests) != 0 || len(events.events) != 0 || updater.status.Settings != systemupdate.DefaultSettings() {
				t.Errorf("%s %s from %s: requests = %+v, events = %+v, settings = %+v; want nothing done",
					write.method, write.pattern, name, updater.requests, events.events, updater.status.Settings)
			}
			if got := ask(t, api, write.method, write.pattern, write.body); got.Code >= http.StatusBadRequest {
				t.Errorf("%s %s from the desktop = %d %s", write.method, write.pattern, got.Code, got.Body)
			}
		}
	}
}

// An updater that fails, as when the Host Agent cannot be reached, is an
// update that is unavailable: nothing is answered from a state that was not
// read, and nothing is written to the activity record.
func TestAnUpdaterThatFailsIsUnavailable(t *testing.T) {
	unreachable := errors.New("dial unix /run/a-nas/host-agent.sock: connect: connection refused")
	for _, tc := range []struct {
		name                  string
		updater               *brokenUpdater
		method, pattern, body string
	}{
		{"reading the state", &brokenUpdater{read: unreachable}, http.MethodGet, statePath, ""},
		{"reading the state before an action", &brokenUpdater{read: unreachable}, http.MethodPost, actionsPath, `{"action":"check"}`},
		{"asking for an action", &brokenUpdater{request: unreachable}, http.MethodPost, actionsPath, `{"action":"install"}`},
		{"saving the settings", &brokenUpdater{settings: unreachable}, http.MethodPut, settingsPath, nightly},
	} {
		tc.updater.status = ready()
		events := &recorder{}
		api := New(tc.updater, nil, events, slog.New(slog.DiscardHandler))
		got := ask(t, api, tc.method, tc.pattern, tc.body)
		if problem := refusal(t, got); got.Code != http.StatusServiceUnavailable || problem.Code != "update_unavailable" {
			t.Errorf("%s = %d %s", tc.name, got.Code, got.Body)
		}
		if len(events.events) != 0 {
			t.Errorf("%s wrote to the activity record: %+v", tc.name, events.events)
		}
	}
}

func TestWithoutAnUpdaterEveryRouteSaysTheUpdateIsUnavailable(t *testing.T) {
	api := New(nil, nil, &recorder{}, slog.New(slog.DiscardHandler))
	for _, route := range api.Routes() {
		got := ask(t, api, route.Method, route.Pattern, `{"action":"check"}`)
		if problem := refusal(t, got); got.Code != http.StatusServiceUnavailable || problem.Code != "update_unavailable" {
			t.Errorf("%s %s without an updater = %d %s", route.Method, route.Pattern, got.Code, got.Body)
		}
	}
}

// The service's own requests, the timer's tick and the run after a boot, are
// not the page's to ask for. A body that cannot be read is refused with the
// same status and code, so the message is checked too.
func TestOnlyThePagesActionsArePassedOn(t *testing.T) {
	updater := &decliningUpdater{status: ready()}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	for _, action := range []string{systemupdate.RequestTick, systemupdate.RequestBoot, "remove", ""} {
		got := act(t, api, action)
		if problem := refusal(t, got); got.Code != http.StatusBadRequest || problem.Code != "invalid_request" ||
			!strings.Contains(problem.Message, "the action is check, download, install, revert or restart") {
			t.Errorf("the action %q = %d %s", action, got.Code, got.Body)
		}
	}
	if len(updater.requests) != 0 || len(events.events) != 0 {
		t.Fatalf("requests = %+v, events = %+v; want none passed on or recorded", updater.requests, events.events)
	}
}

// While the service runs, a request is refused as busy before it is passed
// on, also one the state has something for: here a check runs while version
// 2 is ready to install.
func TestARequestWhileTheServiceRunsIsBusyAndNotPassedOn(t *testing.T) {
	status := ready()
	status.Running = true
	updater := &decliningUpdater{status: status}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	for _, action := range []string{systemupdate.RequestCheck, systemupdate.RequestInstall} {
		got := act(t, api, action)
		if problem := refusal(t, got); got.Code != http.StatusConflict || problem.Code != "update_busy" {
			t.Errorf("%s while the service runs = %d %s", action, got.Code, got.Body)
		}
	}
	if len(updater.requests) != 0 || len(events.events) != 0 {
		t.Fatalf("requests = %+v, events = %+v; want none passed on or recorded", updater.requests, events.events)
	}
}

// An operation that started after the state was read makes the service
// refuse the request: that is busy as well, not an update that is
// unavailable, and nothing is written to the activity record.
func TestARequestTheServiceRefusesAsBusyIsBusy(t *testing.T) {
	updater := &busyUpdater{decliningUpdater{status: ready()}}
	events := &recorder{}
	api := New(updater, nil, events, slog.New(slog.DiscardHandler))
	got := act(t, api, systemupdate.RequestInstall)
	if problem := refusal(t, got); got.Code != http.StatusConflict || problem.Code != "update_busy" {
		t.Fatalf("an install the service refuses as busy = %d %s", got.Code, got.Body)
	}
	if len(updater.requests) != 1 || len(events.events) != 0 {
		t.Fatalf("requests = %+v, events = %+v; want the request passed on once and not recorded", updater.requests, events.events)
	}
}
