package assistantapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// The film page's assistant (#887 12e, docs/architecture/venus-assistant.md
// 决策 2, 9): a sentence of the member's is handed to their planning instance
// (anas-assistant-plan@, the user's choice C of 2026-12-07), whose model
// answers it by calling one of VideoCut's tools with the round's token. The
// connection goes through the File Broker's session gate like the VNAS
// window's (ADR 0024 decision 10).
//
// One opening of the film page is one Hermes conversation (决策 9, the user's
// choice of 2026-12-07): the page names it (its conversationId, opaque, scoped
// to the member and the project: never handed to Hermes), and every sentence
// of that opening is a turn of the conversation anas-api began for it; yet
// each turn gives the model its sentence alone, the conversation cut back
// before its first sentence as it is handed in (prompt.submit's
// truncate_before_row_id; one turn later, a few). Which conversation each
// opening has is kept past a restart (CutRecords). It is removed when the
// page says it left; one left unused for CutIdle may be removed from then
// on: by this run while the member's session still lets it in, and
// otherwise at the member's next sentence, as are those past CutMost (ADR
// 0024 decision 10: anas-api reaches the instance only with the member's
// session). The connection stays open a while after each sentence, for
// Hermes's background review (C2, accepted).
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

// CutGrace is all the time the steps after CutTimeout share: the answer to a
// prompt or a conversation handed in as the limit passed, the interrupt and
// the turn's end. An interrupt the grace left no time for still gets
// cutLastWord for its answer, and a message write takes at most
// cutWriteTimeout: a sentence so ends within 27 s, leaving VideoCut's
// registering and ending and the network their seconds of the page's 30
// (review of 087f8cbe).
const CutGrace = 5 * time.Second

// CutIdle is how long a conversation goes unused before it may be removed,
// for a page that could not say it left (the user's choice of 2026-12-07):
// the earliest, not a promise (see above).
const CutIdle = 2 * time.Hour

// CutTitle begins the title of the film page's conversations, as the member
// sees them among their VNAS conversations while they last; Hermes keeps
// titles unique, so each ends with its stored id's last part (cutTitleOf).
const CutTitle = "成片页助手"

// cutTitleOf is the title of the stored conversation: "成片页助手 356a03" for
// 20261207_093910_356a03.
func cutTitleOf(stored string) string {
	return CutTitle + " " + stored[strings.LastIndexAny(stored, "_-")+1:]
}

const (
	// cutCallTimeout bounds the wait for each JSON-RPC call's answer, within
	// what the round has left.
	cutCallTimeout = 5 * time.Second
	// cutWriteTimeout bounds writing one message to the instance's socket:
	// a local socket takes it at once, and an interrupt is written even
	// once the round's time is all gone.
	cutWriteTimeout = time.Second
	// cutLastWord is how long an interrupt written once the grace is over
	// waits for its answer before the connection goes: closed at once, the
	// connection could take the interrupt down with it unread.
	cutLastWord = time.Second
	// cutSettle is how long an interrupted turn is given to report its end,
	// so that the next sentence's turn starts on a quiet connection.
	cutSettle = 2 * time.Second
	// cutBusyRetry is how often a prompt refused while the last turn's review
	// holds the conversation is handed in again.
	cutBusyRetry = 500 * time.Millisecond
	// cutLinger is how long the connection stays after a sentence: the
	// planner waits as long for the background review (videocut-planning-session.md).
	cutLinger = 150 * time.Second
	// cutSweepEvery is how often idle conversations are looked for.
	cutSweepEvery = 5 * time.Minute
)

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
// finished, its turn ended or its round had its reply, or why it could not
// be used.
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
	grace     time.Duration
	call      time.Duration
	idle      time.Duration
	linger    time.Duration
	settle    time.Duration
	busyRetry time.Duration
	now       func() time.Time
	// forgetBetween is how long a removal waits for the conversation to be
	// let go of before it tries again.
	forgetBetween time.Duration

	// records keeps which conversation each opening has, past a restart
	// (VideoCut's store); nil keeps them in memory alone.
	records CutRecords
	// most is how many openings' conversations a member keeps at once.
	most int
	// tookTurn, for the tests, runs once a sentence took its opening's turn.
	tookTurn func()

	mu            sync.Mutex
	conversations map[string]*cutConversation
	// warming is how many warm-ups each account has under way (Warm).
	warming map[string]int
	// leftAt is when the page left each opening, for cutLeftHold: a warm-up
	// that comes after is not begun (Warm).
	leftAt map[string]time.Time
	// forgetting is the work in the background: removals, and notes of
	// conversations used.
	forgetting sync.WaitGroup
}

// CutMost is how many openings' conversations a member keeps at once: past
// it, the least recently used goes, so that a page naming a new opening for
// every sentence cannot pile conversations up (#887 contract review).
const CutMost = 8

// CutRecord is an opening's conversation as kept: the project, the page's
// name for the opening, the stored conversation, when it was last used, and
// whether the page left it while it could not be removed.
type CutRecord struct {
	Project, Conversation, Stored string
	Used                          time.Time
	Left                          bool
}

// CutRecords keeps, past a restart, which conversation of the member's
// instance each of their openings has (VideoCut keeps them), for the member
// signed in on the context: anas-api reaches the instance only with that
// member's session (ADR 0024 decision 10), so a conversation left unused
// or forgotten by a restart is removed at their next sentence.
type CutRecords interface {
	// Keep notes that the opening has the stored conversation, used now.
	Keep(ctx context.Context, project, conversation, stored string) error
	// List lists the member's openings' conversations, least recently used first.
	List(ctx context.Context) ([]CutRecord, error)
	// Forget forgets the opening whose stored conversation was removed.
	Forget(ctx context.Context, stored string) error
	// Left notes that the opening whose stored conversation could not be
	// removed is to go at the member's next sentence, however recently used.
	Left(ctx context.Context, stored string) error
}

// cutConversation is one opening's conversation.
type cutConversation struct {
	account string
	// project and name are the opening's, as its records keep them.
	project, name string
	// turn is held by the sentence under way, and by whoever closes or
	// removes the conversation: one at a time.
	turn chan struct{}
	// Held by turn: the stored conversation, its runtime session while one
	// connection has it, the connection, and how many sentences it had.
	stored, session string
	gateway         *cutGateway
	turns           int
	// gone says it was removed: a sentence that waited for its turn takes
	// the opening's conversation anew (take).
	gone bool
	// looked says its records were looked at (lookUp); found, that a
	// warm-up found its own (findStored).
	looked, found bool
	// Held by CutAsker.mu: when it was last used, the context of the latest
	// sentence (the member's session, to remove it with), and which
	// sentence's lingering may close the connection.
	last       time.Time
	ctx        context.Context
	generation int
	// stop cancels the sentence under way, for the page's leaving.
	stop context.CancelFunc
	// warming says a warm-up of it is under way: another is not begun.
	warming bool
	// left is closed when the page left the opening: the sentences waiting
	// for their turn end without asking (take).
	left chan struct{}
}

// NewCutAsker returns a CutAsker that reaches planning instances with
// connector and keeps its openings' conversations in records. Run removes
// those left unused while the member's session lasts; the member's next
// sentence removes the rest.
func NewCutAsker(connector Connector, records CutRecords, logger *slog.Logger) *CutAsker {
	if logger == nil {
		logger = slog.Default()
	}
	return &CutAsker{connector: connector, records: records, most: CutMost, logger: logger, timeout: CutTimeout, grace: CutGrace,
		call: cutCallTimeout, idle: CutIdle, linger: cutLinger, settle: cutSettle, busyRetry: cutBusyRetry,
		now: time.Now, forgetBetween: cutForgetBetween, conversations: map[string]*cutConversation{}, warming: map[string]int{},
		leftAt: map[string]time.Time{}}
}

func cutKey(account, project, conversation string) string {
	return account + "\x00" + project + "\x00" + conversation
}

// Ask hands prompt to the planning instance of account, the member signed in
// on ctx's session, as a turn of the conversation of project's film page
// opening conversation, and waits for its model: until its turn ends, until
// settled, asked after each tool call, reports the round has its reply, or
// until CutTimeout. A turn whose round is settled is answered at once and
// left to end in the background (finish), so that Hermes reviews it; the
// opening's next sentence waits for it, within its own time. Whenever a turn
// is given up on still running, it is interrupted first (C1). Without a
// conversation, the sentence has one of its own, removed once the review had
// its time.
func (c *CutAsker) Ask(ctx context.Context, account, project, conversation, prompt string, settled func(context.Context) (bool, error)) CutTurn {
	// ctx is the round's time; tail is the same and CutGrace more, for what
	// must still be answered or stopped once that is over.
	limit := time.Now().Add(c.timeout)
	tail, cancelTail := context.WithDeadline(context.WithoutCancel(ctx), limit.Add(c.grace))
	defer cancelTail()
	ctx, cancel := context.WithDeadline(ctx, limit)
	defer cancel()
	if conversation == "" {
		// Kept among the openings while it lasts, so that no sweep takes it
		// for one an earlier run left.
		alone := &cutConversation{account: account, turn: make(chan struct{}, 1), ctx: context.WithoutCancel(ctx), last: c.now()}
		key := cutKey(account, project, fmt.Sprintf("alone %p", alone))
		alone.turn <- struct{}{}
		c.mu.Lock()
		c.conversations[key] = alone
		c.mu.Unlock()
		turn, running := c.askIn(ctx, tail, alone, prompt, settled)
		c.afterTurn(ctx, limit, alone, running, func() {
			<-alone.turn
			c.forgetting.Go(func() {
				time.Sleep(c.linger)
				c.mu.Lock()
				delete(c.conversations, key)
				c.mu.Unlock()
				c.remove(alone)
			})
		})
		return turn
	}
	// A sentence of the same opening waits for the one under way, within its
	// own time; the page's leaving cancels it (stop).
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	conv, ok := c.take(ctx, c.conversation(ctx, account, project, conversation), account, project, conversation)
	if !ok {
		return CutTurn{Reason: CutTimedOut}
	}
	if c.tookTurn != nil {
		c.tookTurn()
	}
	// Leave closes left and stops the sentence under CutAsker.mu: so a
	// leaving that came since take either finds stop or is seen here (#945
	// review).
	c.mu.Lock()
	conv.stop = stop
	gone := false
	select {
	case <-conv.left:
		gone = true
	default:
	}
	c.mu.Unlock()
	if gone {
		<-conv.turn
		return CutTurn{Reason: CutTimedOut}
	}
	c.lookUp(ctx, conv)
	turn, running := c.askIn(ctx, tail, conv, prompt, settled)
	c.afterTurn(ctx, limit, conv, running, func() {
		generation := c.touch(conv)
		c.mu.Lock()
		conv.stop = nil
		// An opening the page left meanwhile is not noted again.
		current := c.conversations[cutKey(account, project, conversation)] == conv
		c.mu.Unlock()
		if current && conv.stored != "" && c.records != nil {
			project, name, stored, kept := conv.project, conv.name, conv.stored, context.WithoutCancel(ctx)
			c.forgetting.Go(func() {
				if err := c.records.Keep(kept, project, name, stored); err != nil {
					c.logger.Warn("the film page's conversation could not be noted as used", "account", account, "error", err)
				}
			})
		}
		<-conv.turn
		time.AfterFunc(c.linger, func() { c.letGo(conv, generation) })
	})
	return turn
}

// CutWarmTimeout bounds connecting ahead (Warm): the member's planning
// instance is started on demand, which took 16 s on the 12-08 demo.
const CutWarmTimeout = 60 * time.Second

// CutWarmMost is how many warm-ups a member has under way at once, and
// cutWarmOpenings how many openings of theirs this run may hold for a
// warm-up to begin a new one: a page naming a new opening for every warm-up
// cannot pile goroutines, connections or conversations up (#963 security
// review). A member's own pages warm one opening each.
const (
	CutWarmMost     = 2
	cutWarmOpenings = 2 * CutMost
)

// cutLeftHold is how long an opening the page left takes no warm-up: one
// the page sent before it left may reach the server after the leaving
// (#963 review), and would begin the conversation again. Well past the time
// a request takes to arrive.
const cutLeftHold = 10 * time.Minute

// Warm connects, in the background, to the planning instance of account and
// takes up the conversation of project's film page opening conversation, as
// its first sentence would, without asking anything: so that the sentence
// does not spend its CutTimeout starting the instance (12-08 demo: 10–17 s of
// the 20 s). The connection stays as after a sentence (cutLinger); a sentence
// that comes meanwhile waits for it as for the one under way, and the page's
// leaving stops it. A warm-up of an opening already warming, past
// CutWarmMost under way, of a new opening past cutWarmOpenings, or of one
// the page left (cutLeftHold) is not begun; one that fails before a
// conversation was begun lets the opening go.
func (c *CutAsker) Warm(ctx context.Context, account, project, conversation string) {
	if conversation == "" {
		return
	}
	key := cutKey(account, project, conversation)
	conv, ok := c.beginWarm(ctx, account, project, conversation)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), CutWarmTimeout)
	// tail is the same and CutGrace more, not stopped by the page's leaving:
	// a conversation begun is answered within it, so that it is known and
	// the leaving's removal, which waits for this turn, removes it too
	// (#963 review).
	tail, cancelTail := context.WithTimeout(context.WithoutCancel(ctx), CutWarmTimeout+c.grace)
	c.forgetting.Go(func() {
		defer cancel()
		defer cancelTail()
		defer c.endWarm(account, conv)
		conv, ok := c.take(ctx, conv, account, project, conversation)
		if !ok {
			return
		}
		c.mu.Lock()
		conv.stop = cancel
		gone := false
		select {
		case <-conv.left:
			gone = true
		default:
		}
		c.mu.Unlock()
		if gone {
			<-conv.turn
			return
		}
		// The member's other conversations go only when a sentence is asked
		// (#963 review): a warm-up only finds the opening's own.
		c.findStored(ctx, conv)
		err := c.warmIn(ctx, tail, conv)
		if err != nil {
			c.logger.Warn("the film page's assistant could not connect ahead", "account", account, "error", err)
		}
		generation := c.touch(conv)
		c.mu.Lock()
		conv.stop = nil
		if err != nil && conv.stored == "" && conv.gateway == nil {
			// Nothing begun: the opening goes, and a sentence waiting for it
			// takes the opening anew (take).
			if c.conversations[key] == conv {
				delete(c.conversations, key)
			}
			conv.gone = true
		}
		c.mu.Unlock()
		<-conv.turn
		if err == nil {
			time.AfterFunc(c.linger, func() { c.letGo(conv, generation) })
		}
	})
}

// beginWarm is the opening's conversation, noted as warming, unless a
// warm-up is not to begin (Warm). It looks and notes under one hold of
// CutAsker.mu, so that warm-ups at once cannot all pass the bounds, and no
// opening is held for one that is not begun (#963 review).
func (c *CutAsker) beginWarm(ctx context.Context, account, project, conversation string) (*cutConversation, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := cutKey(account, project, conversation)
	if at, left := c.leftAt[key]; left && c.now().Sub(at) < cutLeftHold {
		return nil, false
	}
	if c.warming[account] >= CutWarmMost {
		return nil, false
	}
	conv := c.conversations[key]
	if conv == nil {
		openings := 0
		for _, held := range c.conversations {
			if held.account == account {
				openings++
			}
		}
		if openings >= cutWarmOpenings {
			return nil, false
		}
		conv = newCutConversation(account, project, conversation)
		c.conversations[key] = conv
	}
	if conv.warming {
		return nil, false
	}
	conv.last, conv.ctx = c.now(), context.WithoutCancel(ctx)
	conv.warming = true
	c.warming[account]++
	return conv, true
}

// endWarm notes conv's warm-up over.
func (c *CutAsker) endWarm(account string, conv *cutConversation) {
	c.mu.Lock()
	defer c.mu.Unlock()
	conv.warming = false
	if c.warming[account]--; c.warming[account] <= 0 {
		delete(c.warming, account)
	}
}

// warmIn opens conv's connection and takes up its conversation, holding its
// turn; a conversation begun is answered within tail.
func (c *CutAsker) warmIn(ctx, tail context.Context, conv *cutConversation) error {
	if conv.gateway == nil || conv.gateway.isClosed() {
		gateway, err := c.open(ctx, conv.account)
		if err != nil {
			return err
		}
		conv.gateway, conv.session = gateway, ""
	}
	if conv.session == "" {
		if err := c.attach(ctx, tail, conv); err != nil {
			c.drop(conv)
			return err
		}
	}
	return nil
}

// afterTurn runs done, which lets go of conv's turn, once the turn is over:
// now, or for a turn still running, in the background once it ends or is
// interrupted at the round's limit or the page's leaving (finish).
func (c *CutAsker) afterTurn(ctx context.Context, limit time.Time, conv *cutConversation, running bool, done func()) {
	if !running {
		done()
		return
	}
	// The request's own context ends with Ask: the rest of the turn has the
	// round's time, and the grace after it, of its own.
	rest, cancelRest := context.WithDeadline(context.WithoutCancel(ctx), limit)
	tail, cancelTail := context.WithDeadline(context.WithoutCancel(ctx), limit.Add(c.grace))
	c.mu.Lock()
	conv.stop = cancelRest
	c.mu.Unlock()
	gateway, session := conv.gateway, conv.session
	c.forgetting.Go(func() {
		defer cancelTail()
		defer cancelRest()
		c.finish(rest, tail, conv, gateway, session)
		done()
	})
}

// lookUp, at an opening's first sentence of this run, holding its turn,
// takes its stored conversation from the records, should an earlier run have
// begun one, and removes the member's conversations left unused for CutIdle,
// and the least recently used past CutMost: the member's session is here now
// (ADR 0024 decision 10).
func (c *CutAsker) lookUp(ctx context.Context, conv *cutConversation) {
	if conv.looked || c.records == nil {
		return
	}
	conv.looked = true
	records, err := c.records.List(ctx)
	if err != nil {
		c.logger.Warn("the film page's conversations could not be read", "account", conv.account, "error", err)
		return
	}
	// Removed with this sentence's session, past the sentence: conv.ctx is
	// CutAsker.mu's, which a later sentence of the opening notes meanwhile.
	session := context.WithoutCancel(ctx)
	var others []CutRecord
	for _, record := range records {
		switch {
		case record.Left:
			// The page left it and it could not be removed then: it goes now,
			// however recently it was used; an opening named again so begins
			// anew.
			c.forgetting.Go(func() { c.forget(session, conv.account, record.Stored) })
		case record.Project == conv.project && record.Conversation == conv.name:
			if conv.stored == "" {
				conv.stored = record.Stored
			}
		default:
			others = append(others, record)
		}
	}
	over := len(others) + 1 - c.most
	for i, record := range others {
		if i < over || c.now().Sub(record.Used) >= c.idle {
			c.discard(conv.account, record, session)
		}
	}
}

// findStored, at a warm-up, holding the opening's turn, takes its stored
// conversation from the records as lookUp does, once, and removes nothing:
// that waits for a sentence (#963 review).
func (c *CutAsker) findStored(ctx context.Context, conv *cutConversation) {
	if conv.found || conv.looked || c.records == nil {
		return
	}
	records, err := c.records.List(ctx)
	if err != nil {
		c.logger.Warn("the film page's conversations could not be read", "account", conv.account, "error", err)
		return
	}
	conv.found = true
	for _, record := range records {
		if !record.Left && record.Project == conv.project && record.Conversation == conv.name && conv.stored == "" {
			conv.stored = record.Stored
		}
	}
}

// discard removes the opening of record: the one this run holds, as when the
// page leaves, or only its stored conversation and its record.
func (c *CutAsker) discard(account string, record CutRecord, ctx context.Context) {
	c.mu.Lock()
	key := cutKey(account, record.Project, record.Conversation)
	conv := c.conversations[key]
	if conv != nil {
		delete(c.conversations, key)
	}
	c.mu.Unlock()
	if conv != nil {
		c.remove(conv)
		return
	}
	c.forgetting.Go(func() { c.forget(ctx, account, record.Stored) })
}

// take takes conv's turn. It answers false when ctx is done first, or when
// the page left the opening meanwhile: a sentence still waiting is stopped as
// the one under way is, no conversation begun for an opening that is gone
// (#887 contract, deleteVideoCutAssistantConversation). A conversation
// removed another way while the sentence waited (unused, or past CutMost) is
// no longer the opening's, so the opening's conversation now is taken
// instead: a new one, which the records know.
func (c *CutAsker) take(ctx context.Context, conv *cutConversation, account, project, conversation string) (*cutConversation, bool) {
	for {
		select {
		case conv.turn <- struct{}{}:
		case <-ctx.Done():
			return nil, false
		case <-conv.left:
			return nil, false
		}
		select {
		case <-conv.left:
			<-conv.turn
			return nil, false
		default:
		}
		if !conv.gone {
			return conv, true
		}
		<-conv.turn
		conv = c.conversation(ctx, account, project, conversation)
	}
}

// Leave removes the conversation of project's film page opening
// conversation: a sentence under way is stopped, its turn interrupted, and
// then the conversation goes. An opening this run does not hold is looked
// for in the records; one that never had a sentence has no conversation,
// and the instance is not asked.
func (c *CutAsker) Leave(ctx context.Context, account, project, conversation string) {
	c.mu.Lock()
	key := cutKey(account, project, conversation)
	conv := c.conversations[key]
	delete(c.conversations, key)
	c.noteLeft(key)
	if conv != nil {
		conv.ctx = context.WithoutCancel(ctx)
		if conv.stop != nil {
			conv.stop()
		}
		close(conv.left)
	}
	c.mu.Unlock()
	if conv != nil {
		c.remove(conv)
		return
	}
	if c.records == nil {
		return
	}
	records, err := c.records.List(ctx)
	if err != nil {
		c.logger.Warn("the film page's conversations could not be read", "account", account, "error", err)
		return
	}
	for _, record := range records {
		if record.Project == project && record.Conversation == conversation {
			c.discard(account, record, context.WithoutCancel(ctx))
		}
	}
}

// noteLeft notes the opening of key left now, forgetting those left past
// cutLeftHold. CutAsker.mu is held.
func (c *CutAsker) noteLeft(key string) {
	now := c.now()
	for other, at := range c.leftAt {
		if now.Sub(at) >= cutLeftHold {
			delete(c.leftAt, other)
		}
	}
	c.leftAt[key] = now
}

// Run removes the conversations left unused for CutIdle until ctx ends.
func (c *CutAsker) Run(ctx context.Context) {
	ticker := time.NewTicker(cutSweepEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.sweep()
		}
	}
}

// sweep removes the conversations unused for CutIdle.
func (c *CutAsker) sweep() {
	c.mu.Lock()
	var idle []*cutConversation
	for key, conv := range c.conversations {
		if c.now().Sub(conv.last) >= c.idle {
			idle = append(idle, conv)
			delete(c.conversations, key)
		}
	}
	c.mu.Unlock()
	for _, conv := range idle {
		c.remove(conv)
	}
}

// Wait waits for the removals under way.
func (c *CutAsker) Wait() { c.forgetting.Wait() }

// conversation is the conversation of the opening, a new one the first time.
func (c *CutAsker) conversation(ctx context.Context, account, project, conversation string) *cutConversation {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := cutKey(account, project, conversation)
	conv := c.conversations[key]
	if conv == nil {
		conv = newCutConversation(account, project, conversation)
		c.conversations[key] = conv
	}
	conv.last, conv.ctx = c.now(), context.WithoutCancel(ctx)
	return conv
}

// newCutConversation is the opening's conversation before its first sentence.
func newCutConversation(account, project, conversation string) *cutConversation {
	return &cutConversation{account: account, project: project, name: conversation, turn: make(chan struct{}, 1), left: make(chan struct{})}
}

// touch notes a sentence of conv done, and returns which lingering may let
// go of its connection.
func (c *CutAsker) touch(conv *cutConversation) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	conv.last = c.now()
	conv.generation++
	return conv.generation
}

// letGo closes conv's connection once the background review has had its
// time, unless a later sentence has come since: one under way bumps the
// generation before it lets go of the turn.
func (c *CutAsker) letGo(conv *cutConversation, generation int) {
	conv.turn <- struct{}{}
	defer func() { <-conv.turn }()
	c.mu.Lock()
	current := conv.generation == generation
	c.mu.Unlock()
	if current && conv.gateway != nil {
		conv.gateway.close()
		conv.gateway, conv.session = nil, ""
	}
}

// askIn hands prompt to conv's conversation, holding its turn, and says too
// whether the turn still runs, its round settled (finish).
func (c *CutAsker) askIn(ctx, tail context.Context, conv *cutConversation, prompt string, settled func(context.Context) (bool, error)) (CutTurn, bool) {
	var turn CutTurn
	if conv.gateway == nil || conv.gateway.isClosed() {
		gateway, err := c.open(ctx, conv.account)
		if err != nil {
			turn.Reason = c.unreachable(ctx, conv.account, err)
			return turn, false
		}
		conv.gateway, conv.session = gateway, ""
	}
	gateway := conv.gateway
	connected := c.now()
	turn.Connected = &connected
	if conv.session == "" {
		if err := c.attach(ctx, tail, conv); err != nil {
			c.drop(conv)
			turn.Reason = c.unreachable(ctx, conv.account, err)
			return turn, false
		}
	}
	params := map[string]any{"session_id": conv.session, "text": prompt}
	// cutBack is what params asks of truncation, while it does.
	var cutBack map[string]any
	if conv.turns > 0 {
		// The model is given this sentence alone (决策 9).
		row, err := firstUserRow(ctx, gateway, conv.session)
		if err != nil {
			c.logger.Warn("the film page's conversation could not be cut back; the sentence is asked after the earlier ones",
				"account", conv.account, "error", err)
		} else if row != nil {
			cutBack = map[string]any{"truncate_before_row_id": *row, "confirm_truncate": true, "confirm_empty_truncate": true,
				"confirm_deep_truncate": true}
			maps.Copy(params, cutBack)
		}
	}
	// A call is sent whatever ctx says, its answer awaited until ctx is done:
	// so past the time limit nothing is handed in, and what was handed in is
	// answered within the grace after it (tail) and interrupted if the limit
	// passed meanwhile (C1: a turn given up on is interrupted, never left).
	if ctx.Err() != nil {
		turn.Reason = CutTimedOut
		return turn, false
	}
	var err error
	for {
		gateway.drain()
		_, err = gateway.call(tail, "prompt.submit", params)
		if isCutBackRefused(err) && cutBack != nil {
			// The running conversation holds no sentence to cut back to,
			// though its stored history does: as after a first turn
			// interrupted at the limit before Hermes took it (12-08 demo).
			// Every later sentence of the opening would fail the same, so
			// this one is asked as it is.
			c.logger.Warn("the film page's conversation had nothing to cut back; the sentence is asked as it is",
				"account", conv.account, "error", err)
			for key := range cutBack {
				delete(params, key)
			}
			cutBack = nil
			// Not asked again once the round is over or the page left: the
			// refusal may come past the time (#963 review).
			if ctx.Err() != nil {
				turn.Reason = CutTimedOut
				return turn, false
			}
			continue
		}
		if err == nil || !isSessionBusy(err) {
			break
		}
		// Refused, not taken: the last turn's background review still holds
		// the conversation. The sentence waits for it, within its own time,
		// and nothing is interrupted, so that the review goes on (正常复盘).
		select {
		case <-ctx.Done():
		case <-time.After(c.busyRetry):
		}
		if ctx.Err() != nil {
			turn.Reason = CutTimedOut
			return turn, false
		}
	}
	if err != nil {
		// It may have reached Hermes and gone unanswered.
		gateway.interrupt(tail, conv.session, c.settle)
		c.drop(conv)
		turn.Reason = c.unreachable(ctx, conv.account, err)
		return turn, false
	}
	conv.turns++
	submitted := c.now()
	turn.Submitted = &submitted
	if ctx.Err() != nil {
		gateway.interrupt(tail, conv.session, c.settle)
		turn.Reason = CutTimedOut
		return turn, false
	}
	turn.Finished, turn.Reason = c.wait(ctx, tail, gateway, conv.session, settled)
	switch turn.Reason {
	case CutInstanceFail:
		c.drop(conv)
	case cutRunning:
		turn.Reason = ""
		return turn, true
	}
	return turn, false
}

// open connects to the instance and waits until it is ready.
func (c *CutAsker) open(ctx context.Context, account string) (*cutGateway, error) {
	gateway, err := c.dial(ctx, account)
	if err != nil {
		return nil, err
	}
	if err := gateway.ready(ctx); err != nil {
		gateway.close()
		return nil, err
	}
	if _, err := gateway.call(ctx, "client.capabilities", map[string]any{"server_requests": true}); err != nil {
		gateway.close()
		return nil, err
	}
	return gateway, nil
}

// attach takes conv's conversation up on its connection: its stored
// conversation resumed, or a new one. One Hermes refuses to resume may still
// be there: it is removed in the background, and kept meanwhile in a record
// of its own, which a failed removal notes as left, so that the member's next
// sentence removes it (#945 review); the opening's record then names the new.
func (c *CutAsker) attach(ctx, tail context.Context, conv *cutConversation) error {
	gateway := conv.gateway
	if conv.stored != "" {
		var resumed struct {
			SessionID string `json:"session_id"`
		}
		result, err := gateway.call(ctx, "session.resume", map[string]any{"session_id": conv.stored, "cols": 100, "omit_messages": true})
		if err == nil && json.Unmarshal(result, &resumed) == nil && runtimeIDPattern.MatchString(resumed.SessionID) {
			conv.session = resumed.SessionID
			return nil
		}
		if ctx.Err() != nil || gateway.isClosed() {
			return fmt.Errorf("session.resume: %w", errors.Join(err, ctx.Err()))
		}
		c.logger.Warn("the film page's conversation could not be resumed; a new one is begun", "account", conv.account, "error", err)
		c.abandon(tail, conv)
		conv.stored, conv.turns = "", 0
	}
	var created struct {
		SessionID string `json:"session_id"`
		StoredID  string `json:"stored_session_id"`
	}
	// Nothing is begun past the time limit; what is begun is answered within
	// the grace after it (tail), so that its stored conversation is known and
	// can be removed (askIn's prompt.submit says why).
	if err := ctx.Err(); err != nil {
		return err
	}
	result, err := gateway.call(tail, "session.create", map[string]any{"cols": 100})
	if err == nil {
		err = json.Unmarshal(result, &created)
	}
	if err == nil && (!runtimeIDPattern.MatchString(created.SessionID) || !storedIDPattern.MatchString(created.StoredID)) {
		err = fmt.Errorf("session.create answered %.200s", result)
	}
	if err != nil {
		return err
	}
	conv.session, conv.stored, conv.turns = created.SessionID, created.StoredID, 0
	// Noted at once: should this run end now, the member's next sentence
	// still finds it to remove. One that cannot be noted would be left among
	// the member's conversations by a restart, nothing knowing it: it goes at
	// once, and the sentence is not asked (503).
	if c.records != nil && conv.name != "" {
		if err := c.records.Keep(tail, conv.project, conv.name, conv.stored); err != nil {
			closing, cancel := context.WithTimeout(tail, c.call)
			_, _ = gateway.call(closing, "session.close", map[string]any{"session_id": conv.session})
			cancel()
			account, stored, removing := conv.account, conv.stored, context.WithoutCancel(tail)
			c.forgetting.Go(func() { c.forget(removing, account, stored) })
			conv.session, conv.stored = "", ""
			return fmt.Errorf("the film page's conversation could not be noted: %w", err)
		}
	}
	// Titled past the limit too, so that the member can tell it apart.
	if _, err := gateway.call(tail, "session.title", map[string]any{"session_id": conv.session, "title": cutTitleOf(conv.stored)}); err != nil {
		c.logger.Warn("the film page's conversation could not be titled", "account", conv.account, "error", err)
	}
	return nil
}

// abandon removes conv's stored conversation, which could not be resumed, in
// the background. Its own record keeps it meanwhile, named by itself (a
// stored id of the film page's is a name an opening could have), so that
// the opening's record may name a new one: a removal that fails notes it as
// left (forget), and the member's next sentence removes it (lookUp).
func (c *CutAsker) abandon(ctx context.Context, conv *cutConversation) {
	account, stored := conv.account, conv.stored
	if c.records != nil && conv.name != "" && cutOpeningName.MatchString(stored) {
		if err := c.records.Keep(ctx, conv.project, stored, stored); err != nil {
			c.logger.Warn("the film page's conversation that could not be resumed could not be noted", "account", account, "error", err)
		}
	}
	removing := context.WithoutCancel(ctx)
	c.forgetting.Go(func() { c.forget(removing, account, stored) })
}

// cutOpeningName is what the page's name for an opening looks like (the
// contract's VideoCutAssistantConversationId).
var cutOpeningName = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// drop closes conv's connection after a failure; the next sentence connects
// anew and resumes the conversation.
func (c *CutAsker) drop(conv *cutConversation) {
	if conv.gateway != nil {
		conv.gateway.close()
	}
	conv.gateway, conv.session = nil, ""
}

// firstUserRow is the stored row of the first sentence the conversation of
// session holds, nil when it holds none.
func firstUserRow(ctx context.Context, gateway *cutGateway, session string) (*int64, error) {
	result, err := gateway.call(ctx, "session.history", map[string]any{"session_id": session})
	if err != nil {
		return nil, err
	}
	var history struct {
		Messages []map[string]json.RawMessage `json:"messages"`
		History  []map[string]json.RawMessage `json:"history"`
	}
	if err := json.Unmarshal(result, &history); err != nil {
		return nil, err
	}
	for _, message := range append(history.Messages, history.History...) {
		var role string
		if json.Unmarshal(message["role"], &role) != nil || role != "user" {
			continue
		}
		for _, field := range []string{"_row_id", "row_id"} {
			var row int64
			if raw, ok := message[field]; ok && json.Unmarshal(raw, &row) == nil {
				return &row, nil
			}
		}
		return nil, errors.New("the conversation's first sentence has no stored row")
	}
	return nil, nil
}

// wait follows the turn of session until it ends, the round is settled or
// ctx is done, and says whether the model finished, or why not.
func (c *CutAsker) wait(ctx, tail context.Context, gateway *cutGateway, session string, settled func(context.Context) (bool, error)) (bool, string) {
	for {
		var ev event
		select {
		case <-ctx.Done():
			gateway.interrupt(tail, session, c.settle)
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
				// The tool's result is the reply; what the model writes after
				// it is not the page's (决策 2, 只用工具的结果). The turn is
				// left to end as any turn, so that Hermes reviews it (the
				// user's choice of 2026-12-07, 正常复盘): finish follows it.
				return true, cutRunning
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

// cutRunning is wait's word for a round settled while its turn still runs:
// no reason of the record's, never returned by Ask.
const cutRunning = "running"

// finish follows the turn of session left running once its round had its
// reply, until it ends (the model's [SILENT]), so that Hermes reviews it as
// any turn; past the round's time, or once the page left (ctx), it is
// interrupted, never just left (C1). A connection that closes is dropped.
func (c *CutAsker) finish(ctx, tail context.Context, conv *cutConversation, gateway *cutGateway, session string) {
	for {
		select {
		case <-ctx.Done():
			gateway.interrupt(tail, session, c.settle)
			return
		case <-gateway.closed:
			c.drop(conv)
			return
		case ev := <-gateway.events:
			if ev.Type == "message.complete" && (ev.SessionID == "" || ev.SessionID == session) {
				return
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

// remove closes conv and removes its conversation, in the background, once
// its sentence under way, if any, is over: so that it is not left among the
// member's VNAS conversations. A removal Hermes refuses while it holds the
// conversation is tried again.
func (c *CutAsker) remove(conv *cutConversation) {
	c.forgetting.Go(func() {
		conv.turn <- struct{}{}
		defer func() { <-conv.turn }()
		c.mu.Lock()
		ctx := conv.ctx
		c.mu.Unlock()
		if conv.gateway != nil {
			if conv.session != "" {
				closing, cancel := context.WithTimeout(ctx, c.call)
				_, _ = conv.gateway.call(closing, "session.close", map[string]any{"session_id": conv.session})
				cancel()
			}
			conv.gateway.close()
			conv.gateway, conv.session = nil, ""
		}
		conv.gone = true
		if conv.stored != "" {
			c.forget(ctx, conv.account, conv.stored)
			conv.stored = ""
		}
	})
}

// forget removes the stored conversation of account, trying again while
// Hermes holds it.
func (c *CutAsker) forget(ctx context.Context, account, stored string) {
	rest := &Handler{options: Options{Connector: c.connector}}
	for try := range cutForgetTries {
		removing, cancel := context.WithTimeout(ctx, requestTimeout)
		status, _, err := rest.writeSession(removing, account, http.MethodDelete, stored, nil)
		cancel()
		if err == nil && (status < 300 || status == http.StatusNotFound) {
			if c.records != nil {
				if err := c.records.Forget(ctx, stored); err != nil {
					c.logger.Warn("the film page's removed conversation could not be forgotten", "account", account, "error", err)
				}
			}
			return
		}
		if errors.Is(err, ErrSessionRejected) || try == cutForgetTries-1 {
			// Signed out, or held throughout: its record stays, noted as
			// left, so that the member's next sentence removes it however
			// recently it was used (lookUp; #945 review).
			c.logger.Warn("the film page's conversation could not be removed", "account", account, "session", stored, "status", status, "error", err)
			if c.records != nil {
				if err := c.records.Left(ctx, stored); err != nil {
					c.logger.Warn("the film page's conversation could not be noted as left", "account", account, "error", err)
				}
			}
			return
		}
		time.Sleep(c.forgetBetween)
	}
}

// cutGateway is one JSON-RPC connection to an instance's /api/ws: its events,
// the answers to its calls, and the server's requests, every approval
// refused (nobody approves anything here) and anything else not handled.
type cutGateway struct {
	conn *websocket.Conn
	// callTimeout bounds the wait for each call's answer (CutAsker.call).
	callTimeout time.Duration
	events      chan event
	closed      chan struct{}
	mu          sync.Mutex
	next        int
	pending     map[string]chan frame
}

func (c *CutAsker) dial(ctx context.Context, account string) (*cutGateway, error) {
	upstream, refused, err := c.dialOnce(ctx, account, false)
	if refused {
		upstream, _, err = c.dialOnce(ctx, account, true)
	}
	if err != nil {
		return nil, err
	}
	gateway := &cutGateway{conn: upstream, callTimeout: c.call, events: make(chan event, 256), closed: make(chan struct{}), pending: map[string]chan frame{}}
	// The reading outlives ctx: the connection stays for the next sentence.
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
	ctx, cancel := context.WithTimeout(context.Background(), cutWriteTimeout)
	defer cancel()
	return g.conn.Write(ctx, websocket.MessageText, data)
}

func (g *cutGateway) isClosed() bool {
	select {
	case <-g.closed:
		return true
	default:
		return false
	}
}

// drain drops the events of earlier turns and of the background review.
func (g *cutGateway) drain() {
	for {
		select {
		case <-g.events:
		default:
			return
		}
	}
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
	calling, cancel := context.WithTimeout(ctx, g.callTimeout)
	defer cancel()
	select {
	case <-calling.Done():
		return nil, fmt.Errorf("%s was not answered: %w", method, calling.Err())
	case <-g.closed:
		return nil, fmt.Errorf("%s: the instance closed the connection", method)
	case reply := <-waiter:
		if len(reply.Error) > 0 {
			failure := &cutRPCError{method: method, raw: reply.Error}
			var coded struct {
				Code int `json:"code"`
			}
			if json.Unmarshal(reply.Error, &coded) == nil {
				failure.code = coded.Code
			}
			return nil, failure
		}
		return reply.Result, nil
	}
}

// interrupt stops the turn of session: a VideoCut call it waits for is let
// go of without counting towards Hermes's circuit breaker (C1). The interrupt
// is written whatever ctx says; its answer, and the turn's report of its end
// (up to settle, so that the next sentence's turn does not take that end for
// its own), are waited for only while ctx lasts.
func (g *cutGateway) interrupt(ctx context.Context, session string, settle time.Duration) {
	if ctx.Err() != nil {
		last, cancel := context.WithTimeout(context.WithoutCancel(ctx), cutLastWord)
		defer cancel()
		ctx = last
	}
	if _, err := g.call(ctx, "session.interrupt", map[string]any{"session_id": session}); err != nil {
		return
	}
	timer := time.NewTimer(settle)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			return
		case <-ctx.Done():
			return
		case <-g.closed:
			return
		case ev := <-g.events:
			if ev.Type == "message.complete" && (ev.SessionID == "" || ev.SessionID == session) {
				return
			}
		}
	}
}

// cutRPCError is the instance's error answer to a call, with its code.
type cutRPCError struct {
	method string
	code   int
	raw    json.RawMessage
}

func (e *cutRPCError) Error() string { return fmt.Sprintf("%s: %.300s", e.method, e.raw) }

// cutSessionBusy is Hermes's code for a prompt refused while the conversation
// is held: after its turn ended, by the background review.
const cutSessionBusy = 4009

func isSessionBusy(err error) bool {
	failure, ok := errors.AsType[*cutRPCError](err)
	return ok && failure.code == cutSessionBusy
}

// cutBackRefused is Hermes's code for a prompt whose truncation names a
// sentence the running conversation does not hold ("target user message is
// no longer in session history"): refused before the turn begins.
const cutBackRefused = 4018

func isCutBackRefused(err error) bool {
	failure, ok := errors.AsType[*cutRPCError](err)
	return ok && failure.code == cutBackRefused
}

// close drops the connection at once: a closing handshake could keep a
// sentence's reply waiting, and Hermes takes a dropped connection the same.
func (g *cutGateway) close() { _ = g.conn.CloseNow() }
