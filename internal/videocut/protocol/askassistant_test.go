package protocol

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// modelStandIn stands in for the member's planning instance and its model:
// it reads the round's token in the prompt, calls the tool a test gives
// through VideoCut's store, as the MCP server does, and reports the call
// done as Hermes would.
type modelStandIn struct {
	store     *app.Store
	tool      string
	arguments map[string]any
	turn      AssistantTurn
	asked     int
	account   string
	settled   bool
}

var tokenInPrompt = regexp.MustCompile(`token：([0-9a-f]+)`)

func (m *modelStandIn) Ask(ctx context.Context, account, prompt string, settled func(context.Context) (bool, error)) AssistantTurn {
	m.asked++
	m.account = account
	connected := time.Now()
	submitted := connected.Add(time.Millisecond)
	turn := m.turn
	if turn.Reason == "" {
		turn.Connected, turn.Submitted = &connected, &submitted
	}
	if m.tool != "" {
		arguments := map[string]any{"token": tokenInPrompt.FindStringSubmatch(prompt)[1]}
		for key, value := range m.arguments {
			arguments[key] = value
		}
		encoded, _ := json.Marshal(arguments)
		if _, err := m.store.CallAssistantTool(ctx, "user:alice", m.tool, encoded); err != nil {
			panic(err)
		}
		done, err := settled(ctx)
		if err != nil {
			panic(err)
		}
		m.settled = done
	}
	return turn
}

// anas-api answers the page's sentence by asking the member's model: the
// round registered with VideoCut, its token in the prompt, the round read
// after the tool call and ended with when the instance was reached and the
// prompt handed in; the reply the tool settled is the page's (#887 12e).
func TestThePagesSentenceIsAskedOfTheMembersModel(t *testing.T) {
	store, api, root := newAssistantAPI(t)
	if err := app.WriteDemoSample(filepath.Join(root, app.SampleDir)); err != nil {
		t.Fatal(err)
	}
	ask := func(model *modelStandIn, body string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodPost, PathPrefix+"/projects/sample/assistant", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.SetPathValue("projectID", "sample")
		recorder := httptest.NewRecorder()
		AskAssistant(model, api, testLogger())(recorder, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
		return recorder
	}
	database, err := sqlitedb.Open(filepath.Join(root, db.DatabaseName), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	kept := func(column string) string {
		t.Helper()
		var value sql.NullString
		if err := database.QueryRowContext(t.Context(), "SELECT "+column+" FROM assistant_messages ORDER BY created_at DESC, rowid DESC LIMIT 1").Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value.String
	}

	model := &modelStandIn{store: store, tool: "reply", arguments: map[string]any{"kind": "unsupported", "category": "merge"}, turn: AssistantTurn{Finished: true}}
	got := ask(model, `{"text":"把这两镜合并","slot":2}`)
	var reply domain.AssistantReply
	if got.Code != http.StatusOK || json.Unmarshal(got.Body.Bytes(), &reply) != nil || reply.Kind != domain.AssistantUnsupported || reply.Category != "merge" {
		t.Fatalf("settled: %d %s", got.Code, got.Body)
	}
	if !model.settled || model.account != "alice" || reply.ID != kept("id") {
		t.Fatalf("the model %+v, reply %s, kept %s", model, reply.ID, kept("id"))
	}
	var timings app.AssistantTimings
	if err := json.Unmarshal([]byte(kept("timings_json")), &timings); err != nil || timings.Connected == nil || timings.Submitted == nil || timings.Calls != 1 {
		t.Fatalf("timings %s", kept("timings_json"))
	}
	if versions := kept("versions_json"); !strings.Contains(versions, domain.AssistantPromptVersion) || !strings.Contains(versions, `"instance":"plan"`) {
		t.Fatalf("versions %s", versions)
	}

	// The model only wrote words: fallback, kept as no_tool.
	got = ask(&modelStandIn{store: store, turn: AssistantTurn{Finished: true}}, `{"text":"你好"}`)
	if got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"kind":"fallback"`) || kept("error") != "no_tool" {
		t.Fatalf("words alone: %d %s, kept %q", got.Code, got.Body, kept("error"))
	}

	// The model could not be used: 503, the round kept with why.
	got = ask(&modelStandIn{store: store, turn: AssistantTurn{Reason: "timeout"}}, `{"text":"撤销"}`)
	if got.Code != http.StatusServiceUnavailable || errorCode(t, got) != AssistantUnavailable || kept("unavailable_reason") != "timeout" || kept("ended_at") == "" {
		t.Fatalf("unavailable: %d %s, kept %q", got.Code, got.Body, kept("unavailable_reason"))
	}

	// VideoCut refuses the round: its answer, the model never asked.
	refused := &modelStandIn{store: store}
	if got := ask(refused, `{"text":"撤销","slot":0}`); got.Code != http.StatusBadRequest || errorCode(t, got) != "validation_failed" || refused.asked != 0 {
		t.Fatalf("refused: %d %s, asked %d", got.Code, got.Body, refused.asked)
	}
	request := httptest.NewRequest(http.MethodPost, PathPrefix+"/projects/venus:NOSUCH/assistant", strings.NewReader(`{"text":"撤销"}`))
	request.Header.Set("Content-Type", "application/json")
	request.SetPathValue("projectID", "venus:NOSUCH")
	recorder := httptest.NewRecorder()
	AskAssistant(refused, api, testLogger())(recorder, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
	if recorder.Code != http.StatusNotFound || refused.asked != 0 {
		t.Fatalf("no such project: %d %s", recorder.Code, recorder.Body)
	}
}
