package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/assistantkey"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestGatewaySettingsAndInferenceStaySeparate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sealed")
	wrap := bytes.Repeat([]byte{7}, 32)
	const sample = "fictional-trial-credential"
	count := 0
	transport := transportFunc(func(r *http.Request) (*http.Response, error) {
		count++
		if r.URL.Scheme != "https" || r.URL.Host != "api.deepseek.com" || r.URL.RawQuery != "" || r.Header.Get("Cookie") != "" {
			t.Fatal("unexpected upstream request")
		}
		code := http.StatusOK
		if r.Header.Get("Authorization") != "Bearer "+sample {
			code = http.StatusUnauthorized
		}
		return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})
	v, err := openVault(path, wrap, transport)
	if err != nil {
		t.Fatal(err)
	}
	update := func(method, key string) assistantkey.State {
		t.Helper()
		state, err := v.update(context.Background(), method, key)
		if err != nil {
			t.Fatal(err)
		}
		return state
	}
	if update(http.MethodGet, "").Configured {
		t.Fatal("unexpected preconfigured key")
	}
	r := httptest.NewRecorder()
	v.settings(r, httptest.NewRequest(http.MethodPut, "/key", strings.NewReader(sample)))
	if r.Code != 200 || strings.Contains(r.Body.String(), sample) || !strings.Contains(r.Body.String(), "accepted") {
		t.Fatal("settings response")
	}
	sealed, err := os.ReadFile(path)
	if err != nil || bytes.Contains(sealed, []byte(sample)) {
		t.Fatal("expected encrypted storage")
	}
	if update(http.MethodPut, "invalid-test-credential").Check != assistantkey.Refused || update(http.MethodPost, "").Check != assistantkey.Accepted {
		t.Fatal("replacement lost prior key")
	}
	sealed[0] ^= 1
	if err = os.WriteFile(path, sealed, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = openVault(path, wrap, transport); err == nil {
		t.Fatal("accepted modified state")
	}
	update(http.MethodPut, sample)
	v, err = openVault(path, wrap, transport)
	if err != nil || update(http.MethodGet, "").Check != assistantkey.Accepted {
		t.Fatal("reload failed")
	}
	query := func(route string) int {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, route, strings.NewReader(`{"model":"deepseek-flash","messages":[{"role":"user","content":"test"}]}`))
		req.Header.Set("Authorization", "Bearer caller")
		req.Header.Set("Cookie", "private=test")
		v.model(w, req)
		return w.Code
	}
	before := count
	if query("/key") != 404 || query("/v1/other") != 404 || count != before {
		t.Fatal("unexpected forward")
	}
	if query("/v1/chat/completions?ignored=1") != 200 || count != before+1 {
		t.Fatal("inference failed")
	}
	if update(http.MethodDelete, "").Configured || query("/v1/chat/completions") != 401 {
		t.Fatal("key still active")
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("credential still on disk")
	}
}

func TestTextPlan(t *testing.T) {
	for _, tc := range []struct {
		content string
		want    bool
	}{
		{`"travel"`, true},
		{`null`, true},
		{`[{"type":"text","text":"travel"}]`, true},
		{`[{"type":"image_url","image_url":{"url":"https://example.invalid/image"}}]`, false},
		{`"DATA:image/png;base64,test"`, false},
		{`{"type":"file"}`, false},
	} {
		raw := `{"model":"deepseek-flash","messages":[{"role":"user","content":` + tc.content + `}]}`
		if textPlan([]byte(raw)) != tc.want {
			t.Errorf("unexpected content handling for %s", tc.content)
		}
	}
}
