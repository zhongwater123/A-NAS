package workspaceservice_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/workspace"
	"github.com/zhongwater123/A-NAS/internal/workspaceapi"
	"github.com/zhongwater123/A-NAS/internal/workspaceservice"
)

// tokenDirectory is a Host Agent lookup that knows one agent token and can
// be made to fail.
type tokenDirectory struct {
	known string
	fails error
}

func (tokenDirectory) ResolveSessionUser(context.Context, string) (accountid.SessionUser, error) {
	return accountid.SessionUser{}, accountid.ErrSessionNotFound
}

func (tokenDirectory) ActiveProfiles(context.Context) ([]accountid.Profile, error) { return nil, nil }

func (tokenDirectory) AccountDeletion(context.Context, string) (accountid.AccountDeletion, error) {
	return accountid.AccountDeletion{}, nil
}

func (d tokenDirectory) ResolveAgentToken(_ context.Context, token, scope string) (accountid.AgentTokenUser, error) {
	if d.fails != nil {
		return accountid.AgentTokenUser{}, d.fails
	}
	if token != d.known || scope != accountid.AgentScopeWorkspace {
		return accountid.AgentTokenUser{}, accountid.ErrAgentTokenNotFound
	}
	return accountid.AgentTokenUser{
		UserID: "user:alice", Username: "alice", Role: accountid.RoleMember,
		TokenID: "agent:alice", TokenName: "办公电脑", TokenKind: "claude-code",
	}, nil
}

func (tokenDirectory) AgentTokenByID(context.Context, string, string) (accountid.AgentTokenUser, error) {
	return accountid.AgentTokenUser{}, accountid.ErrAgentTokenNotFound
}

// The service confirms an agent's token itself, whatever the Product Service
// that forwarded it said: a token the Host Agent does not know is refused as
// a token, not reported as an outage, and nothing behind is called.
func TestTheServiceConfirmsAnAgentsTokenItself(t *testing.T) {
	const token = "anas_agent_known"
	serve := func(directory tokenDirectory, sent string) (*httptest.ResponseRecorder, *workspace.Caller) {
		var reached *workspace.Caller
		next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if caller, ok := workspace.CallerFrom(r.Context()); ok {
				reached = &caller
			} else {
				reached = &workspace.Caller{}
			}
			w.WriteHeader(http.StatusNoContent)
		})
		handler := workspaceservice.Authenticate(directory, slog.New(slog.NewTextHandler(io.Discard, nil)), next)
		request := httptest.NewRequest(http.MethodPost, workspaceapi.MCPPath, nil)
		request.Header.Set(workspaceapi.AgentTokenHeader, sent)
		request.Header.Set(workspaceapi.OriginHeader, "http://nas.test")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response, reached
	}
	answer := func(response *httptest.ResponseRecorder) string {
		var body struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(response.Body.Bytes(), &body)
		return body.Error.Code
	}

	if got, reached := serve(tokenDirectory{known: token}, "anas_agent_forged"); got.Code != http.StatusUnauthorized || answer(got) != "authentication_required" || reached != nil {
		t.Fatalf("a token the Host Agent does not know = %d %s, reached %+v", got.Code, got.Body.String(), reached)
	}
	if got, reached := serve(tokenDirectory{known: token, fails: errors.New("the Host Agent is down")}, token); got.Code != http.StatusServiceUnavailable || answer(got) != workspaceapi.Unavailable || reached != nil {
		t.Fatalf("a lookup that failed = %d %s, reached %+v", got.Code, got.Body.String(), reached)
	}
	got, reached := serve(tokenDirectory{known: token}, token)
	if got.Code != http.StatusNoContent || reached == nil {
		t.Fatalf("a token the Host Agent knows = %d %s", got.Code, got.Body.String())
	}
	want := workspace.Caller{
		Actor:  workspace.Actor{AccountID: "user:alice", Name: "alice"},
		Via:    workspace.Via{Kind: workspace.ViaClaudeCode, Name: "办公电脑", TokenID: "agent:alice"},
		Origin: "http://nas.test",
	}
	if *reached != want || !reached.Agent() {
		t.Fatalf("the caller behind the token = %+v, want %+v", *reached, want)
	}
}
