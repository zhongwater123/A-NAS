package assistantapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// The film page's assistant (#887 12e, docs/architecture/venus-assistant.md
// 决策 2): one sentence of the member's is handed to their planning instance
// (anas-assistant-plan@, the user's choice C of 2026-12-07), whose model
// answers it by calling one of VideoCut's tools with the round's token. The
// connection goes through the File Broker's session gate like the VNAS
// window's (ADR 0024 decision 10); the conversation is the member's, made
// for the one sentence and removed afterwards.
//
// The planning instance runs one MCP connection to VideoCut for all its
// conversations, and Hermes calls it one at a time: a sentence asked while
// a planning round waits for a brief waits behind it (C1, measured
// 2026-12-07). A call that waits past Hermes's timeout counts towards the
// circuit breaker that every conversation of the instance shares, while one
// whose turn is interrupted does not. So a round is always interrupted when
// it is given up on, never just left (C1 report).

// CutTimeout is how long a sentence may take, from reaching the instance to
// the round's reply: within the page's 30 s (决策 2, 退路).
const CutTimeout = 20 * time.Second

// cutCallTimeout bounds each JSON-RPC call of a round, and the interrupt
// and close sent after it.
const cutCallTimeout = 5 * time.Second

// Why a sentence's model could not be used, as VideoCut's record keeps it
// (internal/videocut/domain/testdata/assistant/end-round.json, reasons).
const (
	CutVNASOff       = "vnas_off"
	CutInstanceFail  = "instance_failed"
	CutModelError    = "model_error"
	CutTimedOut      = "timeout"
	CutNotConnected  = "not_connected"
	cutForgetTries   = 12
	cutForgetBetween = 5 * time.Second
)

// CutTurn is how one sentence went: when the instance was reached and the
// prompt handed to it (either nil when it never was); and either the model
// finished, its turn ended or stopped once the round had its reply, or why
// it could not be used.
type CutTurn struct {
	Connected, Submitted *time.Time
	Finished             bool
	Reason               string
}

// CutAsker asks members' planning instances the film page's sentences.
type CutAsker struct {
	// connector reaches the signed-in member's planning instance.
	connector Connector
	logger    *slog.Logger
	timeout   time.Duration
	now       func() time.Time
	// forgetting is the removals of the sentences' conversations under way.
	forgetting sync.WaitGroup
	// forgetBetween is how long a removal waits for the conversation to be
	// let go of before it tries again.
	forgetBetween time.Duration
}

// NewCutAsker returns a CutAsker that reaches planning instances with
// connector.
func NewCutAsker(connector Connector, logger *slog.Logger) *CutAsker {
	if logger == nil {
		logger = slog.Default()
	}
	return &CutAsker{connector: connector, logger: logger, timeout: CutTimeout, now: time.Now, forgetBetween: cutForgetBetween}
}

// Ask hands prompt to the planning instance of account, the member signed in
// on ctx's session, and waits for its model: until its turn ends, or until
// settled, asked after each tool call, reports the round has its reply, or
// until CutTimeout. Whenever it stops waiting on a turn still running, it
// interrupts it first. The conversation is removed afterwards, in the
// background.
func (c *CutAsker) Ask(ctx context.Context, account, prompt string, settled func(context.Context) (bool, error)) CutTurn {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	var turn CutTurn
	gateway, err := c.dial(ctx, account)
	if err != nil {
		turn.Reason = c.unreachable(ctx, account, err)
		return turn
	}
	defer gateway.close()
	if err := gateway.ready(ctx); err != nil {
		turn.Reason = c.unreachable(ctx, account, err)
		return turn
	}
	connected := c.now()
	turn.Connected = &connected
	if _, err := gateway.call(ctx, "client.capabilities", map[string]any{"server_requests": true}); err != nil {
		turn.Reason = c.unreachable(ctx, account, err)
		return turn
	}
	var created struct {
		SessionID string `json:"session_id"`
		StoredID  string `json:"stored_session_id"`
	}
	result, err := gateway.call(ctx, "session.create", map[string]any{"cols": 100})
	if err == nil {
		err = json.Unmarshal(result, &created)
	}
	if err == nil && (!runtimeIDPattern.MatchString(created.SessionID) || !storedIDPattern.MatchString(created.StoredID)) {
		err = fmt.Errorf("session.create answered %.200s", result)
	}
	if err != nil {
		turn.Reason = c.unreachable(ctx, account, err)
		return turn
	}
	defer c.forget(context.WithoutCancel(ctx), account, gateway, created.SessionID, created.StoredID)
	if _, err := gateway.call(ctx, "prompt.submit", map[string]any{"session_id": created.SessionID, "text": prompt}); err != nil {
		turn.Reason = c.unreachable(ctx, account, err)
		return turn
	}
	submitted := c.now()
	turn.Submitted = &submitted
	turn.Finished, turn.Reason = c.wait(ctx, gateway, created.SessionID, settled)
	return turn
}

// wait follows the turn of session until it ends, the round is settled or
// ctx is done, and says whether the model finished, or why not.
func (c *CutAsker) wait(ctx context.Context, gateway *cutGateway, session string, settled func(context.Context) (bool, error)) (bool, string) {
	for {
		var ev event
		select {
		case <-ctx.Done():
			gateway.interrupt(session)
			return false, CutTimedOut
		case <-gateway.closed:
			return false, CutInstanceFail
		case ev = <-gateway.events:
		}
		if ev.SessionID != "" && ev.SessionID != session {
			continue
		}
		switch ev.Type {
		case "tool.complete":
			done, err := settled(ctx)
			if err != nil {
				c.logger.Warn("the film page's round could not be read", "error", err)
				continue
			}
			if done {
				// The tool's result is the reply; what the model would write
				// after it is not the page's (决策 2, 只用工具的结果).
				gateway.interrupt(session)
				return true, ""
			}
		case "message.complete":
			var payload struct {
				Status string `json:"status"`
			}
			_ = json.Unmarshal(ev.Payload, &payload)
			switch payload.Status {
			case "", "complete":
				return true, ""
			case "error":
				return false, CutModelError
			default:
				return false, CutInstanceFail
			}
		}
	}
}

// unreachable is why the instance could not be used, as the record keeps it.
func (c *CutAsker) unreachable(ctx context.Context, account string, err error) string {
	switch {
	case errors.Is(err, ErrNoAssistant):
		return CutVNASOff
	case errors.Is(err, ErrSessionRejected):
		return CutNotConnected
	case ctx.Err() != nil:
		return CutTimedOut
	}
	c.logger.Warn("the film page's assistant could not reach the planning instance", "account", account, "error", err)
	return CutInstanceFail
}

// forget closes the sentence's conversation and removes it, so that it is
// not left among the member's VNAS conversations; Hermes lets go of it once
// it is closed, and a removal it refuses while it is busy is tried again.
func (c *CutAsker) forget(ctx context.Context, account string, gateway *cutGateway, session, stored string) {
	closing, cancel := context.WithTimeout(ctx, cutCallTimeout)
	_, _ = gateway.call(closing, "session.close", map[string]any{"session_id": session})
	cancel()
	rest := &Handler{options: Options{Connector: c.connector}}
	c.forgetting.Go(func() {
		for try := range cutForgetTries {
			removing, cancel := context.WithTimeout(ctx, requestTimeout)
			status, _, err := rest.writeSession(removing, account, http.MethodDelete, stored, nil)
			cancel()
			if err == nil && (status < 300 || status == http.StatusNotFound) {
				return
			}
			if try == cutForgetTries-1 {
				c.logger.Warn("the film page's conversation could not be removed", "account", account, "session", stored, "status", status, "error", err)
				return
			}
			time.Sleep(c.forgetBetween)
		}
	})
}

// Wait waits for the removals of the conversations under way.
func (c *CutAsker) Wait() { c.forgetting.Wait() }

// cutGateway is one JSON-RPC connection to an instance's /api/ws: its events,
// the answers to its calls, and the server's requests, every approval
// refused (nobody approves anything here) and anything else not handled.
type cutGateway struct {
	conn    *websocket.Conn
	events  chan event
	closed  chan struct{}
	mu      sync.Mutex
	next    int
	pending map[string]chan frame
}

func (c *CutAsker) dial(ctx context.Context, account string) (*cutGateway, error) {
	upstream, refused, err := c.dialOnce(ctx, account, false)
	if refused {
		upstream, _, err = c.dialOnce(ctx, account, true)
	}
	if err != nil {
		return nil, err
	}
	gateway := &cutGateway{conn: upstream, events: make(chan event, 256), closed: make(chan struct{}), pending: map[string]chan frame{}}
	// The reading outlives ctx: the interrupt sent once ctx is done waits for its answer.
	go gateway.read(context.WithoutCancel(ctx))
	return gateway, nil
}

func (c *CutAsker) dialOnce(ctx context.Context, account string, fresh bool) (*websocket.Conn, bool, error) {
	return (&Handler{options: Options{Connector: c.connector}}).dialGatewayOnce(ctx, account, fresh)
}

func (g *cutGateway) read(ctx context.Context) {
	defer close(g.closed)
	for {
		_, data, err := g.conn.Read(ctx)
		if err != nil {
			return
		}
		var f frame
		if json.Unmarshal(data, &f) != nil {
			continue
		}
		switch {
		case f.isEvent():
			var ev event
			if json.Unmarshal(f.Params, &ev) == nil {
				select {
				case g.events <- ev:
				default:
					// Nobody reads this many: the turn is long given up on.
				}
			}
		case f.isServerRequest():
			answer := rpcError(f.ID, codeMethodNotFound, "the film page's assistant answers no such request")
			if f.Method == "approval" {
				answer = rpcResult(f.ID, map[string]string{"choice": "deny"})
			}
			// A request left unanswered is refused by Hermes all the same.
			_ = g.send(answer)
		case f.isResponse():
			g.mu.Lock()
			waiter := g.pending[string(f.ID)]
			delete(g.pending, string(f.ID))
			g.mu.Unlock()
			if waiter != nil {
				waiter <- f
			}
		}
	}
}

func (g *cutGateway) send(f frame) error {
	data, err := json.Marshal(f)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), cutCallTimeout)
	defer cancel()
	return g.conn.Write(ctx, websocket.MessageText, data)
}

// ready waits for the instance's gateway.ready: a cold start takes seconds.
func (g *cutGateway) ready(ctx context.Context) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-g.closed:
			return errors.New("the instance closed the connection before it was ready")
		case ev := <-g.events:
			if ev.Type == "gateway.ready" {
				return nil
			}
		}
	}
}

// call makes one JSON-RPC call and returns its result.
func (g *cutGateway) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	encoded, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	waiter := make(chan frame, 1)
	g.mu.Lock()
	g.next++
	id := json.RawMessage(fmt.Sprint(g.next))
	g.pending[string(id)] = waiter
	g.mu.Unlock()
	if err := g.send(frame{JSONRPC: "2.0", ID: id, Method: method, Params: encoded}); err != nil {
		return nil, err
	}
	calling, cancel := context.WithTimeout(ctx, cutCallTimeout)
	defer cancel()
	select {
	case <-calling.Done():
		return nil, fmt.Errorf("%s was not answered: %w", method, calling.Err())
	case <-g.closed:
		return nil, fmt.Errorf("%s: the instance closed the connection", method)
	case reply := <-waiter:
		if len(reply.Error) > 0 {
			return nil, fmt.Errorf("%s: %.300s", method, reply.Error)
		}
		return reply.Result, nil
	}
}

// interrupt stops the turn of session: a VideoCut call it waits for is let
// go of without counting towards Hermes's circuit breaker (C1).
func (g *cutGateway) interrupt(session string) {
	ctx, cancel := context.WithTimeout(context.Background(), cutCallTimeout)
	defer cancel()
	_, _ = g.call(ctx, "session.interrupt", map[string]any{"session_id": session})
}

func (g *cutGateway) close() { _ = g.conn.Close(websocket.StatusNormalClosure, "") }
