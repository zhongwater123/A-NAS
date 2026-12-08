package app_test

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// assistantEnv is a store with its own clock and a stand-in for the
// member's Hermes (12e), which calls the tools a test tells it to.
type assistantEnv struct {
	t     *testing.T
	store *app.Store
	root  string
	clock *clock
	model *standIn
}

func newAssistantEnv(t *testing.T, withModel bool) *assistantEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)}
	e := &assistantEnv{t: t, clock: c, root: t.TempDir()}
	options := app.Options{Grants: newLibrary(), Now: c.now}
	if withModel {
		e.model = &standIn{}
		options.AssistantModel = e.model
	}
	store, err := app.Open(t.Context(), e.root, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	e.store = store
	return e
}

// made is a project of owner's whose film is made, of shots shots, in
// state: generating writes them so (FinishVenus); here they are written as
// it leaves them.
func (e *assistantEnv) made(owner, key string, shots int, state domain.VenusState) string {
	e.t.Helper()
	project, _, err := e.store.CreateVenusProject(e.t.Context(), owner, key, []domain.VenusLocalFile{localFile(key+".mov", 2)})
	if err != nil {
		e.t.Fatal(err)
	}
	timeline, err := json.Marshal(domain.VenusTimeline{Revision: 1, Shots: make([]domain.VenusShot, shots)})
	if err != nil {
		e.t.Fatal(err)
	}
	e.store.Exec(e.t, "UPDATE venus_projects SET state = ? WHERE id = ?", string(state), project.ID)
	e.store.Exec(e.t, "INSERT INTO venus_timelines(project_id, revision, timeline_json, created_at, updated_at) VALUES(?, 1, ?, '', '')",
		project.ID, string(timeline))
	return project.ID
}

func (e *assistantEnv) register(owner, id, text string, slot *int) app.AssistantRound {
	e.t.Helper()
	round, err := e.store.RegisterRound(e.t.Context(), owner, id, text, slot, map[string]string{"prompt": "cut-assistant-v1"})
	if err != nil {
		e.t.Fatalf("RegisterRound(%s, %q) = %v", id, text, err)
	}
	return round
}

func (e *assistantEnv) call(owner, name string, arguments map[string]any) domain.AssistantToolResult {
	e.t.Helper()
	encoded, err := json.Marshal(arguments)
	if err != nil {
		e.t.Fatal(err)
	}
	result, err := e.store.CallAssistantTool(e.t.Context(), owner, name, encoded)
	if err != nil {
		e.t.Fatalf("%s: %v", name, err)
	}
	return result
}

// archived is what the round's record keeps.
func (e *assistantEnv) archived(messageID string) map[string]string {
	e.t.Helper()
	record := map[string]string{}
	for _, column := range []string{"intent", "reply_json", "query", "error", "unavailable_reason", "versions_json", "ended_at"} {
		record[column] = e.store.Text(e.t, "SELECT "+column+" FROM assistant_messages WHERE id = ?", messageID)
	}
	return record
}

// standIn stands in for the member's Hermes and its model: it calls the
// tools in calls with the round's token, then answers err.
type standIn struct {
	mu    sync.Mutex
	calls []standInCall
	err   error
	seen  []domain.AssistantToolResult
}

type standInCall struct {
	name      string
	arguments map[string]any
}

func (m *standIn) script(err error, calls ...standInCall) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls, m.err, m.seen = calls, err, nil
}

func (m *standIn) Ask(ctx context.Context, prompt app.AssistantPrompt, call app.AssistantCall) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.calls {
		arguments := map[string]any{"token": prompt.Token}
		maps.Copy(arguments, c.arguments)
		encoded, err := json.Marshal(arguments)
		if err != nil {
			return err
		}
		result, err := call(ctx, c.name, encoded)
		if err != nil {
			return err
		}
		m.seen = append(m.seen, result)
	}
	return m.err
}

// toolCallSamples are the tool calls the MCP server's tests read too
// (domain/testdata/assistant/tool-calls.json).
type toolCallSamples struct {
	Cases []struct {
		Why   string `json:"why"`
		Text  string `json:"text"`
		Calls []struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
			Result    struct {
				Status string `json:"status"`
				Final  bool   `json:"final"`
			} `json:"result"`
		} `json:"calls"`
		Reply  json.RawMessage `json:"reply"`
		Intent string          `json:"intent"`
	} `json:"cases"`
}

func readSample(t *testing.T, name string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "domain", "testdata", "assistant", name))
	if err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	if err := decoder.Decode(into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// substitute puts the round's token and message id, and a query longer than
// any search takes, in place of the samples' placeholders.
func substitute(value any, round app.AssistantRound) any {
	switch v := value.(type) {
	case string:
		switch v {
		case "$token":
			return round.Token
		case "$messageId":
			return round.MessageID
		case "$longQuery":
			return strings.Repeat("海", 201)
		}
		return v
	case map[string]any:
		out := map[string]any{}
		for key, inner := range v {
			out[key] = substitute(inner, round)
		}
		return out
	}
	return value
}

// Each call of the shared samples answers as they say, and the round ends
// with the reply they say, kept under the tool's intent (决策 2, 10).
func TestToolCallsAnswerAsTheSharedSamplesSay(t *testing.T) {
	var samples toolCallSamples
	readSample(t, "tool-calls.json", &samples)
	if len(samples.Cases) == 0 {
		t.Fatal("no samples")
	}
	for _, c := range samples.Cases {
		t.Run(c.Why, func(t *testing.T) {
			e := newAssistantEnv(t, false)
			round := e.register("user:alice", app.VenusSampleID, c.Text, nil)
			for i, call := range c.Calls {
				arguments, _ := substitute(call.Arguments, round).(map[string]any)
				got := e.call("user:alice", call.Name, arguments)
				if got.Status != call.Result.Status || got.Final != call.Result.Final || got.Message == "" {
					t.Fatalf("call %d %s %v = %+v, want %s final %v", i, call.Name, call.Arguments, got, call.Result.Status, call.Result.Final)
				}
				if got.Status == domain.ToolStatusRejected && len(got.Reasons) == 0 {
					t.Fatalf("call %d rejected with no reason", i)
				}
			}
			record := e.archived(round.MessageID)
			if string(c.Reply) == "null" {
				if record["ended_at"] != "" {
					t.Fatalf("the round ended: %+v", record)
				}
				return
			}
			var want, got any
			if err := json.Unmarshal(c.Reply, &want); err != nil {
				t.Fatal(err)
			}
			want = substitute(want, round)
			if err := json.Unmarshal([]byte(record["reply_json"]), &got); err != nil {
				t.Fatalf("reply %q: %v", record["reply_json"], err)
			}
			if !reflect.DeepEqual(got, want) || record["intent"] != c.Intent || record["ended_at"] == "" {
				t.Fatalf("kept %+v, want reply %v intent %s", record, want, c.Intent)
			}
		})
	}
}

// Every tool call of a round is kept with its arguments, the token left
// out, what it answered and when; once the round ends, its timings are
// kept in milliseconds after it was registered, with the moments anas-api
// gives (T1, T2), and exported (#887 12e). A round nobody ends gets them too.
func TestToolCallsAndTimingsAreKept(t *testing.T) {
	e := newAssistantEnv(t, false)
	e.installSample()
	ctx := t.Context()
	round := e.register("user:alice", app.VenusSampleID, "删掉这个镜头", nil)
	e.clock.advance(1200 * time.Millisecond)
	if got := e.call("user:alice", "reply", map[string]any{"token": round.Token, "kind": "guide", "category": "merge"}); got.Status != domain.ToolStatusRejected {
		t.Fatalf("%+v", got)
	}
	e.clock.advance(300 * time.Millisecond)
	if got := e.call("user:alice", "reply", map[string]any{"token": round.Token, "kind": "guide", "category": "delete"}); !got.Final {
		t.Fatalf("%+v", got)
	}
	e.clock.advance(100 * time.Millisecond)
	if got := e.call("user:alice", "reply", map[string]any{"token": round.Token, "kind": "guide", "category": "undo"}); got.Status != domain.ToolStatusRoundOver {
		t.Fatalf("%+v", got)
	}
	// Another member's token is no call of this round.
	_ = e.call("user:bob", "reply", map[string]any{"token": round.Token, "kind": "fallback"})
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_tool_calls WHERE message_id = ?", round.MessageID); n != 3 {
		t.Fatalf("%d calls kept", n)
	}
	if arguments := e.store.Text(t, "SELECT arguments_json FROM assistant_tool_calls WHERE message_id = ? AND seq = 2", round.MessageID); arguments != `{"category":"delete","kind":"guide"}` {
		t.Fatalf("arguments kept %s", arguments)
	}
	if status := e.store.Text(t, "SELECT group_concat(status || ':' || final, ',') FROM (SELECT status, final FROM assistant_tool_calls WHERE message_id = ? ORDER BY seq)", round.MessageID); status != "rejected:0,accepted:1,round_over:0" {
		t.Fatalf("statuses %s", status)
	}
	// Read before it is ended, the round already has its reply.
	state, err := e.store.AssistantRoundReply(ctx, "user:alice", round.Token)
	if err != nil || !state.Ended || state.Reply == nil || state.Reply.Category != "delete" {
		t.Fatalf("state %+v, %v", state, err)
	}
	if _, err := e.store.AssistantRoundReply(ctx, "user:bob", round.Token); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob reading alice's round: %v", err)
	}
	registered := e.clock.now().Add(-1600 * time.Millisecond)
	connected, submitted := registered.Add(800*time.Millisecond), registered.Add(900*time.Millisecond)
	e.clock.advance(400 * time.Millisecond)
	if _, err := e.store.EndAssistantRound(ctx, "user:alice", round.Token, true, "", app.AssistantClientTimes{Connected: &connected, Submitted: &submitted}); err != nil {
		t.Fatal(err)
	}
	var timings app.AssistantTimings
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timings_json FROM assistant_messages WHERE id = ?", round.MessageID)), &timings); err != nil {
		t.Fatal(err)
	}
	// Settled at 1.5 s by the second call; ended by anas-api at 2 s (T5, 决策 6).
	want := app.AssistantTimings{Connected: new(int64(800)), Submitted: new(int64(900)), ToolArrived: new(int64(1200)), ToolReturned: new(int64(1500)),
		Ended: new(int64(2000)), Calls: 3}
	if !reflect.DeepEqual(timings, want) {
		got, _ := json.Marshal(timings)
		t.Fatalf("timings %s", got)
	}
	// A round nobody ends is timed out with what VideoCut saw.
	open := e.register("user:alice", app.VenusSampleID, "撤销", nil)
	e.clock.advance(app.AssistantRoundTimeout + time.Second)
	if err := e.store.SweepAssistant(ctx); err != nil {
		t.Fatal(err)
	}
	if kept := e.store.Text(t, "SELECT timings_json FROM assistant_messages WHERE id = ?", open.MessageID); kept != `{"ended":31000,"calls":0}` {
		t.Fatalf("swept timings %s", kept)
	}
	var out strings.Builder
	if err := app.WriteCSV(ctx, e.root, "assistant-tool-calls", &out); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(out.String(), "\xef\xbb\xbf"))).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 4 || rows[1][0] != round.MessageID || rows[2][2] != "reply" || rows[2][3] != `{"category":"delete","kind":"guide"}` ||
		rows[2][4] != "accepted" || rows[2][5] != "true" || strings.Contains(out.String(), round.Token) {
		t.Fatalf("tool calls %v", rows)
	}
	messages := e.readCSV("assistant-messages")
	if column := slices.Index(messages[0], "timings"); column < 0 || !strings.Contains(messages[1][column]+messages[2][column], `"toolArrived":1200`) {
		t.Fatalf("messages %v", messages)
	}
}

func (e *assistantEnv) readCSV(table string) [][]string {
	e.t.Helper()
	var out strings.Builder
	if err := app.WriteCSV(e.t.Context(), e.root, table, &out); err != nil {
		e.t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(out.String(), "\xef\xbb\xbf"))).ReadAll()
	if err != nil {
		e.t.Fatal(err)
	}
	return rows
}

// A rejected call names the arguments the tool takes; one that names
// another tool's arguments is not quietly cut down.
func TestARejectedCallSaysWhatTheToolTakes(t *testing.T) {
	e := newAssistantEnv(t, false)
	round := e.register("user:alice", app.VenusSampleID, "删掉第3镜", nil)
	got := e.call("user:alice", "reply", map[string]any{"token": round.Token, "kind": "guide", "category": "delete", "slot": 3})
	if got.Status != domain.ToolStatusRejected || !reflect.DeepEqual(got.Allowed, []string{"category", "effect", "kind", "token"}) {
		t.Fatalf("%+v", got)
	}
}

// Registering checks what the model is never asked: whose project it is,
// that its film is made and not being exported, and that the slot is one
// of its shots (决策 4); the sample's slot one of its installed timeline's
// (#852, G7).
func TestRegisteringARoundChecksTheProjectAndTheSlot(t *testing.T) {
	e := newAssistantEnv(t, false)
	e.installSample()
	ready := e.made("user:alice", "k1", 3, domain.VenusReady)
	exported := e.made("user:alice", "k2", 2, domain.VenusExported)
	exporting := e.made("user:alice", "k3", 2, domain.VenusExporting)
	generating := e.made("user:alice", "k4", 2, domain.VenusGenerating)
	ctx := t.Context()
	for _, c := range []struct {
		owner, id, text string
		slot            *int
		want            error
	}{
		{"user:alice", ready, "这段是哪天拍的", new(3), nil},
		{"user:alice", ready, "这段是哪天拍的", nil, nil},
		{"user:alice", exported, "撤销", new(2), nil},
		{"user:alice", app.VenusSampleID, "这段是哪天拍的", new(3), nil},
		{"user:alice", app.VenusSampleID, "这段是哪天拍的", new(99), domain.ErrInvalid},
		{"user:alice", ready, "这段是哪天拍的", new(4), domain.ErrInvalid},
		{"user:alice", ready, "这段是哪天拍的", new(0), domain.ErrInvalid},
		{"user:alice", ready, "", nil, domain.ErrInvalid},
		{"user:alice", ready, strings.Repeat("海", 501), nil, domain.ErrInvalid},
		{"user:alice", exporting, "撤销", nil, domain.ErrProjectState},
		{"user:alice", generating, "撤销", nil, domain.ErrProjectState},
		{"user:bob", ready, "撤销", nil, domain.ErrNotFound},
		{"user:alice", "venus:none", "撤销", nil, domain.ErrNotFound},
	} {
		_, err := e.store.RegisterRound(ctx, c.owner, c.id, c.text, c.slot, nil)
		if !errors.Is(err, c.want) {
			t.Errorf("%s %s %q slot %v: %v, want %v", c.owner, c.id, c.text, c.slot, err, c.want)
		}
	}
	if _, err := e.store.RegisterRound(ctx, "user:alice", ready, strings.Repeat("海", 500), nil, nil); err != nil {
		t.Fatalf("500 characters: %v", err)
	}
	round := e.register("user:alice", ready, "撤销", nil)
	var versions map[string]string
	if err := json.Unmarshal([]byte(e.archived(round.MessageID)["versions_json"]), &versions); err != nil ||
		versions["prompt"] != "cut-assistant-v1" || versions["tools"] != "cut-tools-1" {
		t.Fatalf("versions %v, %v", versions, err)
	}
	if !round.ExpiresAt.Equal(e.clock.now().Add(app.AssistantRoundTimeout)) {
		t.Fatalf("expires %v", round.ExpiresAt)
	}
}

// Another member's token, or a round's token once its time ran out, does
// not reach the round.
func TestATokenOnlyReachesItsMembersRoundInTime(t *testing.T) {
	e := newAssistantEnv(t, false)
	alice := e.register("user:alice", app.VenusSampleID, "撤销", nil)
	bob := e.register("user:bob", app.VenusSampleID, "撤销", nil)
	if got := e.call("user:bob", "reply", map[string]any{"token": alice.Token, "kind": "guide", "category": "undo"}); got.Status != domain.ToolStatusRejected {
		t.Fatalf("bob with alice's token: %+v", got)
	}
	if e.archived(alice.MessageID)["ended_at"] != "" {
		t.Fatal("bob ended alice's round")
	}
	if n := e.store.Count(t, "SELECT rejections FROM assistant_messages WHERE id = ?", alice.MessageID); n != 0 {
		t.Fatalf("bob's call counted %d against alice's round", n)
	}
	e.clock.advance(app.AssistantRoundTimeout)
	if got := e.call("user:bob", "reply", map[string]any{"token": bob.Token, "kind": "guide", "category": "undo"}); got.Status != domain.ToolStatusRoundOver {
		t.Fatalf("after its time: %+v", got)
	}
	if _, err := e.store.EndAssistantRound(t.Context(), "user:bob", alice.Token, true, "", app.AssistantClientTimes{}); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob ending alice's round: %v", err)
	}
}

// Without the photo library's search, searching does not work, and a search
// on the sample, whose videos have no search data yet, answers so, final,
// the search's words kept. A question about one of the sample's shots
// answers from its installed timeline and videos, with no description, as
// the sample has no analysis (#852, G7); with no sample installed it is not
// taken.
func TestWithoutSearchingAndOnTheSampleASearchIsUnavailable(t *testing.T) {
	e := newAssistantEnv(t, false)
	if status := e.store.AssistantStatus(t.Context()); status.Search {
		t.Fatal("searching works without the photo library's search")
	}
	search := e.register("user:alice", app.VenusSampleID, "找一段有鲸鱼的", nil)
	if got := e.call("user:alice", "find_shots", map[string]any{"token": search.Token, "query": " 鲸鱼 "}); got.Status != domain.ToolStatusUnavailable || !got.Final {
		t.Fatalf("find_shots: %+v", got)
	}
	if record := e.archived(search.MessageID); record["intent"] != "search" || record["query"] != "鲸鱼" ||
		record["reply_json"] != `{"id":"`+search.MessageID+`","kind":"search_unavailable"}` || record["error"] == "" {
		t.Fatalf("search kept %+v", record)
	}
	if _, err := e.store.RegisterRound(t.Context(), "user:alice", app.VenusSampleID, "这段是哪天拍的", new(2), nil); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a shot of no sample installed: %v", err)
	}
	e.installSample()
	ask := e.register("user:alice", app.VenusSampleID, "这段是哪天拍的", new(2))
	if got := e.call("user:alice", "shot_info", map[string]any{"token": ask.Token}); got.Status != domain.ToolStatusAccepted || !got.Final {
		t.Fatalf("shot_info: %+v", got)
	}
	ended, err := e.store.EndAssistantRound(t.Context(), "user:alice", ask.Token, true, "", app.AssistantClientTimes{})
	if err != nil || ended.Reply == nil || ended.Reply.Kind != domain.AssistantAnswer || ended.Reply.Answer == nil {
		t.Fatalf("ended: %+v, %v", ended, err)
	}
	if facts := *ended.Reply.Answer; facts.Slot != 2 || facts.TakenAt == nil || facts.SourceDuration == nil || *facts.SourceDuration != 20 ||
		facts.Width != 1920 || facts.Height != 1080 || facts.Description != "" {
		t.Fatalf("the sample's shot: %+v", facts)
	}
}

// A sample installed in part, its timeline without its videos.json, still
// takes the assistant's sentences, as the page sends each with a slot; but
// a question about one of its shots answers no facts, not a size of 0
// (#917, #923 Codex).
func TestOnASampleWithoutItsVideosAShotIsNotAnswered(t *testing.T) {
	e := newAssistantEnv(t, false)
	e.installSample()
	if err := os.Remove(filepath.Join(e.root, app.SampleDir, app.SampleVideosFile)); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.RegisterRound(t.Context(), "user:alice", app.VenusSampleID, "撤销", new(2), nil); err != nil {
		t.Fatalf("a sentence on a sample without its videos: %v", err)
	}
	ask := e.register("user:alice", app.VenusSampleID, "这段是哪天拍的", new(2))
	if got := e.call("user:alice", "shot_info", map[string]any{"token": ask.Token}); got.Status != domain.ToolStatusUnavailable || !got.Final {
		t.Fatalf("shot_info: %+v", got)
	}
	ended, err := e.store.EndAssistantRound(t.Context(), "user:alice", ask.Token, true, "", app.AssistantClientTimes{})
	if err != nil || ended.Reply == nil || ended.Reply.Kind != domain.AssistantFallback || ended.Reply.Answer != nil {
		t.Fatalf("ended: %+v, %v", ended, err)
	}
}

// installSample installs the demo sample, as VideoCut's development builds
// write it (WriteDemoSample).
func (e *assistantEnv) installSample() {
	e.t.Helper()
	if err := app.WriteDemoSample(filepath.Join(e.root, app.SampleDir)); err != nil {
		e.t.Fatal(err)
	}
}

// Two final calls at once: one settles the round, the other is told it is
// over, and the reply is the first's.
func TestOnlyOneCallSettlesARound(t *testing.T) {
	e := newAssistantEnv(t, false)
	round := e.register("user:alice", app.VenusSampleID, "撤销", nil)
	var wg sync.WaitGroup
	results := make([]domain.AssistantToolResult, 8)
	for i := range results {
		wg.Go(func() {
			encoded, _ := json.Marshal(map[string]any{"token": round.Token, "kind": "guide", "category": "undo"})
			result, err := e.store.CallAssistantTool(context.Background(), "user:alice", "reply", encoded)
			if err != nil {
				t.Error(err)
			}
			results[i] = result
		})
	}
	wg.Wait()
	accepted := 0
	for _, result := range results {
		switch result.Status {
		case domain.ToolStatusAccepted:
			accepted++
		case domain.ToolStatusRoundOver:
		default:
			t.Fatalf("%+v", result)
		}
	}
	if accepted != 1 {
		t.Fatalf("%d calls settled the round", accepted)
	}
}

// The page's sentence, until anas-api asks the member's Hermes (12e): the
// stand-in's final tool result is the reply; text with no tool falls back;
// a model that cannot be used answers assistant_unavailable, and every one
// of these rounds is kept with why (A13).
func TestASentenceIsAnsweredByTheModelsFinalToolAndAlwaysKept(t *testing.T) {
	e := newAssistantEnv(t, true)
	ctx := t.Context()
	e.model.script(nil, standInCall{"reply", map[string]any{"kind": "unsupported", "category": "merge"}})
	reply, err := e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "把这两镜合并", nil)
	if err != nil || reply.Kind != domain.AssistantUnsupported || reply.Category != "merge" || reply.ID == "" {
		t.Fatalf("merge: %+v, %v", reply, err)
	}
	if record := e.archived(reply.ID); record["intent"] != "unsupported:merge" || record["ended_at"] == "" {
		t.Fatalf("merge kept %+v", record)
	}
	e.model.script(nil)
	reply, err = e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "你好", nil)
	if err != nil || reply.Kind != domain.AssistantFallback {
		t.Fatalf("no tool: %+v, %v", reply, err)
	}
	if record := e.archived(reply.ID); record["intent"] != "fallback" || record["error"] != "no_tool" {
		t.Fatalf("no tool kept %+v", record)
	}
	for reason, failure := range map[string]error{
		"no_key":      domain.AssistantUnavailableError{Reason: "no_key"},
		"timeout":     context.DeadlineExceeded,
		"model_error": errors.New("hermes said something else"),
	} {
		e.model.script(failure)
		if _, err := e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "撤销", nil); !errors.Is(err, domain.ErrAssistantUnavailable) {
			t.Fatalf("%s: %v", reason, err)
		}
		if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages WHERE unavailable_reason = ? AND ended_at IS NOT NULL AND reply_json IS NULL", reason); n != 1 {
			t.Fatalf("%s kept %d times", reason, n)
		}
	}
	// A model that settled the round before it failed: the reply stands.
	e.model.script(errors.New("the stream broke"), standInCall{"reply", map[string]any{"kind": "guide", "category": "undo"}})
	if reply, err := e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "撤销", nil); err != nil || reply.Category != "undo" {
		t.Fatalf("settled then failed: %+v, %v", reply, err)
	}
	// Refused before the model is asked: nothing is kept.
	before := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages")
	if _, err := e.store.AskAssistant(ctx, "user:alice", "venus:none", "撤销", nil); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("no project: %v", err)
	}
	if e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages") != before {
		t.Fatal("a refused sentence was kept")
	}
}

// Without a model, as in every release until 12e, a sentence answers
// assistant_unavailable and is kept as not connected.
func TestWithoutAModelASentenceIsUnavailable(t *testing.T) {
	e := newAssistantEnv(t, false)
	if _, err := e.store.AskAssistant(t.Context(), "user:alice", app.VenusSampleID, "撤销", nil); !errors.Is(err, domain.ErrAssistantUnavailable) {
		t.Fatal(err)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages WHERE unavailable_reason = 'not_connected' AND ended_at IS NOT NULL"); n != 1 {
		t.Fatalf("kept %d", n)
	}
}

// A round nobody ended is kept as timed out once its time ran out.
func TestARoundNobodyEndsTimesOut(t *testing.T) {
	e := newAssistantEnv(t, false)
	open := e.register("user:alice", app.VenusSampleID, "撤销", nil)
	settled := e.register("user:alice", app.VenusSampleID, "撤销", nil)
	e.call("user:alice", "reply", map[string]any{"token": settled.Token, "kind": "guide", "category": "undo"})
	e.clock.advance(app.AssistantRoundTimeout - time.Second)
	if err := e.store.SweepAssistant(t.Context()); err != nil {
		t.Fatal(err)
	}
	if e.archived(open.MessageID)["ended_at"] != "" {
		t.Fatal("ended before its time")
	}
	e.clock.advance(2 * time.Second)
	if err := e.store.SweepAssistant(t.Context()); err != nil {
		t.Fatal(err)
	}
	if record := e.archived(open.MessageID); record["unavailable_reason"] != "timeout" || record["ended_at"] == "" || record["reply_json"] != "" {
		t.Fatalf("open round %+v", record)
	}
	if record := e.archived(settled.MessageID); record["unavailable_reason"] != "" || record["intent"] != "guide:undo" {
		t.Fatalf("settled round %+v", record)
	}
	// anas-api ending it late finds the record as it is.
	ended, err := e.store.EndAssistantRound(t.Context(), "user:alice", open.Token, false, "timeout", app.AssistantClientTimes{})
	if err != nil || ended.MessageID != open.MessageID || ended.Reply != nil {
		t.Fatalf("ended late: %+v, %v", ended, err)
	}
}

// 赞踩 (M8-7): the latest counts, none takes it back; only a reply of the
// member's own on that project is rated, the sample's too.
func TestARatingIsTheLatestOfAMembersOwnReply(t *testing.T) {
	e := newAssistantEnv(t, true)
	ctx := t.Context()
	project := e.made("user:alice", "k1", 3, domain.VenusReady)
	e.model.script(nil, standInCall{"reply", map[string]any{"kind": "guide", "category": "undo"}})
	reply, err := e.store.AskAssistant(ctx, "user:alice", project, "撤销", nil)
	if err != nil {
		t.Fatal(err)
	}
	rating := func(id string) (string, string, string) {
		if e.store.Count(t, "SELECT COUNT(*) FROM assistant_ratings WHERE message_id = ?", id) == 0 {
			return "", "", ""
		}
		return e.store.Text(t, "SELECT rating FROM assistant_ratings WHERE message_id = ?", id),
			e.store.Text(t, "SELECT reasons_json FROM assistant_ratings WHERE message_id = ?", id),
			e.store.Text(t, "SELECT text FROM assistant_ratings WHERE message_id = ?", id)
	}
	if err := e.store.RateAssistantReply(ctx, "user:alice", project, reply.ID, domain.AssistantRating{Rating: "up"}); err != nil {
		t.Fatal(err)
	}
	if got, reasons, _ := rating(reply.ID); got != "up" || reasons != "[]" {
		t.Fatalf("up: %s %s", got, reasons)
	}
	down := domain.AssistantRating{Rating: "down", Reasons: []string{"misunderstood", "too_slow"}, Text: "我想撤销上一步"}
	if err := e.store.RateAssistantReply(ctx, "user:alice", project, reply.ID, down); err != nil {
		t.Fatal(err)
	}
	if got, reasons, text := rating(reply.ID); got != "down" || reasons != `["misunderstood","too_slow"]` || text != down.Text {
		t.Fatalf("down: %s %s %s", got, reasons, text)
	}
	if err := e.store.RateAssistantReply(ctx, "user:alice", project, reply.ID, domain.AssistantRating{Rating: "none"}); err != nil {
		t.Fatal(err)
	}
	if got, _, _ := rating(reply.ID); got != "" {
		t.Fatalf("taken back: %s", got)
	}
	e.model.script(nil, standInCall{"reply", map[string]any{"kind": "fallback"}})
	sample, err := e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "你好", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.RateAssistantReply(ctx, "user:alice", app.VenusSampleID, sample.ID, domain.AssistantRating{Rating: "up"}); err != nil {
		t.Fatalf("the sample: %v", err)
	}
	e.model.script(domain.AssistantUnavailableError{Reason: "no_key"})
	_, _ = e.store.AskAssistant(ctx, "user:alice", project, "撤销", nil)
	unanswered := e.store.Text(t, "SELECT id FROM assistant_messages WHERE unavailable_reason = 'no_key'")
	for _, c := range []struct {
		owner, project, message string
		rating                  domain.AssistantRating
		want                    error
	}{
		{"user:bob", app.VenusSampleID, sample.ID, domain.AssistantRating{Rating: "up"}, domain.ErrNotFound},
		{"user:bob", project, reply.ID, domain.AssistantRating{Rating: "up"}, domain.ErrNotFound},
		{"user:alice", app.VenusSampleID, reply.ID, domain.AssistantRating{Rating: "up"}, domain.ErrNotFound},
		{"user:alice", project, "message:none", domain.AssistantRating{Rating: "up"}, domain.ErrNotFound},
		{"user:alice", project, unanswered, domain.AssistantRating{Rating: "up"}, domain.ErrNotFound},
		{"user:alice", project, reply.ID, domain.AssistantRating{Rating: "meh"}, domain.ErrInvalid},
		{"user:alice", project, reply.ID, domain.AssistantRating{Rating: "down", Reasons: []string{"other", "other"}}, domain.ErrInvalid},
		{"user:alice", project, reply.ID, domain.AssistantRating{Rating: "down", Reasons: []string{"boring"}}, domain.ErrInvalid},
		{"user:alice", project, reply.ID, domain.AssistantRating{Rating: "down", Text: strings.Repeat("字", 201)}, domain.ErrInvalid},
	} {
		if err := e.store.RateAssistantReply(ctx, c.owner, c.project, c.message, c.rating); !errors.Is(err, c.want) {
			t.Errorf("%s rating %s on %s: %v, want %v", c.owner, c.message, c.project, err, c.want)
		}
	}
}

// A project's sentences and ratings go with it; a member's sentences on the
// sample go with their account (A11).
func TestTheArchiveGoesWithItsProjectAndItsMember(t *testing.T) {
	e := newAssistantEnv(t, true)
	ctx := t.Context()
	project := e.made("user:alice", "k1", 3, domain.VenusReady)
	e.model.script(nil, standInCall{"reply", map[string]any{"kind": "fallback"}})
	reply, err := e.store.AskAssistant(ctx, "user:alice", project, "你好", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.RateAssistantReply(ctx, "user:alice", project, reply.ID, domain.AssistantRating{Rating: "up"}); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []string{"user:alice", "user:bob"} {
		if _, err := e.store.AskAssistant(ctx, owner, app.VenusSampleID, "你好", nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.store.DeleteVenusProject(ctx, "user:alice", project); err != nil {
		t.Fatal(err)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages WHERE project_id = ?", project); n != 0 {
		t.Fatalf("%d sentences stayed with the deleted project", n)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_ratings"); n != 0 {
		t.Fatalf("%d ratings stayed", n)
	}
	if err := e.store.RemoveAccount(ctx, "user:alice"); err != nil {
		t.Fatal(err)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages WHERE owner_user_id = 'user:alice'"); n != 0 {
		t.Fatalf("%d of alice's sentences stayed", n)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM assistant_messages WHERE owner_user_id = 'user:bob'"); n != 1 {
		t.Fatalf("bob's sentence on the sample: %d", n)
	}
}

// The two CSVs (A7): the sentences that ended, with their replies and why
// one had none, and the ratings, joined by message_id; who said it is not
// written, and a round still open is not either.
func TestTheAssistantsCSVsAreTheSentencesAndTheRatings(t *testing.T) {
	e := newAssistantEnv(t, true)
	e.installSample()
	ctx := t.Context()
	e.model.script(nil, standInCall{"reply", map[string]any{"kind": "unsupported", "category": "effect", "effect": "subtitle"}})
	reply, err := e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "加字幕, \"好看\"的", new(2))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.RateAssistantReply(ctx, "user:alice", app.VenusSampleID, reply.ID,
		domain.AssistantRating{Rating: "down", Reasons: []string{"misunderstood", "other"}, Text: "想要字幕"}); err != nil {
		t.Fatal(err)
	}
	e.model.script(domain.AssistantUnavailableError{Reason: "no_key"})
	_, _ = e.store.AskAssistant(ctx, "user:alice", app.VenusSampleID, "撤销", nil)
	open := e.register("user:alice", app.VenusSampleID, "还没结束", nil)
	read := func(table string) [][]string {
		t.Helper()
		var out strings.Builder
		if err := app.WriteCSV(ctx, e.root, table, &out); err != nil {
			t.Fatal(err)
		}
		rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(out.String(), "\xef\xbb\xbf"))).ReadAll()
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	messages := read("assistant-messages")
	if len(messages) != 3 || strings.Contains(strings.Join(messages[0], ","), "user") {
		t.Fatalf("messages %v", messages)
	}
	column := func(rows [][]string, name string) int { return slices.Index(rows[0], name) }
	// Both were said at the same moment: the earliest first, then by id.
	said, failed := messages[1], messages[2]
	if said[0] != reply.ID {
		said, failed = failed, said
	}
	if said[column(messages, "message_id")] != reply.ID || said[column(messages, "text")] != "加字幕, \"好看\"的" ||
		said[column(messages, "slot")] != "2" || said[column(messages, "intent")] != "unsupported:effect" ||
		said[column(messages, "reply_kind")] != "unsupported" || !strings.Contains(said[column(messages, "versions")], "cut-tools-1") ||
		said[column(messages, "duration_ms")] != "0" {
		t.Fatalf("the sentence: %v", said)
	}
	if failed[column(messages, "unavailable_reason")] != "no_key" || failed[column(messages, "reply")] != "" {
		t.Fatalf("the unavailable one: %v", failed)
	}
	for _, row := range messages {
		if row[0] == open.MessageID {
			t.Fatal("an open round was written")
		}
	}
	ratings := read("assistant-ratings")
	if len(ratings) != 2 || ratings[1][0] != reply.ID || ratings[1][2] != "down" || ratings[1][3] != "misunderstood|other" || ratings[1][4] != "想要字幕" {
		t.Fatalf("ratings %v", ratings)
	}
}

// 问素材 (M8-5) on a film made: the shot's facts as the film has it, its
// video's size from the file the browser read, and what analysis saw at its
// beat; the model is told only that it was answered (决策 8).
func TestAQuestionAboutAShotAnswersItsFacts(t *testing.T) {
	e := newVenusJobEnv(t)
	ctx := t.Context()
	project := e.generating("k1", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	timeline, err := e.store.VenusTimeline(ctx, "user:alice", project.ID)
	if err != nil || len(timeline.Shots) < 2 {
		t.Fatalf("timeline: %d shots, %v", len(timeline.Shots), err)
	}
	round, err := e.store.RegisterRound(ctx, "user:alice", project.ID, "这段是哪天拍的", new(2), nil)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(map[string]string{"token": round.Token})
	result, err := e.store.CallAssistantTool(ctx, "user:alice", "shot_info", encoded)
	if err != nil || result.Status != domain.ToolStatusAccepted || !result.Final || result.Count != 0 || result.Title != "" {
		t.Fatalf("shot_info: %+v, %v", result, err)
	}
	ended, err := e.store.EndAssistantRound(ctx, "user:alice", round.Token, true, "", app.AssistantClientTimes{})
	if err != nil || ended.Reply == nil || ended.Reply.Kind != domain.AssistantAnswer || ended.Reply.Answer == nil {
		t.Fatalf("ended: %+v, %v", ended, err)
	}
	shot, facts := timeline.Shots[1], *ended.Reply.Answer
	if facts.Slot != 2 || facts.SourceDuration == nil || *facts.SourceDuration != shot.SourceDuration ||
		facts.Width != 1920 || facts.Height != 1080 || facts.TakenAt == nil || shot.TakenAt != nil && !facts.TakenAt.Equal(*shot.TakenAt) {
		t.Fatalf("facts %+v for shot %+v", facts, shot)
	}
	if !slices.Contains([]string{"海", "船", "人", "手", "岸"}, facts.Description) {
		t.Fatalf("description %q", facts.Description)
	}
	if intent := e.store.Text(t, "SELECT intent FROM assistant_messages WHERE id = ?", round.MessageID); intent != "answer" {
		t.Fatalf("intent %s", intent)
	}
	// A slot past the film is refused before any model is asked.
	if _, err := e.store.RegisterRound(ctx, "user:alice", project.ID, "这段是哪天拍的", new(len(timeline.Shots)+1), nil); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("past the film: %v", err)
	}
	// A shot gone since the round began answers fallback, final.
	gone, err := e.store.RegisterRound(ctx, "user:alice", project.ID, "这段是哪天拍的", new(len(timeline.Shots)), nil)
	if err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE venus_timelines SET timeline_json = json_set(timeline_json, '$.shots', json('[]')) WHERE project_id = ?", project.ID)
	encoded, _ = json.Marshal(map[string]string{"token": gone.Token})
	if result, err := e.store.CallAssistantTool(ctx, "user:alice", "shot_info", encoded); err != nil || result.Status != domain.ToolStatusUnavailable || !result.Final {
		t.Fatalf("a shot gone: %+v, %v", result, err)
	}
	if reply := e.store.Text(t, "SELECT reply_json FROM assistant_messages WHERE id = ?", gone.MessageID); reply != `{"id":"`+gone.MessageID+`","kind":"fallback"}` {
		t.Fatalf("a shot gone: %s", reply)
	}
}
