package protocol

import (
	"context"
	"database/sql"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"path/filepath"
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
	left      []string
	warmed    []string
}

func (m *modelStandIn) Warm(_ context.Context, account, project, conversation string) {
	m.warmed = append(m.warmed, account+" "+project+" "+conversation)
}

func (m *modelStandIn) Leave(_ context.Context, account, project, conversation string) {
	m.left = append(m.left, account+" "+project+" "+conversation)
}

func (m *modelStandIn) Ask(ctx context.Context, account, _, _, token, _ string, settled func(context.Context) (bool, error)) AssistantTurn {
	m.asked++
	m.account = account
	connected := time.Now()
	submitted := connected.Add(time.Millisecond)
	turn := m.turn
	if turn.Reason == "" {
		turn.Connected, turn.Submitted = &connected, &submitted
	}
	if m.tool != "" {
		arguments := map[string]any{"token": token}
		maps.Copy(arguments, m.arguments)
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

// Leaving the film page removes the opening's conversation once VideoCut has
// checked the name; VideoCut itself keeps none, so without
// anas-api the page's leaving is nothing to remove (#887 12e, 决策 9).
func TestLeavingTheFilmPageRemovesTheOpeningsConversation(t *testing.T) {
	_, api, _ := newAssistantAPI(t)
	model := &modelStandIn{}
	leave := func(project, conversation string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodDelete, PathPrefix+"/projects/"+project+"/assistant/conversations/"+conversation, nil)
		request.SetPathValue("projectID", project)
		request.SetPathValue("conversationID", conversation)
		recorder := httptest.NewRecorder()
		LeaveAssistant(model, api)(recorder, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
		return recorder
	}
	if got := leave("sample", "page-0123456789abcdef"); got.Code != http.StatusNoContent || len(model.left) != 1 || model.left[0] != "alice sample page-0123456789abcdef" {
		t.Fatalf("left: %d %s, %v", got.Code, got.Body, model.left)
	}
	if got := leave("sample", "short"); got.Code != http.StatusBadRequest || len(model.left) != 1 {
		t.Fatalf("a name that is none: %d, %v", got.Code, model.left)
	}
	// The conversation was the member's, not the project's: a project that is
	// gone still has it removed.
	if got := leave("venus:NOSUCHPROJECT", "page-0123456789abcdef"); got.Code != http.StatusNoContent || len(model.left) != 2 || model.left[1] != "alice venus:NOSUCHPROJECT page-0123456789abcdef" {
		t.Fatalf("no such project: %d, %v", got.Code, model.left)
	}
	// Connecting ahead for an opening (warmVideoCutAssistantConversation):
	// the same name checked, then the member's instance reached.
	warm := func(conversation string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodPut, PathPrefix+"/projects/sample/assistant/conversations/"+conversation, nil)
		request.SetPathValue("projectID", "sample")
		request.SetPathValue("conversationID", conversation)
		recorder := httptest.NewRecorder()
		WarmAssistant(model, api)(recorder, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
		return recorder
	}
	if got := warm("page-0123456789abcdef"); got.Code != http.StatusNoContent || len(model.warmed) != 1 || model.warmed[0] != "alice sample page-0123456789abcdef" {
		t.Fatalf("warmed: %d %s, %v", got.Code, got.Body, model.warmed)
	}
	if got := warm("short"); got.Code != http.StatusBadRequest || len(model.warmed) != 1 {
		t.Fatalf("a name that is none warmed: %d, %v", got.Code, model.warmed)
	}
	// VideoCut alone answers it as done.
	if got := sendAs(t, api, "user:alice", http.MethodDelete, PathPrefix+"/projects/sample/assistant/conversations/page-0123456789abcdef", ""); got.Code != http.StatusNoContent {
		t.Fatalf("VideoCut alone: %d %s", got.Code, got.Body)
	}
	// A sentence's request takes the opening's name; a malformed one is refused before any round.
	request := httptest.NewRequest(http.MethodPost, PathPrefix+"/projects/sample/assistant", strings.NewReader(`{"text":"撤销","conversationId":"bad name"}`))
	request.Header.Set("Content-Type", "application/json")
	request.SetPathValue("projectID", "sample")
	recorder := httptest.NewRecorder()
	AskAssistant(model, api, testLogger())(recorder, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
	if recorder.Code != http.StatusBadRequest || model.asked != 0 {
		t.Fatalf("a malformed opening: %d %s", recorder.Code, recorder.Body)
	}
}

// anas-api keeps each opening's conversation in VideoCut through
// ConversationRecords: per member, whether the project is there or not, the
// least recently used first, and forgotten by its stored id (决策 9).
func TestTheOpeningsConversationsAreKeptPerMember(t *testing.T) {
	_, api, _ := newAssistantAPI(t)
	records := ConversationRecords{VideoCut: api}
	as := func(member string) context.Context {
		return accounts.WithUser(t.Context(), accounts.User{ID: "user:" + member, Username: member})
	}
	alice, bob := as("alice"), as("bob")
	if err := records.Keep(alice, "sample", "page-0123456789abcdef", "20261207_090000_aaaaaa"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	if err := records.Keep(alice, "venus:GONE", "page-fedcba9876543210", "20261207_090001_bbbbbb"); err != nil {
		t.Fatalf("a project that is gone: %v", err)
	}
	if err := records.Keep(bob, "sample", "page-0123456789abcdef", "20261207_090002_cccccc"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	// Used again: it comes last.
	if err := records.Keep(alice, "sample", "page-0123456789abcdef", "20261207_090000_aaaaaa"); err != nil {
		t.Fatal(err)
	}
	listed, err := records.List(alice)
	if err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 || listed[0].StoredSessionID != "20261207_090001_bbbbbb" || listed[1].StoredSessionID != "20261207_090000_aaaaaa" ||
		listed[1].ProjectID != "sample" || listed[1].ConversationID != "page-0123456789abcdef" {
		t.Fatalf("alice's: %+v", listed)
	}
	if err := records.Keep(alice, "sample", "bad name", "20261207_090003_dddddd"); err == nil {
		t.Fatal("a malformed opening was kept")
	}
	if err := records.Keep(alice, "sample", "page-0123456789abcdef", "../escape"); err == nil {
		t.Fatal("a malformed stored id was kept")
	}
	// Bob forgetting alice's stored id changes nothing of hers.
	if err := records.Forget(bob, "20261207_090000_aaaaaa"); err != nil {
		t.Fatal(err)
	}
	if listed, _ = records.List(alice); len(listed) != 2 {
		t.Fatalf("bob forgot alice's: %+v", listed)
	}
	if err := records.Forget(alice, "20261207_090000_aaaaaa"); err != nil {
		t.Fatal(err)
	}
	if listed, _ = records.List(alice); len(listed) != 1 || listed[0].StoredSessionID != "20261207_090001_bbbbbb" {
		t.Fatalf("after forgetting: %+v", listed)
	}
	if listed, _ = records.List(bob); len(listed) != 1 || listed[0].StoredSessionID != "20261207_090002_cccccc" {
		t.Fatalf("bob's: %+v", listed)
	}
	// One whose removal failed as the page left is noted as left, by its
	// stored conversation, the member's alone; begun anew, it is not.
	if err := records.Left(bob, "20261207_090001_bbbbbb"); err != nil {
		t.Fatal(err)
	}
	if listed, _ = records.List(alice); !listed[0].LeftAt.IsZero() {
		t.Fatalf("bob left alice's: %+v", listed)
	}
	if err := records.Left(alice, "20261207_090001_bbbbbb"); err != nil {
		t.Fatal(err)
	}
	if listed, _ = records.List(alice); listed[0].LeftAt.IsZero() {
		t.Fatalf("not left: %+v", listed)
	}
	if err := records.Keep(alice, "venus:GONE", "page-fedcba9876543210", "20261207_090004_eeeeee"); err != nil {
		t.Fatal(err)
	}
	if listed, _ = records.List(alice); !listed[0].LeftAt.IsZero() || listed[0].StoredSessionID != "20261207_090004_eeeeee" {
		t.Fatalf("begun anew: %+v", listed)
	}
	// None of it is an operation the browser reaches.
	if got := sendAs(t, api, "user:alice", http.MethodPost, PathPrefix+"/assistant/conversations/list", "{}"); got.Code != http.StatusNotFound {
		t.Fatalf("the browser's path: %d", got.Code)
	}
}

func TestDistinctAssetsBypassesConversationModel(t *testing.T) {
	store, api, root := newAssistantAPI(t)
	if err := app.WriteDemoSample(filepath.Join(root, app.SampleDir)); err != nil {
		t.Fatal(err)
	}
	model := &modelStandIn{store: store}
	request := httptest.NewRequest(http.MethodPost, PathPrefix+"/projects/sample/assistant", strings.NewReader(`{"text":"湖景","slot":1,"distinctAssets":true}`))
	request.Header.Set("Content-Type", "application/json")
	request.SetPathValue("projectID", "sample")
	got := httptest.NewRecorder()
	AskAssistant(model, api, testLogger())(got, request, accounts.Session{User: accounts.User{ID: "user:alice", Username: "alice"}})
	// The read-only sample has no catalog to search.
	var reply domain.AssistantReply
	if got.Code != http.StatusOK || json.Unmarshal(got.Body.Bytes(), &reply) != nil || reply.Kind != domain.AssistantSearchUnavailable || model.asked != 0 {
		t.Fatalf("asked %d: %d %s", model.asked, got.Code, got.Body)
	}
}
