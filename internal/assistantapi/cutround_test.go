package assistantapi

import (
	"context"
	"encoding/json"
	"errors"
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

// planServe stands in for a member's planning instance (`hermes serve`) for
// the film page's assistant: its gateway, which plays the turn the test
// scripts, and the removal of a conversation.
type planServe struct {
	t      *testing.T
	server *httptest.Server
	// script is what the turn does once the prompt is handed in: "settle"
	// calls a tool and then keeps writing until interrupted, "text" ends
	// with words alone, "error" ends with the model failing, "hang" does
	// nothing, "approval" asks for an approval first, then ends.
	script string
	// busy is how many removals are refused as session_busy first.
	busy int

	mu       sync.Mutex
	methods  []string
	prompt   string
	answered []string
	deleted  []string
}

func newPlanServe(t *testing.T, script string) *planServe {
	t.Helper()
	p := &planServe{t: t, script: script}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ws", p.gateway)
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
			Result map[string]any  `json:"result"`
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
		p.mu.Unlock()
		result := map[string]any{}
		switch message.Method {
		case "session.create":
			result = map[string]any{"session_id": "0a1b2c3d", "stored_session_id": "20261207_101010_abcdef"}
		case "session.interrupt":
			result = map[string]any{"status": "interrupted"}
		}
		send(map[string]any{"jsonrpc": "2.0", "id": message.ID, "result": result})
		switch message.Method {
		case "prompt.submit":
			p.mu.Lock()
			p.prompt, _ = message.Params["text"].(string)
			p.mu.Unlock()
			switch p.script {
			case "settle":
				ev("tool.start", map[string]any{"name": "mcp__videocut__reply"})
				ev("tool.complete", map[string]any{"name": "mcp__videocut__reply"})
				ev("message.delta", map[string]any{"text": "已经"})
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

func (p *planServe) seen() ([]string, []string, []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.methods), slices.Clone(p.answered), slices.Clone(p.deleted)
}

func newTestCutAsker(p *planServe) *CutAsker {
	asker := NewCutAsker(p, nil)
	asker.forgetBetween = 10 * time.Millisecond
	return asker
}

// A round settled by a tool stops the model at once: the turn is
// interrupted, never just left (C1), and the conversation is removed.
func TestASettledRoundInterruptsTheTurn(t *testing.T) {
	p := newPlanServe(t, "settle")
	p.busy = 2
	asker := newTestCutAsker(p)
	asked := 0
	turn := asker.Ask(t.Context(), "alice", "这一轮的 token：t", func(context.Context) (bool, error) {
		asked++
		return true, nil
	})
	asker.Wait()
	methods, _, deleted := p.seen()
	if !turn.Finished || turn.Reason != "" || turn.Connected == nil || turn.Submitted == nil || turn.Submitted.Before(*turn.Connected) || asked != 1 {
		t.Fatalf("turn %+v, asked %d", turn, asked)
	}
	want := []string{"client.capabilities", "session.create", "prompt.submit", "session.interrupt", "session.close"}
	if !slices.Equal(methods, want) {
		t.Fatalf("methods %v, want %v", methods, want)
	}
	// Removed although Hermes refused twice while it let go of it.
	p.mu.Lock()
	prompt := p.prompt
	p.mu.Unlock()
	if !slices.Equal(deleted, []string{"20261207_101010_abcdef"}) || prompt != "这一轮的 token：t" {
		t.Fatalf("deleted %v, prompt %q", deleted, prompt)
	}
}

// A round given up on at the time limit is interrupted too: a VideoCut call
// it waits for is let go of without counting towards Hermes's circuit
// breaker (C1, measured 2026-12-07).
func TestARoundPastItsTimeIsInterrupted(t *testing.T) {
	p := newPlanServe(t, "hang")
	asker := newTestCutAsker(p)
	asker.timeout = 300 * time.Millisecond
	turn := asker.Ask(t.Context(), "alice", "撤销", func(context.Context) (bool, error) { return false, nil })
	asker.Wait()
	methods, _, deleted := p.seen()
	if turn.Finished || turn.Reason != CutTimedOut || turn.Submitted == nil {
		t.Fatalf("turn %+v", turn)
	}
	if !slices.Contains(methods, "session.interrupt") || len(deleted) != 1 {
		t.Fatalf("methods %v, deleted %v", methods, deleted)
	}
}

// A tool call that does not settle the round leaves the model to go on; its
// turn ending with words alone is finished (VideoCut answers fallback).
func TestATurnThatEndsIsFinished(t *testing.T) {
	for _, c := range []struct {
		script   string
		settled  bool
		finished bool
		reason   string
	}{
		{"text", false, true, ""},
		{"error", false, false, CutModelError},
		{"approval", false, true, ""},
	} {
		t.Run(c.script, func(t *testing.T) {
			p := newPlanServe(t, c.script)
			asker := newTestCutAsker(p)
			turn := asker.Ask(t.Context(), "alice", "你好", func(context.Context) (bool, error) { return c.settled, nil })
			asker.Wait()
			methods, answered, _ := p.seen()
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
	if turn := asker.Ask(t.Context(), "bob", "撤销", nil); turn.Reason != CutVNASOff || turn.Connected != nil || turn.Finished {
		t.Fatalf("no instance: %+v", turn)
	}
	broken := NewCutAsker(connectorFunc(func(context.Context, string, bool) (net.Conn, string, error) {
		return nil, "", errors.New("the File Broker is not answering")
	}), nil)
	if turn := broken.Ask(t.Context(), "alice", "撤销", nil); turn.Reason != CutInstanceFail {
		t.Fatalf("unreachable: %+v", turn)
	}
	rejected := NewCutAsker(connectorFunc(func(context.Context, string, bool) (net.Conn, string, error) {
		return nil, "", ErrSessionRejected
	}), nil)
	if turn := rejected.Ask(t.Context(), "alice", "撤销", nil); turn.Reason != CutNotConnected {
		t.Fatalf("session refused: %+v", turn)
	}
}

type connectorFunc func(context.Context, string, bool) (net.Conn, string, error)

func (f connectorFunc) Connect(ctx context.Context, account string, fresh bool) (net.Conn, string, error) {
	return f(ctx, account, fresh)
}
