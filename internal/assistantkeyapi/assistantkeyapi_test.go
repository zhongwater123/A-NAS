package assistantkeyapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/assistantkeyapi"
)

// keeper stands in for the Host Agent: DeepSeek's verdict on a key saved is check, and a
// refused key is not kept (#952 P0-9).
type keeper struct {
	configured bool
	check      string
	checked    int
}

func (k *keeper) state() assistantkey.State {
	return assistantkey.State{Configured: k.configured, Gateway: assistantkey.Running}
}

func (k *keeper) AssistantKey(context.Context) (assistantkey.State, error) { return k.state(), nil }

func (k *keeper) CheckAssistantKey(context.Context) (assistantkey.State, error) {
	k.checked++
	state := k.state()
	state.Check = k.check
	return state, nil
}

func (k *keeper) SetAssistantKey(context.Context, string) (assistantkey.State, error) {
	if k.check != assistantkey.Refused {
		k.configured = true
	}
	state := k.state()
	state.Check = k.check
	return state, nil
}

func (k *keeper) DeleteAssistantKey(context.Context) (assistantkey.State, error) {
	k.configured = false
	return k.state(), nil
}

func serve(t *testing.T, api *assistantkeyapi.API, method, body string) *httptest.ResponseRecorder {
	t.Helper()
	for _, route := range api.Routes() {
		if route.Method != method {
			continue
		}
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(method, assistantkeyapi.Path, strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		route.Handler(recorder, request, accounts.Session{User: accounts.User{Username: "admin"}})
		return recorder
	}
	t.Fatalf("no %s route", method)
	return nil
}

const save = `{"key":"sk-0123456789abcdef0123456789abcdef","acknowledged":true}`

func TestAKeyDeepSeekRefusesIsNotSavedAndSaysSo(t *testing.T) {
	k := &keeper{check: assistantkey.Refused}
	api := assistantkeyapi.New(k, nil)
	answer := serve(t, api, http.MethodPut, save)
	var failure struct {
		Error struct{ Code string } `json:"error"`
	}
	if answer.Code != http.StatusBadRequest || json.Unmarshal(answer.Body.Bytes(), &failure) != nil || failure.Error.Code != "key_refused" {
		t.Fatalf("PUT = %d %s", answer.Code, answer.Body)
	}
	if k.configured {
		t.Fatal("the refused key was kept")
	}
}

func TestAKeyThatCouldNotBeCheckedIsSavedAndSaysSo(t *testing.T) {
	k := &keeper{check: assistantkey.Unverified}
	answer := serve(t, assistantkeyapi.New(k, nil), http.MethodPut, save)
	var state assistantkey.State
	if answer.Code != http.StatusOK || json.Unmarshal(answer.Body.Bytes(), &state) != nil ||
		!state.Configured || state.Check != assistantkey.Unverified {
		t.Fatalf("PUT = %d %s", answer.Code, answer.Body)
	}
}

// The page's state asks DeepSeek about the key saved: one saved before the check, or revoked
// since, says it is refused.
func TestThePagesStateChecksTheKeySaved(t *testing.T) {
	k := &keeper{configured: true, check: assistantkey.Refused}
	answer := serve(t, assistantkeyapi.New(k, nil), http.MethodGet, "")
	var state assistantkey.State
	if answer.Code != http.StatusOK || json.Unmarshal(answer.Body.Bytes(), &state) != nil ||
		state.Check != assistantkey.Refused || k.checked != 1 {
		t.Fatalf("GET = %d %s, checked %d", answer.Code, answer.Body, k.checked)
	}
}

func TestCheckOf(t *testing.T) {
	for status, want := range map[int]string{200: assistantkey.Accepted, 401: assistantkey.Refused, 403: assistantkey.Unverified,
		404: assistantkey.Unverified, 429: assistantkey.Unverified, 502: assistantkey.Unverified} {
		if got := assistantkey.CheckOf(status); got != want {
			t.Errorf("CheckOf(%d) = %s, want %s", status, got, want)
		}
	}
}
