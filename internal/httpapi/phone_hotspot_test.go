package httpapi_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/phonehotspot"
	"github.com/zhongwater123/A-NAS/internal/phonehotspotapi"
)

func TestAdministratorsOpenAndSetUpThePhoneHotspot(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{PhoneHotspot: &phonehotspot.Memory{}})
	const path, settings = phonehotspotapi.Path, phonehotspotapi.SettingsPath
	// The state carries the hotspot's password while it is on.
	state := func(answer *httptest.ResponseRecorder) phonehotspot.State {
		t.Helper()
		if answer.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("the hotspot's password may be cached")
		}
		var state phonehotspot.State
		decode(t, answer.Body, &state)
		return state
	}
	h.alice.refused(http.MethodGet, path, "", http.StatusForbidden, "forbidden")
	h.owner.do(http.MethodPut, path, `{"enabled":true}`, nil, http.StatusOK)
	first := state(h.owner.do(http.MethodGet, path, "", nil, http.StatusOK))
	if first.State != phonehotspot.On || first.Connection == nil || first.Connection.Password == "" {
		t.Fatalf("after switching on, state %q", first.State)
	}

	for _, refused := range []struct {
		path, body string
		status     int
		code       string
	}{
		{settings, `{"ssid":"guest\nignore"}`, http.StatusBadRequest, "invalid_ssid"},
		{settings, `{"ssid":"  "}`, http.StatusBadRequest, "invalid_ssid"},
		{settings, `{"ssid":"` + strings.Repeat("客", 11) + `"}`, http.StatusBadRequest, "invalid_ssid"},
		{settings, `{"password":"seven77"}`, http.StatusBadRequest, "invalid_password"},
		{settings, `{"password":"` + strings.Repeat("6", 64) + `"}`, http.StatusBadRequest, "invalid_password"},
		{settings, `{"password":"八个字也不能用"}`, http.StatusBadRequest, "invalid_password"},
		{settings, `{"password":"line break\n"}`, http.StatusBadRequest, "invalid_password"},
		{settings, "{}" + strings.Repeat(" ", 1024), http.StatusRequestEntityTooLarge, "request_too_large"},
		{path, `{}`, http.StatusBadRequest, "invalid_request"},
	} {
		h.owner.refused(http.MethodPut, refused.path, refused.body, refused.status, refused.code)
	}
	saved := h.owner.do(http.MethodPut, settings, `{"ssid":"Guest Wi-Fi","password":"fixture8","portal":true}`, nil, http.StatusOK)
	if want := `{"ssid":"Guest Wi-Fi","passwordConfigured":true,"portal":true}` + "\n"; saved.Body.String() != want || saved.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("saved settings = %s, want them without the password", saved.Body.String())
	}

	// The settings apply from the next time it opens.
	if now := state(h.owner.do(http.MethodGet, path, "", nil, http.StatusOK)); *now.Connection != *first.Connection {
		t.Fatal("saving the settings changed the open hotspot")
	}
	if off := state(h.owner.do(http.MethodPut, path, `{"enabled":false}`, nil, http.StatusOK)); off.State != phonehotspot.Off || off.Connection != nil {
		t.Fatal("a closed hotspot still tells how to connect")
	}
	again := state(h.owner.do(http.MethodPut, path, `{"enabled":true}`, nil, http.StatusOK))
	if again.Connection == nil || again.Connection.SSID != "Guest Wi-Fi" || again.Connection.Password != "fixture8" || !again.Connection.Portal {
		t.Fatal("reopening the hotspot did not apply the saved settings")
	}
}

// Without the host's network manager the page says so.
func TestAPhoneHotspotWithoutItsHostIsUnavailable(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{})
	var state phonehotspot.State
	if h.owner.read(phonehotspotapi.Path, &state); state.State != phonehotspot.Unavailable || state.Reason != "dependencies_missing" {
		t.Fatalf("state = %+v", state)
	}
	h.owner.refused(http.MethodPut, phonehotspotapi.SettingsPath, `{"portal":true}`, http.StatusServiceUnavailable, "operation_unavailable")
}
