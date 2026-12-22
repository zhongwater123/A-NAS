package cloak

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// The case states and their transitions are unbroker's (Hermes Agent's
// optional skill optional-skills/security/unbroker, scripts/ledger.py and
// references/state-machine.md, at 0e427d78), MIT License, Copyright (c) 2025
// Nous Research. A case is one person × one broker.
const (
	StateNew                 = "new"
	StateSearching           = "searching"
	StateNotFound            = "not_found"
	StateFound               = "found"
	StateIndirectExposure    = "indirect_exposure"
	StateActionSelected      = "action_selected"
	StateSubmitted           = "submitted"
	StateVerificationPending = "verification_pending"
	StateAwaitingProcessing  = "awaiting_processing"
	StateConfirmedRemoved    = "confirmed_removed"
	StateReappeared          = "reappeared"
	StateHumanTask           = "human_task_queued"
	StateBlocked             = "blocked"
)

// States lists the 13 states in unbroker's order.
var States = []string{StateNew, StateSearching, StateNotFound, StateFound, StateIndirectExposure, StateActionSelected,
	StateSubmitted, StateVerificationPending, StateAwaitingProcessing, StateConfirmedRemoved, StateReappeared,
	StateHumanTask, StateBlocked}

// unbrokerTransitions is unbroker's TRANSITIONS, as in its scripts/ledger.py.
var unbrokerTransitions = map[string][]string{
	StateNew:                 {StateSearching, StateFound, StateNotFound, StateIndirectExposure, StateBlocked},
	StateSearching:           {StateNotFound, StateFound, StateIndirectExposure, StateBlocked},
	StateNotFound:            {StateSearching, StateFound, StateIndirectExposure, StateBlocked},
	StateFound:               {StateActionSelected, StateSubmitted, StateHumanTask, StateIndirectExposure, StateBlocked, StateNotFound},
	StateIndirectExposure:    {StateSubmitted, StateHumanTask, StateNotFound, StateFound, StateBlocked},
	StateActionSelected:      {StateSubmitted, StateHumanTask, StateBlocked},
	StateSubmitted:           {StateVerificationPending, StateAwaitingProcessing, StateHumanTask, StateBlocked},
	StateVerificationPending: {StateAwaitingProcessing, StateConfirmedRemoved, StateHumanTask, StateBlocked},
	StateAwaitingProcessing:  {StateConfirmedRemoved, StateHumanTask, StateBlocked},
	StateConfirmedRemoved:    {StateReappeared, StateConfirmedRemoved},
	StateReappeared:          {StateFound, StateIndirectExposure},
	StateHumanTask: {StateFound, StateIndirectExposure, StateActionSelected, StateSubmitted, StateVerificationPending,
		StateAwaitingProcessing, StateConfirmedRemoved, StateBlocked},
	StateBlocked: {StateSearching, StateFound, StateNotFound, StateIndirectExposure, StateActionSelected, StateHumanTask},
}

// aNASTransitions are the edges A-NAS adds (docs/architecture/cloak.md): the
// first phase has no scan, so a letter to a registered broker and a DROP
// filing leave new directly, and a DROP started waits for the person.
var aNASTransitions = map[string][]string{
	StateNew: {StateSubmitted, StateHumanTask},
}

// CanTransition reports whether a case may move from one state to another;
// staying is always allowed (unbroker's can_transition).
func CanTransition(from, to string) bool {
	return from == to || slices.Contains(unbrokerTransitions[from], to) || slices.Contains(aNASTransitions[from], to)
}

// dropCase is the broker key of a person's California DROP filing: one case
// for the whole registry.
const dropCase = "ca-drop"

// Event kinds of the ledger.
const (
	EventProfileSaved     = "profile_saved"
	EventConsent          = "consent"
	EventConsentWithdrawn = "consent_withdrawn"
	EventLetterSent       = "letter_sent"
	// A letter is recorded as sending before it goes to the mail server, and
	// then as accepted, or as refused, which undoes it. A letter left sending
	// may have gone out (docs/architecture/cloak.md#发信与收信).
	EventLetterSending  = "letter_sending"
	EventLetterAccepted = "letter_accepted"
	EventLetterRefused  = "letter_refused"
	EventReply          = "reply"
	EventReview         = "review"
	EventDrop           = "drop"
)

// Event is one line of a person's ledger. It is never changed once written.
type Event struct {
	Seq     int       `json:"seq"`
	At      time.Time `json:"at"`
	Kind    string    `json:"kind"`
	By      string    `json:"by"`
	Broker  string    `json:"broker,omitempty"`
	From    string    `json:"from,omitempty"`
	To      string    `json:"to,omitempty"`
	Outcome string    `json:"outcome,omitempty"`
	Note    string    `json:"note,omitempty"`
	// Card is the confirmation card the member approved, when there was one.
	Card     string    `json:"card,omitempty"`
	Evidence *Evidence `json:"evidence,omitempty"`
	Letter   *Letter   `json:"letter,omitempty"`
	Reply    *Reply    `json:"reply,omitempty"`
	Due      time.Time `json:"due,omitzero"`
	// Undoes is the sending a letter_refused takes back.
	Undoes int `json:"undoes,omitempty"`
}

// Evidence is a file kept with the ledger: a letter or a reply as sent or
// received, or a screenshot.
type Evidence struct {
	SHA256 string `json:"sha256"`
	Path   string `json:"path"`
	Type   string `json:"type"`
	Size   int64  `json:"size"`
}

// Case is one person × one broker as it stands now, folded from the events.
type Case struct {
	Broker    string    `json:"broker"`
	State     string    `json:"state"`
	Outcome   string    `json:"outcome,omitempty"`
	Updated   time.Time `json:"updated"`
	SentAt    time.Time `json:"sent_at,omitzero"`
	MessageID string    `json:"message_id,omitempty"`
	From      string    `json:"from,omitempty"`
	Pack      string    `json:"pack,omitempty"`
	Due       time.Time `json:"due,omitzero"`
	// Review are the replies not shown to be real that wait for the person.
	Review []string `json:"review,omitempty"`
	// DropStage is the last stage recorded for the DROP case.
	DropStage string `json:"drop_stage,omitempty"`
	// Appealed is set once an appeal of the broker's refusal was sent.
	Appealed bool `json:"appealed,omitempty"`
	// Unconfirmed is a letter recorded as sending whose acceptance by the
	// mail server was never recorded: it may have gone out.
	Unconfirmed bool `json:"unconfirmed,omitempty"`
	Events      int  `json:"events"`
}

type snapshot struct {
	Seq   int              `json:"seq"`
	Cases map[string]*Case `json:"cases"`
}

func (c *Case) apply(e Event) {
	c.Events++
	c.Updated = e.At
	if e.To != "" {
		c.State = e.To
	}
	if e.Outcome != "" {
		c.Outcome = e.Outcome
	}
	if !e.Due.IsZero() {
		c.Due = e.Due
	}
	switch e.Kind {
	case EventLetterSent, EventLetterSending:
		// A letter opens a new round: the request, or the appeal of its refusal.
		c.SentAt, c.MessageID, c.From, c.Pack = e.At, e.Letter.MessageID, e.Letter.From, e.Letter.Pack
		c.Outcome, c.Review = "", nil
		c.Unconfirmed = e.Kind == EventLetterSending
		if e.Letter.Kind == LetterAppeal {
			c.Appealed = true
		}
	case EventLetterAccepted:
		c.Unconfirmed = false
	case EventReply:
		if e.Reply != nil && e.Reply.NeedsReview {
			c.Review = append(c.Review, e.Reply.ID)
		}
	case EventReview:
		if e.Reply != nil {
			c.Review = slices.DeleteFunc(c.Review, func(id string) bool { return id == e.Reply.ID })
			if len(c.Review) == 0 {
				c.Review = nil
			}
		}
	case EventDrop:
		c.DropStage = e.Note
	}
}

// ledgerFiles are a person's events and the snapshot of their cases.
type ledgerFiles struct{ dir string }

func (l ledgerFiles) events() string   { return filepath.Join(l.dir, "events.jsonl") }
func (l ledgerFiles) snapshot() string { return filepath.Join(l.dir, "cases.json") }

// read returns the events in order.
func (l ledgerFiles) read() ([]Event, error) {
	f, err := os.Open(l.events())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var events []Event
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var e Event
		if err := json.Unmarshal(line, &e); err != nil {
			return nil, fmt.Errorf("ledger %s line %d: %w", l.events(), len(events)+1, err)
		}
		events = append(events, e)
	}
	return events, scanner.Err()
}

// cases returns the snapshot, rebuilt from the events when it is missing or
// behind them.
func (l ledgerFiles) cases() (snapshot, error) {
	events, err := l.read()
	if err != nil {
		return snapshot{}, err
	}
	last := 0
	if len(events) > 0 {
		last = events[len(events)-1].Seq
	}
	var snap snapshot
	if data, err := os.ReadFile(l.snapshot()); err == nil && json.Unmarshal(data, &snap) == nil && snap.Seq == last && snap.Cases != nil {
		return snap, nil
	}
	snap = fold(events)
	return snap, l.writeSnapshot(snap)
}

func fold(events []Event) snapshot {
	snap := snapshot{Cases: map[string]*Case{}}
	// A letter the mail server refused never went out: its round is folded
	// as if it had not been opened.
	undone := map[int]bool{}
	for _, e := range events {
		if e.Kind == EventLetterRefused {
			undone[e.Undoes] = true
		}
	}
	for _, e := range events {
		snap.Seq = e.Seq
		if e.Broker == "" || undone[e.Seq] || e.Kind == EventLetterRefused {
			continue
		}
		c := snap.Cases[e.Broker]
		if c == nil {
			c = &Case{Broker: e.Broker, State: StateNew}
			snap.Cases[e.Broker] = c
		}
		c.apply(e)
	}
	return snap
}

func (l ledgerFiles) writeSnapshot(snap snapshot) error {
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(l.dir, 0o700); err != nil {
		return err
	}
	return atomicfile.Write(l.snapshot(), data, 0o600)
}

// ErrTransition reports a state change the state machine does not allow.
var ErrTransition = errors.New("illegal transition")

// append checks e against its case, writes it as the next line and updates
// the snapshot. The caller holds the service's lock.
func (l ledgerFiles) append(e Event) (Event, *Case, error) {
	snap, err := l.cases()
	if err != nil {
		return Event{}, nil, err
	}
	if e.Kind == EventLetterRefused {
		return l.appendRefused(e, snap)
	}
	var c *Case
	if e.Broker != "" {
		c = snap.Cases[e.Broker]
		if c == nil {
			c = &Case{Broker: e.Broker, State: StateNew}
		}
		if e.To != "" {
			if !CanTransition(c.State, e.To) {
				return Event{}, nil, fmt.Errorf("%w %s → %s for %s", ErrTransition, c.State, e.To, e.Broker)
			}
			e.From = c.State
		}
	}
	e.Seq = snap.Seq + 1
	if err := l.writeLine(e); err != nil {
		return Event{}, nil, err
	}
	snap.Seq = e.Seq
	if c != nil {
		c.apply(e)
		snap.Cases[e.Broker] = c
	}
	return e, c, l.writeSnapshot(snap)
}

// appendRefused writes a letter_refused and folds the cases again without
// the sending it undoes.
func (l ledgerFiles) appendRefused(e Event, snap snapshot) (Event, *Case, error) {
	e.Seq = snap.Seq + 1
	if err := l.writeLine(e); err != nil {
		return Event{}, nil, err
	}
	events, err := l.read()
	if err != nil {
		return Event{}, nil, err
	}
	snap = fold(events)
	return e, snap.Cases[e.Broker], l.writeSnapshot(snap)
}

// writeLine appends e to the events, synced.
func (l ledgerFiles) writeLine(e Event) error {
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(l.dir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(l.events(), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(append(line, '\n'))
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}
