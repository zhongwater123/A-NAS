package protocol

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's tools on the assistant socket (#887 12e): the table the
// MCP server lists, from the one source; a call of one, which answers the
// model a result whatever it wrote (决策 2, 10), and only for the caller's
// own round.
func TestTheAssistantSocketServesTheFilmPagesTools(t *testing.T) {
	var sample struct {
		List string `json:"list"`
		Path string `json:"path"`
	}
	readAssistantSample(t, "tool-calls.json", &sample)
	store, api, _ := newAssistantAPI(t)
	socket := Assistant(store, testLogger())
	ask := func(user, method, path, body string) (int, map[string]any) {
		t.Helper()
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: user, Username: strings.TrimPrefix(user, "user:")}))
		recorder := httptest.NewRecorder()
		socket.ServeHTTP(recorder, request)
		var answer map[string]any
		_ = json.Unmarshal(recorder.Body.Bytes(), &answer)
		return recorder.Code, answer
	}
	listMethod, listPath, _ := strings.Cut(sample.List, " ")
	status, listed := ask("user:alice", listMethod, listPath, "")
	table, err := domain.AssistantToolTable()
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	tools, _ := listed["tools"].([]any)
	for _, tool := range tools {
		fields, _ := tool.(map[string]any)
		name, _ := fields["name"].(string)
		names = append(names, name)
		if fields["description"] == "" || fields["inputSchema"] == nil || fields["readOnly"] != true {
			t.Fatalf("tool %v", fields)
		}
	}
	if status != http.StatusOK || listed["version"] != table.Version || !slices.Equal(names, table.Names()) {
		t.Fatalf("listed %d %v", status, listed)
	}

	got := sendAs(t, api, "user:alice", http.MethodPost, InternalPrefix+"/assistant/rounds", `{"projectId":"sample","text":"撤销"}`)
	var round struct {
		Token string `json:"token"`
	}
	if got.Code != http.StatusCreated || json.Unmarshal(got.Body.Bytes(), &round) != nil {
		t.Fatalf("registering = %d %s", got.Code, got.Body)
	}
	callMethod, callPath, _ := strings.Cut(sample.Path, " ")
	call := func(user, name, body string) (int, map[string]any) {
		return ask(user, callMethod, strings.Replace(callPath, "{name}", name, 1), body)
	}
	for _, c := range []struct{ why, user, name, body, status string }{
		{"not JSON", "user:alice", "reply", "not json", domain.ToolStatusRejected},
		{"no such tool", "user:alice", "replace_shot", `{"token":"` + round.Token + `"}`, domain.ToolStatusRejected},
		{"another member's round", "user:bob", "reply", `{"token":"` + round.Token + `","kind":"guide","category":"undo"}`, domain.ToolStatusRejected},
		{"settled", "user:alice", "reply", `{"token":"` + round.Token + `","kind":"guide","category":"undo"}`, domain.ToolStatusAccepted},
		{"after it settled", "user:alice", "reply", `{"token":"` + round.Token + `","kind":"fallback"}`, domain.ToolStatusRoundOver},
	} {
		code, answer := call(c.user, c.name, c.body)
		if code != http.StatusOK || answer["status"] != c.status || answer["message"] == "" {
			t.Fatalf("%s: %d %v", c.why, code, answer)
		}
	}
}
