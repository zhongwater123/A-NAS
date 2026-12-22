package assistantapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
)

// fakeCloak stands in for internal/cloakapi: one tool waits for a card. Its
// tool runs as soon as the card is approved, unless lost says the call
// never reached it.
type fakeCloak struct {
	mu     sync.Mutex
	calls  []string
	status string
	lost   bool
}

func (c *fakeCloak) note(call string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = append(c.calls, call)
}

func (c *fakeCloak) card(status string) Change {
	raw, _ := json.Marshal(map[string]any{"id": "c10a4001", "status": status, "tool": "cloak_send_letters", "title": "从 alice@mail.test 发 1 封删除信",
		"items": []map[string]string{{"label": "Acxiom LLC <askprivacy@acxiom.com>", "text": "To Acxiom LLC: …"}}})
	return Change{ID: "c10a4001", Status: status, Raw: raw}
}

func (c *fakeCloak) Prepare(_ context.Context, account string, submission Submission) (Change, error) {
	c.note("prepare " + account + " " + submission.Tool + " " + string(submission.Args))
	return c.card("awaiting"), nil
}

func (c *fakeCloak) Decide(_ context.Context, _, id string, decision Decision) (Change, error) {
	c.note(string(decision) + " " + id)
	status := map[Decision]string{Approve: "approved", Reject: "rejected", Expire: "expired"}[decision]
	c.mu.Lock()
	defer c.mu.Unlock()
	if decision == Expire && c.status == "approved" && !c.lost {
		return Change{}, ErrChangeDecided
	}
	c.status = status
	return c.card(status), nil
}

func (c *fakeCloak) Get(_ context.Context, _, id string) (Change, error) {
	c.note("get " + id)
	c.mu.Lock()
	status := c.status
	c.mu.Unlock()
	if status == "approved" {
		status = "applied"
	}
	return c.card(status), nil
}

func (c *fakeCloak) Confirmed(tool string) bool { return tool == "mcp__anas__cloak_send_letters" }

func (c *fakeCloak) ServeAssistant(w http.ResponseWriter, r *http.Request, account string) {
	body, _ := io.ReadAll(r.Body)
	c.note("serve " + account + " " + r.URL.Path + " " + string(body))
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"items":[]}`)
}

func (c *fakeCloak) recorded() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.calls...)
}

func TestCloakToolBecomesACloakCard(t *testing.T) {
	cloak := &fakeCloak{}
	h := newHarness(t, func(options *Options) { options.Cloak = cloak })
	w := h.open()
	w.call("session.create", `{"cols":80}`)
	w.send("prompt.submit", `{"session_id":"`+fakeRuntime+`","text":"letters"}`)
	awaiting := cardOf(w.waitFor(cardIs(cardAwaiting)))
	if awaiting.Kind != kindCloak || awaiting.RequestID != "req-4" || len(awaiting.Change) != 0 || !strings.Contains(string(awaiting.Cloak), "Acxiom") {
		t.Fatalf("card = %+v", awaiting)
	}
	calls := cloak.recorded()
	if len(calls) != 1 || calls[0] != `prepare alice mcp__anas__cloak_send_letters {"profile":"self","brokers":["acxiom"]}` {
		t.Fatalf("cloak calls = %v", calls)
	}
	if changes, _ := h.changes.recorded(); len(changes) != 0 {
		t.Fatalf("the file executor was asked about a cloak tool: %v", changes)
	}
	if response := h.post("/approvals/req-4/confirm"); response.StatusCode != http.StatusOK {
		t.Fatalf("confirm = %d", response.StatusCode)
	}
	applied := cardOf(w.waitFor(cardIs("applied")))
	if applied.Kind != kindCloak || !strings.Contains(string(applied.Cloak), `"status":"applied"`) {
		t.Fatalf("applied card = %+v", applied)
	}
	// The end of the turn asks for the grant to be voided; the cloak says it
	// was used.
	calls = slices.DeleteFunc(cloak.recorded(), func(call string) bool { return call == "expire c10a4001" })
	if len(calls) != 3 || calls[1] != "approve c10a4001" || calls[2] != "get c10a4001" {
		t.Fatalf("cloak calls = %v", calls)
	}
	if h.serve.firstAnswer() != "once" {
		t.Fatalf("Hermes heard %v", h.serve.answers)
	}
}

// A confirmed card whose tool never ran gives up its grant with the turn: a
// later turn calling the same tool needs a card again.
func TestTheTurnEndingVoidsAnUnusedGrant(t *testing.T) {
	cloak := &fakeCloak{lost: true}
	h := newHarness(t, func(options *Options) { options.Cloak = cloak })
	w := h.open()
	w.call("session.create", `{"cols":80}`)
	w.send("prompt.submit", `{"session_id":"`+fakeRuntime+`","text":"letters-lost"}`)
	w.waitFor(cardIs(cardAwaiting))
	if response := h.post("/approvals/req-5/confirm"); response.StatusCode != http.StatusOK {
		t.Fatalf("confirm = %d", response.StatusCode)
	}
	voided := cardOf(w.waitFor(cardIs(cardExpired)))
	if !strings.Contains(string(voided.Cloak), `"status":"expired"`) {
		t.Fatalf("voided card = %+v", voided)
	}
	if calls := cloak.recorded(); !slices.Contains(calls, "approve c10a4001") || calls[len(calls)-1] != "expire c10a4001" {
		t.Fatalf("cloak calls = %v", calls)
	}
}

func TestCloakToolWithoutTheCloakIsDenied(t *testing.T) {
	h := newHarness(t)
	w := h.open()
	w.call("session.create", `{"cols":80}`)
	w.send("prompt.submit", `{"session_id":"`+fakeRuntime+`","text":"letters"}`)
	w.waitFor(func(f frame) bool { return isEvent(f, "message.complete") })
	if choice := h.serve.firstAnswer(); choice != "deny" {
		t.Fatalf("a cloak tool with the cloak off was answered %q", choice)
	}
}

func TestCloakCallsOnTheCompanionSocket(t *testing.T) {
	cloak := &fakeCloak{}
	_, client := companionSocketOf(t, New(Options{Cloak: cloak, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}))
	response, err := client.Post("http://companion/cloak/todo", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("cloak call = %d", response.StatusCode)
	}
	if calls := cloak.recorded(); len(calls) != 1 || calls[0] != "serve alice /cloak/todo {}" {
		t.Fatalf("cloak calls = %v", calls)
	}

	// Without the cloak the route is not there.
	_, off := companionSocketOf(t, New(Options{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}))
	response, err = off.Post("http://companion/cloak/todo", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("cloak call with the cloak off = %d", response.StatusCode)
	}
}
