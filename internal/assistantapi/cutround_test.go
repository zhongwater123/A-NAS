package assistantapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The stored conversation the stand-in makes, and one an earlier run left.
const (
	planStored    = "20261207_101010_abcdef"
	planLeftover  = "20261201_090000_aaaaaa"
	planOtherChat = "20261201_090000_bbbbbb"
	planOpening   = "page-0123456789abcdef"
)

// planServe stands in for a member's planning instance (`hermes serve`) for
// the film page's assistant: its gateway, which plays the turn the test
// scripts, the listing of conversations and their removal.
type planServe struct {
	t      *testing.T
	server *httptest.Server
	// script is what each turn does once the prompt is handed in: "settle"
	// calls a tool and then keeps writing until interrupted, "silent" calls
	// a tool and ends with [SILENT] after tail, "text" ends
	// with words alone, "error" ends with the model failing, "hang" does
	// nothing, "approval" asks for an approval first, then ends.
	script string
	// tail is how long a "silent" turn writes after its tool call.
	tail time.Duration
	// busy is how many removals are refused as session_busy first.
	busy int
	// late holds back the answer to these methods this long; Hermes has
	// taken the call all the same.
	late map[string]time.Duration
	// silent are the methods taken and never answered.
	silent map[string]bool
	// held is how many prompts are refused as session busy first, as while
	// the last turn's background review holds the conversation.
	held int
	// unresumable makes session.resume answer an error, the conversation
	// still stored all the same.
	unresumable bool
	// noCutBack refuses a prompt that cuts the conversation back, as Hermes
	// does when the running conversation holds no sentence (4018).
	noCutBack bool

	mu        sync.Mutex
	titles    []string
	methods   []string
	submitted []map[string]any
	answered  []string
	deleted   []string
}

func newPlanServe(t *testing.T, script string) *planServe {
	t.Helper()
	p := &planServe{t: t, script: script}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ws", p.gateway)
	mux.HandleFunc("GET /api/sessions", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"sessions":[{"id":"` + planLeftover + `","title":"成片页助手"},{"id":"` + planOtherChat + `","title":"旅行计划"},` +
			`{"id":"` + planStored + `","title":"成片页助手"}]}`))
	})
	mux.HandleFunc("GET /api/sessions/{id}/mutation-snapshot", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"exists":true,"runtime_revision":3,"runtime_generation":1}`))
	})
	mux.HandleFunc("DELETE /api/sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.busy > 0 {
			p.busy--
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"detail":"session_busy"}`))
			return
		}
		if r.URL.Query().Get("expected_revision") != "3" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		p.deleted = append(p.deleted, r.PathValue("id"))
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	p.server = httptest.NewServer(mux)
	t.Cleanup(p.server.Close)
	return p
}

// Connect is the session gate's connection to the instance.
func (p *planServe) Connect(ctx context.Context, account string, _ bool) (net.Conn, string, error) {
	if account != "alice" {
		return nil, "", ErrNoAssistant
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", p.server.Listener.Addr().String())
	return conn, "access", err
}

func (p *planServe) gateway(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx := r.Context()
	var writing sync.Mutex
	send := func(value any) {
		data, _ := json.Marshal(value)
		writing.Lock()
		defer writing.Unlock()
		_ = conn.Write(ctx, websocket.MessageText, data)
	}
	ev := func(kind string, payload any) {
		send(map[string]any{"jsonrpc": "2.0", "method": "event", "params": map[string]any{"type": kind, "session_id": "0a1b2c3d", "payload": payload}})
	}
	send(map[string]any{"jsonrpc": "2.0", "method": "event", "params": map[string]any{"type": "gateway.ready"}})
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var message struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal(data, &message) != nil {
			continue
		}
		if message.Method == "" {
			// The answer to the server's request.
			p.mu.Lock()
			p.answered = append(p.answered, string(data))
			p.mu.Unlock()
			ev("message.complete", map[string]any{"status": "complete", "text": "好"})
			continue
		}
		p.mu.Lock()
		p.methods = append(p.methods, message.Method)
		if message.Method == "prompt.submit" {
			p.submitted = append(p.submitted, message.Params)
		}
		p.mu.Unlock()
		p.mu.Lock()
		hold, silent := p.late[message.Method], p.silent[message.Method]
		refuse := message.Method == "prompt.submit" && p.held > 0
		if refuse {
			p.held--
		}
		if message.Method == "session.title" {
			p.titles = append(p.titles, fmt.Sprint(message.Params["title"]))
		}
		p.mu.Unlock()
		if silent {
			continue
		}
		if refuse {
			send(map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": map[string]any{"code": 4009, "message": "session busy"}})
			continue
		}
		if message.Method == "prompt.submit" && p.noCutBack && message.Params["truncate_before_row_id"] != nil {
			send(map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": map[string]any{"code": 4018, "message": "target user message is no longer in session history"}})
			continue
		}
		if message.Method == "session.resume" && p.unresumable {
			send(map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": map[string]any{"code": 4007, "message": "session not found"}})
			continue
		}
		if hold > 0 {
			time.Sleep(hold)
		}
		result := map[string]any{}
		switch message.Method {
		case "session.create":
			result = map[string]any{"session_id": "0a1b2c3d", "stored_session_id": planStored}
		case "session.resume":
			result = map[string]any{"session_id": "0a1b2c3d"}
		case "session.history":
			result = map[string]any{"messages": []map[string]any{{"role": "user", "_row_id": 7}, {"role": "assistant", "_row_id": 8}}}
		case "session.interrupt":
			result = map[string]any{"status": "interrupted"}
		}
		send(map[string]any{"jsonrpc": "2.0", "id": message.ID, "result": result})
		switch message.Method {
		case "prompt.submit":
			switch p.script {
			case "settle":
				ev("tool.start", map[string]any{"name": "mcp__videocut__reply"})
				ev("tool.complete", map[string]any{"name": "mcp__videocut__reply"})
				ev("message.delta", map[string]any{"text": "已经"})
			case "silent":
				ev("tool.start", map[string]any{"name": "mcp__videocut__reply"})
				ev("tool.complete", map[string]any{"name": "mcp__videocut__reply"})
				go func() {
					p.mu.Lock()
					tail := p.tail
					p.mu.Unlock()
					time.Sleep(tail)
					ev("message.complete", map[string]any{"status": "complete", "text": "[SILENT]"})
				}()
			case "text":
				ev("message.complete", map[string]any{"status": "complete", "text": "你好"})
			case "error":
				ev("message.complete", map[string]any{"status": "error", "error": "model unreachable"})
			case "approval":
				send(map[string]any{"jsonrpc": "2.0", "id": "srq-0123456789ab", "method": "approval", "params": map[string]any{"session_id": "0a1b2c3d"}})
			}
		case "session.interrupt":
			ev("message.complete", map[string]any{"status": "interrupted"})
		}
	}
}

func (p *planServe) seen() (methods, answered, deleted []string, submitted []map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.methods), slices.Clone(p.answered), slices.Clone(p.deleted), slices.Clone(p.submitted)
}

func countOf(values []string, value string) int {
	n := 0
	for _, v := range values {
		if v == value {
			n++
		}
	}
	return n
}

func newTestCutAsker(p *planServe) *CutAsker {
	asker := NewCutAsker(p, nil, nil)
	asker.forgetBetween = 10 * time.Millisecond
	asker.settle = 200 * time.Millisecond
	return asker
}

func always(done bool) func(context.Context) (bool, error) {
	return func(context.Context) (bool, error) { return done, nil }
}

// A round settled by a tool is answered at once; its turn is left to end as
// any turn, never interrupted, so that Hermes reviews it (the user's choice
// of 2026-12-07, 正常复盘). A sentence that names no opening has a
// conversation of its own, removed once the review had its time.
func TestASettledRoundIsAnsweredAtOnceAndItsTurnLeftToEnd(t *testing.T) {
	p := newPlanServe(t, "silent")
	p.tail = 400 * time.Millisecond
	p.busy = 2
	asker := newTestCutAsker(p)
	asker.linger = 50 * time.Millisecond
	asked := 0
	started := time.Now()
	turn := asker.Ask(t.Context(), "alice", "sample", "", "这一轮的 token：t", func(context.Context) (bool, error) {
		asked++
		return true, nil
	})
	if took := time.Since(started); took >= p.tail {
		t.Fatalf("answered after %s, not before the turn ended", took)
	}
	if !turn.Finished || turn.Reason != "" || turn.Connected == nil || turn.Submitted == nil || turn.Submitted.Before(*turn.Connected) || asked != 1 {
		t.Fatalf("turn %+v, asked %d", turn, asked)
	}
	asker.Wait()
	methods, _, deleted, submitted := p.seen()
	want := []string{"client.capabilities", "session.create", "session.title", "prompt.submit", "session.close"}
	if !slices.Equal(methods, want) {
		t.Fatalf("methods %v, want %v", methods, want)
	}
	if submitted[0]["text"] != "这一轮的 token：t" || submitted[0]["truncate_before_row_id"] != nil {
		t.Fatalf("submitted %v", submitted)
	}
	// Removed although Hermes refused twice while it let go of it; nothing
	// else of the member's is touched.
	if countOf(deleted, planStored) != 1 || countOf(deleted, planLeftover) != 0 || countOf(deleted, planOtherChat) != 0 {
		t.Fatalf("deleted %v", deleted)
	}
}

// The opening's next sentence waits for the turn its last one left running,
// within its own time: it is handed in once that turn ended, uninterrupted.
func TestTheNextSentenceWaitsForTheTurnLeftRunning(t *testing.T) {
	p := newPlanServe(t, "silent")
	p.tail = 300 * time.Millisecond
	asker := newTestCutAsker(p)
	first := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(true))
	second := asker.Ask(t.Context(), "alice", "sample", planOpening, "删掉这个", always(true))
	if !first.Finished || !second.Finished || second.Submitted == nil || second.Submitted.Sub(*first.Submitted) < 300*time.Millisecond {
		t.Fatalf("first %+v, second %+v", first, second)
	}
	asker.Wait()
	if methods, _, _, _ := p.seen(); countOf(methods, "session.interrupt") != 0 || countOf(methods, "session.create") != 1 {
		t.Fatalf("methods %v", methods)
	}
	// One that cannot wait long enough answers it timed out, handing nothing in.
	p.mu.Lock()
	p.tail = time.Second
	p.mu.Unlock()
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(true))
	asker.timeout = 200 * time.Millisecond
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(true)); turn.Reason != CutTimedOut || turn.Connected != nil {
		t.Fatalf("waited past its time: %+v", turn)
	}
	asker.Wait()
	if methods, _, _, _ := p.seen(); countOf(methods, "prompt.submit") != 3 {
		t.Fatalf("methods %v", methods)
	}
}

// A prompt Hermes refuses while the last turn's review holds the conversation
// (session busy) is handed in again, nothing interrupted, until the review
// lets go, within the sentence's own time; past it, the sentence timed out.
// Each conversation has a title of its own: Hermes keeps titles unique.
func TestASentenceWaitsForTheReviewThatHoldsTheConversation(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	asker.busyRetry = 20 * time.Millisecond
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	p.mu.Lock()
	p.held = 3
	p.mu.Unlock()
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "删掉这个", always(false)); !turn.Finished || turn.Reason != "" {
		t.Fatalf("turn %+v", turn)
	}
	methods, _, _, _ := p.seen()
	if countOf(methods, "prompt.submit") != 5 || slices.Contains(methods, "session.interrupt") || countOf(methods, "client.capabilities") != 1 {
		t.Fatalf("methods %v", methods)
	}
	p.mu.Lock()
	p.held = 1000
	p.mu.Unlock()
	asker.timeout = 200 * time.Millisecond
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)); turn.Reason != CutTimedOut || turn.Submitted != nil {
		t.Fatalf("held throughout: %+v", turn)
	}
	if methods, _, _, _ = p.seen(); slices.Contains(methods, "session.interrupt") {
		t.Fatalf("interrupted: %v", methods)
	}
	p.mu.Lock()
	titles := slices.Clone(p.titles)
	p.mu.Unlock()
	if !slices.Equal(titles, []string{"成片页助手 abcdef"}) {
		t.Fatalf("titles %v", titles)
	}
}

// A settled turn that does not end is interrupted at the round's time limit
// (C1), the reply long given; so is one the page leaves, before its
// conversation goes.
func TestASettledTurnThatGoesOnIsInterruptedAtTheLimit(t *testing.T) {
	p := newPlanServe(t, "settle")
	asker := newTestCutAsker(p)
	asker.timeout = 300 * time.Millisecond
	started := time.Now()
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(true)); !turn.Finished || time.Since(started) >= asker.timeout {
		t.Fatalf("turn %+v after %s", turn, time.Since(started))
	}
	if methods, _, _, _ := p.seen(); slices.Contains(methods, "session.interrupt") {
		t.Fatalf("interrupted before the limit: %v", methods)
	}
	asker.Wait()
	if methods, _, _, _ := p.seen(); countOf(methods, "session.interrupt") != 1 {
		t.Fatalf("methods %v", methods)
	}
	asker.timeout = 10 * time.Second
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(true))
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if closed := slices.Index(methods, "session.close"); closed < 0 || countOf(methods[:closed], "session.interrupt") != 2 || countOf(deleted, planStored) != 1 {
		t.Fatalf("left: methods %v, deleted %v", methods, deleted)
	}
}

// One opening of the film page is one conversation (决策 9): its second
// sentence is a turn of the same conversation on the same connection, cut
// back so that the model is given the sentence alone; once the connection
// was let go of, the conversation is resumed; leaving removes it.
func TestOneOpeningIsOneConversationCutBackEachTurn(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	for _, said := range []string{"撤销", "加字幕"} {
		if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, said, always(false)); !turn.Finished {
			t.Fatalf("%s: %+v", said, turn)
		}
	}
	methods, _, _, submitted := p.seen()
	if countOf(methods, "session.create") != 1 || countOf(methods, "client.capabilities") != 1 || countOf(methods, "session.close") != 0 {
		t.Fatalf("methods %v", methods)
	}
	if submitted[0]["truncate_before_row_id"] != nil || submitted[1]["truncate_before_row_id"] != float64(7) ||
		submitted[1]["confirm_truncate"] != true || submitted[1]["confirm_empty_truncate"] != true || submitted[1]["confirm_deep_truncate"] != true {
		t.Fatalf("submitted %v", submitted)
	}
	// The connection let go of after the background review's time.
	asker.mu.Lock()
	conv := asker.conversations[cutKey("alice", "sample", planOpening)]
	generation := conv.generation
	asker.mu.Unlock()
	asker.letGo(conv, generation)
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)); !turn.Finished {
		t.Fatalf("resumed: %+v", turn)
	}
	methods, _, _, submitted = p.seen()
	if countOf(methods, "session.resume") != 1 || countOf(methods, "session.create") != 1 || submitted[2]["truncate_before_row_id"] != float64(7) {
		t.Fatalf("resumed: methods %v, submitted %v", methods, submitted)
	}
	// Another opening is another conversation.
	asker.Ask(t.Context(), "alice", "sample", "page-fedcba9876543210", "撤销", always(false))
	if methods, _, _, _ = p.seen(); countOf(methods, "session.create") != 2 {
		t.Fatalf("another opening: %v", methods)
	}
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if countOf(methods, "session.close") != 1 || countOf(deleted, planStored) < 1 {
		t.Fatalf("left: methods %v, deleted %v", methods, deleted)
	}
	asker.mu.Lock()
	_, kept := asker.conversations[cutKey("alice", "sample", planOpening)]
	asker.mu.Unlock()
	if kept {
		t.Fatal("the opening is still kept")
	}
	// Leaving an opening that is not there is nothing.
	asker.Leave(t.Context(), "alice", "sample", "page-unknown0000000000")
	asker.Wait()
}

// A conversation whose running turns hold no sentence to cut back to, as
// after a first turn interrupted before Hermes took it, still takes the
// opening's next sentences: asked as they are, not failed one after another
// (12-08 demo).
func TestASentenceWithNothingToCutBackIsAskedAsItIs(t *testing.T) {
	p := newPlanServe(t, "text")
	p.noCutBack = true
	asker := newTestCutAsker(p)
	for _, said := range []string{"你好", "找大海", "找雪山"} {
		if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, said, always(false)); !turn.Finished {
			t.Fatalf("%s: %+v", said, turn)
		}
	}
	methods, _, _, submitted := p.seen()
	if countOf(methods, "client.capabilities") != 1 || len(submitted) != 5 || submitted[4]["truncate_before_row_id"] != nil {
		t.Fatalf("methods %v, submitted %v", methods, submitted)
	}
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
}

// Connecting ahead (Warm) starts the instance and takes up the opening's
// conversation without asking anything: the opening's first sentence then
// uses that connection and conversation, and the page's leaving removes it.
func TestConnectingAheadServesTheFirstSentence(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	asker.Warm(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	methods, _, _, submitted := p.seen()
	if countOf(methods, "client.capabilities") != 1 || countOf(methods, "session.create") != 1 || len(submitted) != 0 {
		t.Fatalf("warmed: methods %v, submitted %v", methods, submitted)
	}
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "找大海", always(false)); !turn.Finished {
		t.Fatalf("asked: %+v", turn)
	}
	methods, _, _, submitted = p.seen()
	if countOf(methods, "client.capabilities") != 1 || countOf(methods, "session.create") != 1 || len(submitted) != 1 || submitted[0]["truncate_before_row_id"] != nil {
		t.Fatalf("asked: methods %v, submitted %v", methods, submitted)
	}
	// Warming an opening already connected asks nothing more.
	asker.Warm(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if methods, _, _, _ = p.seen(); countOf(methods, "client.capabilities") != 1 || countOf(methods, "session.create") != 1 {
		t.Fatalf("warmed again: %v", methods)
	}
	// An instance it cannot reach is no failure of the page's.
	asker.Warm(t.Context(), "bob", "sample", planOpening)
	asker.Wait()
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if _, _, deleted, _ := p.seen(); countOf(deleted, planStored) < 1 {
		t.Fatalf("left: deleted %v", deleted)
	}
}

// Warm-ups are bounded per member (#963 security review): CutWarmMost under
// way, one an opening, none begun for a new opening past cutWarmOpenings
// held, and one that cannot connect lets its opening go.
func TestWarmUpsAreBoundedPerMember(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	ctx := t.Context()
	var begun []*cutConversation
	for i := range CutWarmMost {
		conv, ok := asker.beginWarm(ctx, "alice", "sample", fmt.Sprintf("opening-%d", i))
		if !ok {
			t.Fatalf("warm-up %d not begun", i)
		}
		begun = append(begun, conv)
	}
	if _, ok := asker.beginWarm(ctx, "alice", "sample", "opening-more"); ok {
		t.Fatal("a warm-up past CutWarmMost was begun")
	}
	if _, held := asker.conversations[cutKey("alice", "sample", "opening-more")]; held {
		t.Fatal("a warm-up not begun holds an opening")
	}
	if _, ok := asker.beginWarm(ctx, "dave", "sample", "opening-0"); !ok {
		t.Fatal("another member's warm-up was held back")
	}
	asker.endWarm("alice", begun[0])
	if _, ok := asker.beginWarm(ctx, "alice", "sample", "opening-1"); ok {
		t.Fatal("an opening warming was warmed again")
	}
	if _, ok := asker.beginWarm(ctx, "alice", "sample", "opening-0"); !ok {
		t.Fatal("a warm-up over still holds its place")
	}

	for i := range cutWarmOpenings {
		asker.conversation(ctx, "carol", "sample", fmt.Sprintf("held-%d", i))
	}
	if _, ok := asker.beginWarm(ctx, "carol", "sample", "held-new"); ok {
		t.Fatal("a new opening was warmed past cutWarmOpenings")
	}
	if _, ok := asker.beginWarm(ctx, "carol", "sample", "held-0"); !ok {
		t.Fatal("an opening held was not warmed")
	}

	// bob's instance cannot be reached: the opening is not kept.
	asker.Warm(ctx, "bob", "sample", planOpening)
	asker.Wait()
	asker.mu.Lock()
	defer asker.mu.Unlock()
	for _, conv := range asker.conversations {
		if conv.account == "bob" {
			t.Fatalf("bob's opening kept: %+v", conv.name)
		}
	}
	if asker.warming["bob"] != 0 {
		t.Fatalf("bob's warm-ups under way: %d", asker.warming["bob"])
	}
}

// A warm-up the page sent before it left, reaching the server after the
// leaving, does not begin the conversation again (#963 review), until
// cutLeftHold is past.
func TestAWarmUpAfterLeavingIsNotBegun(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	now := time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	asker.now = func() time.Time { return now }
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Warm(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if methods, _, _, _ := p.seen(); countOf(methods, "session.create") != 0 {
		t.Fatalf("warmed after leaving: %v", methods)
	}
	if len(asker.conversations) != 0 {
		t.Fatalf("held %d openings", len(asker.conversations))
	}
	now = now.Add(cutLeftHold)
	asker.Warm(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if methods, _, _, _ := p.seen(); countOf(methods, "session.create") != 1 {
		t.Fatalf("warmed past the hold: %v", methods)
	}
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
}

// An opening the page never said it left is removed once unused for CutIdle.
func TestAnIdleConversationIsRemoved(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	asker.now = func() time.Time { return now }
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.Wait()
	now = now.Add(CutIdle - time.Minute)
	asker.sweep()
	asker.Wait()
	if _, _, deleted, _ := p.seen(); countOf(deleted, planStored) != 0 {
		t.Fatalf("removed before its time: %v", deleted)
	}
	now = now.Add(2 * time.Minute)
	asker.sweep()
	asker.Wait()
	if _, _, deleted, _ := p.seen(); countOf(deleted, planStored) != 1 || len(asker.conversations) != 0 {
		t.Fatalf("idle: deleted %v, kept %d", deleted, len(asker.conversations))
	}
}

// A round given up on at the time limit is interrupted too: a VideoCut call
// it waits for is let go of without counting towards Hermes's circuit
// breaker (C1, measured 2026-12-07).
func TestARoundPastItsTimeIsInterrupted(t *testing.T) {
	p := newPlanServe(t, "hang")
	asker := newTestCutAsker(p)
	asker.timeout = 300 * time.Millisecond
	turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	methods, _, _, _ := p.seen()
	if turn.Finished || turn.Reason != CutTimedOut || turn.Submitted == nil {
		t.Fatalf("turn %+v", turn)
	}
	if !slices.Contains(methods, "session.interrupt") {
		t.Fatalf("methods %v", methods)
	}
}

// A tool call that does not settle the round leaves the model to go on; its
// turn ending with words alone is finished (VideoCut answers fallback).
func TestATurnThatEndsIsFinished(t *testing.T) {
	for _, c := range []struct {
		script   string
		finished bool
		reason   string
	}{
		{"text", true, ""},
		{"error", false, CutModelError},
		{"approval", true, ""},
	} {
		t.Run(c.script, func(t *testing.T) {
			p := newPlanServe(t, c.script)
			asker := newTestCutAsker(p)
			turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "你好", always(false))
			methods, answered, _, _ := p.seen()
			if turn.Finished != c.finished || turn.Reason != c.reason {
				t.Fatalf("turn %+v", turn)
			}
			if slices.Contains(methods, "session.interrupt") {
				t.Fatalf("a turn that ended was interrupted: %v", methods)
			}
			if c.script == "approval" && (len(answered) != 1 || !strings.Contains(answered[0], `"choice":"deny"`)) {
				t.Fatalf("the approval was answered %v", answered)
			}
		})
	}
}

// A member without a planning instance, or an instance that cannot be
// reached, is why the model could not be used; nothing was handed in.
func TestAnUnreachableInstanceSaysWhy(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	if turn := asker.Ask(t.Context(), "bob", "sample", planOpening, "撤销", nil); turn.Reason != CutVNASOff || turn.Connected != nil || turn.Finished {
		t.Fatalf("no instance: %+v", turn)
	}
	broken := NewCutAsker(connectorFunc(func(context.Context, string, bool) (net.Conn, string, error) {
		return nil, "", errors.New("the File Broker is not answering")
	}), nil, nil)
	if turn := broken.Ask(t.Context(), "alice", "sample", planOpening, "撤销", nil); turn.Reason != CutInstanceFail {
		t.Fatalf("unreachable: %+v", turn)
	}
	rejected := NewCutAsker(connectorFunc(func(context.Context, string, bool) (net.Conn, string, error) {
		return nil, "", ErrSessionRejected
	}), nil, nil)
	if turn := rejected.Ask(t.Context(), "alice", "sample", "", "撤销", nil); turn.Reason != CutNotConnected {
		t.Fatalf("session refused: %+v", turn)
	}
}

type connectorFunc func(context.Context, string, bool) (net.Conn, string, error)

func (f connectorFunc) Connect(ctx context.Context, account string, fresh bool) (net.Conn, string, error) {
	return f(ctx, account, fresh)
}

// A sentence the time limit catches while it is getting ready is never
// handed in; one it catches as it is handed in is interrupted, never left
// (C1, review of ea947db1); a conversation begun as the limit passed is
// known, and removed when the page leaves.
func TestTheTimeLimitHandsNothingInAndLeavesNothingRunning(t *testing.T) {
	t.Run("caught getting ready", func(t *testing.T) {
		p := newPlanServe(t, "text")
		asker := newTestCutAsker(p)
		asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
		// The second sentence's cutting back answers after the limit.
		p.mu.Lock()
		p.late = map[string]time.Duration{"session.history": 400 * time.Millisecond}
		p.mu.Unlock()
		asker.timeout = 200 * time.Millisecond
		turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
		methods, _, _, _ := p.seen()
		if turn.Reason != CutTimedOut || turn.Submitted != nil || countOf(methods, "prompt.submit") != 1 || countOf(methods, "session.interrupt") != 0 {
			t.Fatalf("turn %+v, methods %v", turn, methods)
		}
	})
	t.Run("caught as it is handed in", func(t *testing.T) {
		p := newPlanServe(t, "text")
		p.late = map[string]time.Duration{"prompt.submit": 400 * time.Millisecond}
		asker := newTestCutAsker(p)
		asker.timeout = 200 * time.Millisecond
		turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
		methods, _, _, _ := p.seen()
		if turn.Reason != CutTimedOut || turn.Finished || countOf(methods, "prompt.submit") != 1 {
			t.Fatalf("turn %+v, methods %v", turn, methods)
		}
		if i := slices.Index(methods, "prompt.submit"); i < 0 || !slices.Contains(methods[i:], "session.interrupt") {
			t.Fatalf("the turn handed in was not interrupted: %v", methods)
		}
	})
	t.Run("a conversation begun as the limit passed", func(t *testing.T) {
		p := newPlanServe(t, "text")
		p.late = map[string]time.Duration{"session.create": 400 * time.Millisecond}
		asker := newTestCutAsker(p)
		asker.timeout = 200 * time.Millisecond
		turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
		methods, _, _, _ := p.seen()
		if turn.Reason != CutTimedOut || countOf(methods, "prompt.submit") != 0 {
			t.Fatalf("turn %+v, methods %v", turn, methods)
		}
		asker.Leave(t.Context(), "alice", "sample", planOpening)
		asker.Wait()
		if _, _, deleted, _ := p.seen(); countOf(deleted, planStored) < 1 {
			t.Fatalf("the conversation begun late was left: %v", deleted)
		}
	})
}

// A sentence that waited for its turn while the page left ends there: no
// conversation is begun for an opening that is gone (#887 self-review).
func TestASentenceThatWaitedThroughTheLeavingEndsThere(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.mu.Lock()
	stale := asker.conversations[cutKey("alice", "sample", planOpening)]
	asker.mu.Unlock()
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if conv, ok := asker.take(t.Context(), stale, "alice", "sample", planOpening); ok || conv != nil {
		t.Fatalf("took %p after the leaving", conv)
	}
	asker.mu.Lock()
	_, kept := asker.conversations[cutKey("alice", "sample", planOpening)]
	asker.mu.Unlock()
	if kept {
		t.Fatal("an opening that is gone is kept again")
	}
}

// Two sentences said back to back and the page leaving at once leave nothing:
// the one under way is interrupted, the one waiting for its turn ends without
// asking, and the conversation and its record go (#887 self-review).
func TestLeavingStopsTheSentencesWaitingToo(t *testing.T) {
	p := newPlanServe(t, "hang")
	records := &memoryRecords{now: time.Now}
	asker := NewCutAsker(p, records, nil)
	asker.forgetBetween = 10 * time.Millisecond
	turns := make(chan CutTurn, 2)
	go func() { turns <- asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)) }()
	for range 200 {
		if methods, _, _, _ := p.seen(); slices.Contains(methods, "prompt.submit") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	go func() { turns <- asker.Ask(t.Context(), "alice", "sample", planOpening, "删掉这个", always(false)) }()
	time.Sleep(100 * time.Millisecond)
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	for range 2 {
		select {
		case turn := <-turns:
			if turn.Finished || turn.Reason != CutTimedOut {
				t.Fatalf("turn %+v", turn)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("a sentence was not stopped")
		}
	}
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if countOf(methods, "session.create") != 1 || countOf(methods, "prompt.submit") != 1 || !slices.Equal(deleted, []string{planStored}) || len(records.stored()) != 0 {
		t.Fatalf("methods %v, deleted %v, kept %v", methods, deleted, records.stored())
	}
	asker.mu.Lock()
	left := len(asker.conversations)
	asker.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d openings kept", left)
	}
}

// A conversation whose record cannot be written would be left among the
// member's conversations by a restart: it is removed at once, and the
// sentence is not asked (#887 self-review).
func TestAConversationThatCannotBeNotedIsRemovedAtOnce(t *testing.T) {
	p := newPlanServe(t, "text")
	records := &memoryRecords{now: time.Now, refuse: true}
	asker := NewCutAsker(p, records, nil)
	asker.forgetBetween = 10 * time.Millisecond
	turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if turn.Finished || turn.Reason != CutInstanceFail || turn.Submitted != nil {
		t.Fatalf("turn %+v", turn)
	}
	if slices.Contains(methods, "prompt.submit") || !slices.Contains(methods, "session.close") || !slices.Equal(deleted, []string{planStored}) {
		t.Fatalf("methods %v, deleted %v", methods, deleted)
	}
}

// Past the time limit, every step shares one grace (CutGrace): a sentence
// whose prompt or conversation is never answered, nor its interrupt, ends
// within the limit and the grace, so the page, which waits 30 s, is told 503
// (review of 087f8cbe). The call limit, at its 5 s, would otherwise add up.
func TestTheWorstSentenceEndsWithinTheLimitAndTheGrace(t *testing.T) {
	for _, c := range []struct {
		name   string
		silent map[string]bool
	}{
		{"its prompt and the interrupt unanswered", map[string]bool{"prompt.submit": true, "session.interrupt": true}},
		{"its conversation unanswered", map[string]bool{"session.create": true}},
		{"its title unanswered", map[string]bool{"session.title": true, "prompt.submit": true, "session.interrupt": true}},
	} {
		t.Run(c.name, func(t *testing.T) {
			p := newPlanServe(t, "hang")
			p.silent = c.silent
			asker := newTestCutAsker(p)
			asker.timeout, asker.grace = 300*time.Millisecond, 300*time.Millisecond
			started := time.Now()
			turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
			if took := time.Since(started); took > asker.timeout+asker.grace+cutLastWord+cutWriteTimeout {
				t.Fatalf("took %s, past %s and the grace", took, asker.timeout)
			}
			if turn.Finished || turn.Reason == "" {
				t.Fatalf("turn %+v", turn)
			}
			methods, _, _, _ := p.seen()
			if i := slices.Index(methods, "prompt.submit"); i >= 0 && !slices.Contains(methods[i:], "session.interrupt") {
				t.Fatalf("a prompt handed in was not interrupted: %v", methods)
			}
		})
	}
}

// A prompt Hermes takes and never answers is interrupted once the call's
// limit gives up on it, before the connection goes (review of 087f8cbe).
func TestAPromptNeverAnsweredIsInterrupted(t *testing.T) {
	p := newPlanServe(t, "text")
	p.silent = map[string]bool{"prompt.submit": true}
	asker := newTestCutAsker(p)
	asker.call = 100 * time.Millisecond
	turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	methods, _, _, _ := p.seen()
	if turn.Finished || turn.Reason != CutInstanceFail || turn.Submitted != nil {
		t.Fatalf("turn %+v", turn)
	}
	if i := slices.Index(methods, "prompt.submit"); i < 0 || !slices.Contains(methods[i:], "session.interrupt") {
		t.Fatalf("the prompt never answered was not interrupted: %v", methods)
	}
}

// memoryRecords stands in for VideoCut's records of the openings'
// conversations, one member's.
type memoryRecords struct {
	mu      sync.Mutex
	now     func() time.Time
	records []CutRecord
	// listing, when set, is told of each List, which then waits for hold
	// to close.
	listing chan struct{}
	hold    chan struct{}
	// refuse makes Keep fail, as when VideoCut's store cannot be written.
	refuse bool
}

func (m *memoryRecords) Keep(_ context.Context, project, conversation, stored string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.refuse {
		return errors.New("the store is read-only")
	}
	for i, r := range m.records {
		if r.Project == project && r.Conversation == conversation {
			if m.records[i].Stored != stored {
				m.records[i].Left = false
			}
			m.records[i].Stored, m.records[i].Used = stored, m.now()
			return nil
		}
	}
	m.records = append(m.records, CutRecord{Project: project, Conversation: conversation, Stored: stored, Used: m.now()})
	return nil
}

func (m *memoryRecords) Left(_ context.Context, stored string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, r := range m.records {
		if r.Stored == stored {
			m.records[i].Left = true
		}
	}
	return nil
}

func (m *memoryRecords) List(context.Context) ([]CutRecord, error) {
	if m.listing != nil {
		m.listing <- struct{}{}
		<-m.hold
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := slices.Clone(m.records)
	slices.SortStableFunc(out, func(a, b CutRecord) int { return a.Used.Compare(b.Used) })
	return out, nil
}

func (m *memoryRecords) Forget(_ context.Context, stored string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.records = slices.DeleteFunc(m.records, func(r CutRecord) bool { return r.Stored == stored })
	return nil
}

func (m *memoryRecords) stored() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for _, r := range m.records {
		out = append(out, r.Stored)
	}
	return out
}

// An opening's conversation is kept past a restart: the next run resumes it
// rather than begin another (#887 contract review).
func TestAnOpeningsConversationOutlivesARestart(t *testing.T) {
	p := newPlanServe(t, "text")
	records := &memoryRecords{now: time.Now}
	first := NewCutAsker(p, records, nil)
	first.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	first.Wait()
	if kept := records.stored(); !slices.Equal(kept, []string{planStored}) {
		t.Fatalf("kept %v", kept)
	}
	second := NewCutAsker(p, records, nil)
	second.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	second.Wait()
	methods, _, deleted, _ := p.seen()
	if countOf(methods, "session.create") != 1 || countOf(methods, "session.resume") != 1 || len(deleted) != 0 {
		t.Fatalf("methods %v, deleted %v", methods, deleted)
	}
	// Leaving from the second run removes it, and its record.
	second.Leave(t.Context(), "alice", "sample", planOpening)
	second.Wait()
	if _, _, deleted, _ = p.seen(); !slices.Equal(deleted, []string{planStored}) || len(records.stored()) != 0 {
		t.Fatalf("deleted %v, kept %v", deleted, records.stored())
	}
}

// The member's next sentence removes their conversations left unused for
// CutIdle, and the least recently used past CutMost, while their session
// lets anas-api in (ADR 0024 decision 10).
func TestTheMembersNextSentenceRemovesWhatWasLeft(t *testing.T) {
	p := newPlanServe(t, "text")
	now := time.Now()
	records := &memoryRecords{now: func() time.Time { return now }}
	// One three hours unused; eight more, of the last minutes.
	records.records = append(records.records, CutRecord{Project: "sample", Conversation: "page-left-behind-000000", Stored: planLeftover, Used: now.Add(-3 * time.Hour)})
	for i := range CutMost {
		records.records = append(records.records, CutRecord{Project: "sample", Conversation: fmt.Sprintf("page-recent-%010d", i),
			Stored: fmt.Sprintf("20261207_0900%02d_cccccc", i), Used: now.Add(time.Duration(i-10) * time.Minute)})
	}
	asker := NewCutAsker(p, records, nil)
	asker.now = func() time.Time { return now }
	// A warm-up removes none of them: only a sentence does (#963 review).
	asker.Warm(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if _, _, deleted, _ := p.seen(); len(deleted) != 0 {
		t.Fatalf("a warm-up removed %v", deleted)
	}
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.Wait()
	_, _, deleted, _ := p.seen()
	slices.Sort(deleted)
	// Ten openings would be kept: the one unused for hours and the least
	// recently used of the rest go, CutMost stay.
	if want := []string{planLeftover, "20261207_090000_cccccc"}; !slices.Equal(deleted, want) {
		t.Fatalf("deleted %v, want %v", deleted, want)
	}
	if kept := records.stored(); len(kept) != CutMost || slices.Contains(kept, planLeftover) || !slices.Contains(kept, planStored) {
		t.Fatalf("kept %v", kept)
	}
}

// An opening that never had a sentence has no conversation: its leaving asks
// nothing of the instance.
func TestLeavingAnOpeningWithoutAConversationAsksNothing(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := NewCutAsker(p, &memoryRecords{now: time.Now}, nil)
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if methods, _, deleted, _ := p.seen(); len(methods) != 0 || len(deleted) != 0 {
		t.Fatalf("asked %v, deleted %v", methods, deleted)
	}
}

// The page leaving while a sentence of the opening is under way stops it,
// its turn interrupted, and then removes the conversation (#887 contract review).
func TestLeavingStopsTheSentenceUnderWay(t *testing.T) {
	p := newPlanServe(t, "hang")
	asker := NewCutAsker(p, &memoryRecords{now: time.Now}, nil)
	asker.forgetBetween = 10 * time.Millisecond
	done := make(chan CutTurn, 1)
	go func() { done <- asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)) }()
	for range 200 {
		if methods, _, _, _ := p.seen(); slices.Contains(methods, "prompt.submit") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	started := time.Now()
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	var turn CutTurn
	select {
	case turn = <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the sentence under way was not stopped")
	}
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if turn.Finished || time.Since(started) > 4*time.Second {
		t.Fatalf("turn %+v", turn)
	}
	if i := slices.Index(methods, "session.interrupt"); i < 0 || i > slices.Index(methods, "session.close") || !slices.Equal(deleted, []string{planStored}) {
		t.Fatalf("methods %v, deleted %v", methods, deleted)
	}
}

// The opening's next sentence, which notes its context as it comes, may come
// while the first is still looking up the records; the first reads none of
// that unlocked (review of 78ae57b9: go test -race catches it).
func TestASentenceThatComesDuringTheLookUpRacesWithNothing(t *testing.T) {
	p := newPlanServe(t, "text")
	now := time.Now()
	records := &memoryRecords{now: func() time.Time { return now }, listing: make(chan struct{}), hold: make(chan struct{})}
	records.records = append(records.records, CutRecord{Project: "sample", Conversation: "page-left-behind-000000", Stored: planLeftover, Used: now.Add(-3 * time.Hour)})
	asker := NewCutAsker(p, records, nil)
	asker.forgetBetween = 10 * time.Millisecond
	var asked sync.WaitGroup
	asked.Go(func() { asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)) })
	<-records.listing
	asked.Go(func() { asker.Ask(t.Context(), "alice", "sample", planOpening, "删掉这个", always(false)) })
	// The second sentence notes its context, then waits for its turn.
	time.Sleep(100 * time.Millisecond)
	close(records.hold)
	asked.Wait()
	asker.Wait()
	if _, _, deleted, _ := p.seen(); !slices.Equal(deleted, []string{planLeftover}) {
		t.Fatalf("deleted %v", deleted)
	}
}

// A conversation Hermes refuses to resume may still be stored: it is removed
// before the opening's record names the new one; one whose removal fails is
// kept in a record of its own, noted as left, and the member's next sentence
// removes it (#945 review).
func TestAConversationThatCannotBeResumedIsRemovedAllTheSame(t *testing.T) {
	t.Run("removed at once", func(t *testing.T) {
		p := newPlanServe(t, "text")
		p.unresumable = true
		records := &memoryRecords{now: time.Now}
		records.records = append(records.records, CutRecord{Project: "sample", Conversation: planOpening, Stored: planLeftover, Used: time.Now()})
		asker := NewCutAsker(p, records, nil)
		asker.forgetBetween = 10 * time.Millisecond
		if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false)); !turn.Finished {
			t.Fatalf("turn %+v", turn)
		}
		asker.Wait()
		methods, _, deleted, _ := p.seen()
		if countOf(methods, "session.resume") != 1 || countOf(methods, "session.create") != 1 || !slices.Equal(deleted, []string{planLeftover}) {
			t.Fatalf("methods %v, deleted %v", methods, deleted)
		}
		if kept := records.stored(); !slices.Equal(kept, []string{planStored}) {
			t.Fatalf("kept %v", kept)
		}
	})
	t.Run("removed at the next sentence", func(t *testing.T) {
		p := newPlanServe(t, "text")
		p.unresumable = true
		p.busy = cutForgetTries
		records := &memoryRecords{now: time.Now}
		records.records = append(records.records, CutRecord{Project: "sample", Conversation: planOpening, Stored: planLeftover, Used: time.Now()})
		asker := NewCutAsker(p, records, nil)
		asker.forgetBetween = 10 * time.Millisecond
		asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
		asker.Wait()
		if _, _, deleted, _ := p.seen(); len(deleted) != 0 {
			t.Fatalf("deleted %v while Hermes held it", deleted)
		}
		records.mu.Lock()
		left := slices.ContainsFunc(records.records, func(r CutRecord) bool { return r.Stored == planLeftover && r.Left })
		records.mu.Unlock()
		if !left || !slices.Contains(records.stored(), planStored) {
			t.Fatalf("records %+v", records.records)
		}
		asker.Ask(t.Context(), "alice", "sample", "page-fedcba9876543210", "撤销", always(false))
		asker.Wait()
		if _, _, deleted, _ := p.seen(); !slices.Equal(deleted, []string{planLeftover}) || slices.Contains(records.stored(), planLeftover) {
			t.Fatalf("deleted %v, kept %v", deleted, records.stored())
		}
	})
}

// An opening the page left whose conversation could not be removed then is
// removed at the member's next sentence, however recently it was used: it is
// noted as left, not left to be unused for CutIdle (#945 review).
func TestALeftConversationIsRemovedAtTheNextSentence(t *testing.T) {
	p := newPlanServe(t, "text")
	records := &memoryRecords{now: time.Now}
	asker := NewCutAsker(p, records, nil)
	asker.forgetBetween = 10 * time.Millisecond
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.Wait()
	p.mu.Lock()
	p.busy = cutForgetTries
	p.mu.Unlock()
	asker.Leave(t.Context(), "alice", "sample", planOpening)
	asker.Wait()
	if _, _, deleted, _ := p.seen(); len(deleted) != 0 {
		t.Fatalf("deleted %v while Hermes held it", deleted)
	}
	records.mu.Lock()
	left := len(records.records) == 1 && records.records[0].Left
	records.mu.Unlock()
	if !left {
		t.Fatalf("records %+v", records.records)
	}
	// Moments later, another opening's first sentence.
	asker.Ask(t.Context(), "alice", "sample", "page-fedcba9876543210", "撤销", always(false))
	asker.Wait()
	if _, _, deleted, _ := p.seen(); !slices.Equal(deleted, []string{planStored}) {
		t.Fatalf("deleted %v", deleted)
	}
}

// A leaving that comes just as a sentence took its turn, before it can be
// stopped, is seen: the sentence ends without asking (#945 review).
func TestALeavingAsTheTurnIsTakenStopsTheSentence(t *testing.T) {
	p := newPlanServe(t, "text")
	asker := newTestCutAsker(p)
	asker.Ask(t.Context(), "alice", "sample", planOpening, "撤销", always(false))
	asker.tookTurn = func() { asker.Leave(t.Context(), "alice", "sample", planOpening) }
	if turn := asker.Ask(t.Context(), "alice", "sample", planOpening, "删掉这个", always(false)); turn.Reason != CutTimedOut || turn.Submitted != nil {
		t.Fatalf("turn %+v", turn)
	}
	asker.Wait()
	methods, _, deleted, _ := p.seen()
	if countOf(methods, "prompt.submit") != 1 || !slices.Equal(deleted, []string{planStored}) {
		t.Fatalf("methods %v, deleted %v", methods, deleted)
	}
}
