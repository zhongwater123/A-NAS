package workspacemcp_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/zhongwater123/A-NAS/internal/workspace"
	"github.com/zhongwater123/A-NAS/internal/workspacemcp"
)

const transferPath = "/api/v1/workspace/transfers/"

func newEndpoint(t *testing.T) (*workspace.Store, http.Handler) {
	t.Helper()
	store, err := workspace.Open(t.TempDir(), workspace.Options{Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, workspacemcp.New(store, workspacemcp.Options{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), TransferPath: transferPath})
}

var (
	alice       = workspace.Actor{AccountID: "user:alice", Name: "Alice"}
	alicesAgent = workspace.Caller{Actor: alice, Via: workspace.Via{Kind: workspace.ViaClaudeCode, Name: "办公电脑", TokenID: "agent:alice"}, Origin: "http://nas.test"}
)

// The endpoint serves agents only, whoever mounted it: the tools act for the
// member behind the token, and a desktop session names no token.
func TestTheEndpointServesOnlyAConfirmedAgent(t *testing.T) {
	_, endpoint := newEndpoint(t)
	ping := func(caller *workspace.Caller) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, "/api/v1/workspace/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		if caller != nil {
			request = request.WithContext(workspace.WithCaller(request.Context(), *caller))
		}
		response := httptest.NewRecorder()
		endpoint.ServeHTTP(response, request)
		return response
	}
	if got := ping(nil); got.Code != http.StatusUnauthorized {
		t.Fatalf("a call nobody is confirmed for = %d %s", got.Code, got.Body.String())
	}
	if got := ping(&workspace.Caller{Actor: alice, Via: workspace.Web}); got.Code != http.StatusUnauthorized {
		t.Fatalf("a desktop session's call = %d %s", got.Code, got.Body.String())
	}
	if got := ping(&alicesAgent); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"result"`) {
		t.Fatalf("an agent's call = %d %s", got.Code, got.Body.String())
	}
}

// An upload that replaces a page names the version it replaces, or two
// agents' rewrites of one page would both go through; a link is made only
// then.
func TestAnUploadOverAPageNeedsItsBaseVersion(t *testing.T) {
	ctx := context.Background()
	store, endpoint := newEndpoint(t)
	page, err := store.CreatePage(ctx, alice, "a.html", []byte("<title>A</title>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		endpoint.ServeHTTP(w, r.WithContext(workspace.WithCaller(r.Context(), alicesAgent)))
	}))
	t.Cleanup(server.Close)
	session, err := mcp.NewClient(&mcp.Implementation{Name: "test-agent", Version: "1"}, nil).
		Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL, DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	upload := func(arguments map[string]any) string {
		t.Helper()
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "workspace_upload", Arguments: arguments})
		if err != nil {
			t.Fatal(err)
		}
		return result.Content[0].(*mcp.TextContent).Text
	}

	for name, arguments := range map[string]map[string]any{
		"no base version": {"page": page.ID, "note": "重写"},
		"base version 0":  {"page": page.ID, "base_version": 0, "note": "重写"},
		"base version -1": {"page": page.ID, "base_version": -1, "note": "重写"},
	} {
		if said := upload(arguments); !strings.Contains(said, "give base_version") || strings.Contains(said, transferPath) {
			t.Errorf("an upload over a page with %s: %s", name, said)
		}
	}
	if said := upload(map[string]any{"page": page.ID, "base_version": 1, "note": "重写"}); !strings.Contains(said, "http://nas.test"+transferPath) {
		t.Fatalf("an upload over v1: %s", said)
	}
	if said := upload(map[string]any{"note": "新页面"}); !strings.Contains(said, "http://nas.test"+transferPath) {
		t.Fatalf("an upload of a new page: %s", said)
	}
}
