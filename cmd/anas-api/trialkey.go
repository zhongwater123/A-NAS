package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// trialKey connects only to the private settings socket, never the model socket.
// The webOS administrator and acknowledgement checks remain in assistantkeyapi.
type trialKey struct{ client *http.Client }

func newTrialKey(path string) *trialKey {
	return &trialKey{client: &http.Client{
		Timeout:       20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		}, IdleConnTimeout: time.Minute},
	}}
}

func (t *trialKey) state(ctx context.Context, method, key string) (assistantkey.State, error) {
	var state assistantkey.State
	req, err := http.NewRequestWithContext(ctx, method, "http://settings/key", strings.NewReader(key))
	if err != nil {
		return state, err
	}
	resp, err := t.client.Do(req)
	if err != nil {
		return state, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return state, errors.New("trial gateway unavailable")
	}
	err = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&state)
	return state, err
}
func (t *trialKey) AssistantKey(ctx context.Context) (assistantkey.State, error) {
	return t.state(ctx, http.MethodGet, "")
}
func (t *trialKey) CheckAssistantKey(ctx context.Context) (assistantkey.State, error) {
	return t.state(ctx, http.MethodPost, "")
}
func (t *trialKey) SetAssistantKey(ctx context.Context, k string) (assistantkey.State, error) {
	return t.state(ctx, http.MethodPut, k)
}
func (t *trialKey) DeleteAssistantKey(ctx context.Context) (assistantkey.State, error) {
	return t.state(ctx, http.MethodDelete, "")
}

// The trial has one isolated planning home. Only the first administrator
// created via setup may use it, including after an API restart.
func singleMemberTrial(next http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/users", func(w http.ResponseWriter, _ *http.Request) {
		httpjson.WriteError(w, http.StatusForbidden, "forbidden", "this trial is for a single administrator")
	})
	mux.Handle("/", next)
	return mux
}
