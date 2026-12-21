package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/assistantkey"
)

func TestTrialKeyOverPrivateSocket(t *testing.T) {
	path := filepath.Join(t.TempDir(), "key.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/key" {
			t.Errorf("unexpected route %s", r.URL.Path)
		}
		state := assistantkey.State{Gateway: assistantkey.Stopped}
		switch r.Method {
		case http.MethodPost, http.MethodPut:
			state = assistantkey.State{Configured: true, Gateway: assistantkey.Running, Check: assistantkey.Accepted}
		case http.MethodDelete, http.MethodGet:
		default:
			t.Errorf("unexpected method %s", r.Method)
		}
		if (r.ContentLength > 0) != (r.Method == http.MethodPut) {
			t.Error("only the save request should carry a key")
		}
		_ = json.NewEncoder(w).Encode(state)
	}))
	_ = server.Listener.Close()
	server.Listener = ln
	server.Start()
	defer server.Close()
	k := newTrialKey(path)
	if s, err := k.AssistantKey(t.Context()); err != nil || s.Configured {
		t.Fatal("state", err)
	}
	if s, err := k.SetAssistantKey(t.Context(), "local-test-fixture"); err != nil || s.Check != assistantkey.Accepted {
		t.Fatal("save", err)
	}
	if s, err := k.CheckAssistantKey(t.Context()); err != nil || !s.Configured {
		t.Fatal("probe", err)
	}
	if s, err := k.DeleteAssistantKey(t.Context()); err != nil || s.Configured {
		t.Fatal("delete", err)
	}
}

func TestSingleMemberTrial(t *testing.T) {
	h := singleMemberTrial(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	for _, tc := range []struct {
		method, path string
		code         int
	}{
		{"POST", "/api/v1/setup/admin", 204},
		{"GET", "/api/v1/users", 204},
		{"POST", "/api/v1/users", 403},
		{"POST", "/api/v1/%75sers", 403},
		{"POST", "/api/v1/videocut/projects", 204},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.code {
			t.Fatalf("%s %s got %d", tc.method, tc.path, w.Code)
		}
	}
}
