package httpapi_test

import (
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/assistantapi"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// assistantKeeper records whose assistant the product keeps running with
// which session.
type assistantKeeper struct{ calls []string }

func (k *assistantKeeper) Keep(user accounts.User, session string) {
	k.calls = append(k.calls, "keep "+user.Username+" "+session)
}
func (k *assistantKeeper) Forget(session string) { k.calls = append(k.calls, "forget "+session) }

// Signing in starts the member's assistant and keeps it running until they
// sign out, so that opening it does not wait for a cold start; loading the
// desktop again keeps it, also after the product restarted.
func TestSigningInKeepsTheMembersAssistantRunningUntilSigningOut(t *testing.T) {
	keeper := &assistantKeeper{}
	h := openHousehold(t, httpapi.ProductDependencies{AssistantKeeper: keeper})
	h.alice.do(http.MethodGet, "/api/v1/session", "", nil, http.StatusOK)
	h.alice.do(http.MethodDelete, "/api/v1/session", "", nil, http.StatusNoContent)
	session := h.alice.cookie.Value
	want := []string{"keep owner " + h.owner.cookie.Value, "keep alice " + session, "keep alice " + session, "forget " + session}
	if !slices.Equal(keeper.calls, want) {
		t.Fatalf("the product kept %q, want %q", keeper.calls, want)
	}
}

const assistantStored = "20261015_120000_abcdef"

// serveAssistantInstance stands in for alice's `hermes serve` on
// <dir>/alice.sock with the rows it really returns, behind Hermes's password
// login with her instance's secret.
func serveAssistantInstance(t *testing.T, dir string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "alice.token"), []byte("serve-token-alice\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(dir, "alice.sock"))
	if err != nil {
		t.Fatal(err)
	}
	const stored = "/api/sessions/" + assistantStored
	answers := map[string]string{
		"GET /api/sessions": `{"sessions":[{"id":"` + assistantStored + `","title":"计划","preview":"加一项","started_at":10.5,"last_active":20.25,"message_count":4,"hidden":0},
			{"id":"20261015_130000_aaaaaa","title":null,"preview":null,"started_at":30,"message_count":2}],"total":2}`,
		// The counters Hermes wants named in a write to the conversation.
		"GET " + stored + "/mutation-snapshot": `{"session_id":"` + assistantStored + `","exists":true,"runtime_revision":2,"runtime_generation":0}`,
		"PATCH " + stored:                      `{"ok":true,"title":"周末"}`,
		"DELETE " + stored:                     `{"ok":true}`,
		"GET " + stored + "/messages": `{"session_id":"` + assistantStored + `","messages":[
			{"id":1,"role":"user","content":"计划里加一项","timestamp":11},
			{"id":2,"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"read_file","arguments":"{}"}}]},
			{"id":3,"role":"tool","content":"{\"content\":\"# 计划\"}","tool_call_id":"c1"},
			{"id":4,"role":"assistant","content":"已提交，等你确认。","finish_reason":"stop"}],"pagination":{}}`,
		"GET /api/learning/graph": `{"nodes":[{"id":"family-trip","kind":"skill","category":"travel","createdBy":"learn","useCount":2,"timestamp":1800000000},
			{"id":"memory:memory:0:ab12","kind":"memory","memorySource":"memory","timestamp":1800000001}],
			"memory":[{"source":"memory","title":"简短","body":"alice 喜欢简短的回答","fingerprint":"ab12"}],"edges":[],"stats":{}}`,
		"GET /api/learning/node":    `{"ok":true,"kind":"skill","id":"family-trip","content":"# 出游计划"}`,
		"DELETE /api/learning/node": `{"ok":true}`,
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/auth/password-login" {
			http.SetCookie(w, &http.Cookie{Name: "hermes_session_at", Value: "access-alice", MaxAge: 43200, Path: "/"})
			_, _ = io.WriteString(w, `{"ok":true,"next":"/"}`)
			return
		}
		answer, ok := answers[r.Method+" "+r.URL.Path]
		if !ok || r.Header.Get("Authorization") != "Bearer access-alice" {
			http.Error(w, `{"detail":"Not found"}`, http.StatusNotFound)
			return
		}
		_, _ = io.WriteString(w, answer)
	}))
	server.Listener = listener
	server.Start()
	t.Cleanup(server.Close)
}

// Only alice has an assistant here: the administrator has none and never
// reaches hers.
func TestAssistantAPIReachesOnlyTheMembersOwnInstanceAndFollowsTheContract(t *testing.T) {
	// A short directory keeps the socket path within the unix socket limit.
	dir, err := os.MkdirTemp("", "as")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	serveAssistantInstance(t, dir)
	h := openHousehold(t, httpapi.ProductDependencies{Assistant: assistantapi.New(assistantapi.Options{
		Connector: assistantapi.NewSocketConnector(dir, dir), SocketDir: dir, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})})
	const assistant, stored = "/api/v1/assistant", "/api/v1/assistant/sessions/" + assistantStored
	says := func(reader resident, path, want string) {
		t.Helper()
		if got := reader.do(http.MethodGet, assistant+path, "", nil, http.StatusOK).Body.String(); !strings.Contains(got, want) {
			t.Errorf("GET %s = %s, want %s in it", path, got, want)
		}
	}
	says(h.alice, "/status", `"available":true`)
	says(h.owner, "/status", `"available":false`)
	h.owner.refused(http.MethodGet, assistant+"/sessions", "", http.StatusServiceUnavailable, "assistant_unavailable")

	says(h.alice, "/sessions", `"title":"计划"`)
	says(h.alice, "/sessions", `"id":"20261015_130000_aaaaaa","title":""`)
	says(h.alice, "/sessions/"+assistantStored+"/messages", "已提交，等你确认。")
	h.alice.refused(http.MethodGet, assistant+"/sessions/20261015_120000_ffffff/messages", "", http.StatusNotFound, "session_not_found")
	h.alice.do(http.MethodPatch, stored, `{"title":"周末"}`, nil, http.StatusOK)
	h.alice.do(http.MethodDelete, stored, "", nil, http.StatusNoContent)

	says(h.alice, "/approvals", `"approvals":[]`)
	h.alice.refused(http.MethodPost, assistant+"/approvals/req-1/confirm", "", http.StatusNotFound, "approval_not_found")
	says(h.alice, "/memory", "alice 喜欢简短的回答")
	says(h.alice, "/memory/items/family-trip", "# 出游计划")
	h.alice.do(http.MethodDelete, assistant+"/memory/items/family-trip", "", nil, http.StatusNoContent)
	h.alice.refused(http.MethodDelete, assistant+"/memory/items/not-learned", "", http.StatusNotFound, "memory_not_found")
	h.alice.do(http.MethodPost, assistant+"/memory/clear", `{"conversations":false}`, nil, http.StatusOK)

	// The gateway is a WebSocket; a plain request is told so.
	h.alice.do(http.MethodGet, assistant+"/ws", "", nil, http.StatusUpgradeRequired)

	h = h.at(httpapi.NewProduct(householdDependencies(h.accounts, httpapi.ProductDependencies{Assistant: assistantapi.New(assistantapi.Options{})})))
	h.alice.refused(http.MethodGet, assistant+"/status", "", http.StatusServiceUnavailable, "assistant_unavailable")
}
