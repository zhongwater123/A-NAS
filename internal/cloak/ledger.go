package cloak

import (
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
// filing leave new directly, and a DROP started waits for the person. A
// bounced letter may still be answered from another address of the broker,
// and goes again once the broker's address changes.
var aNASTransitions = map[string][]string{
	StateNew:     {StateSubmitted, StateHumanTask},
	StateBlocked: {StateSubmitted, StateVerificationPending, StateAwaitingProcessing, StateHumanTask},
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
	// Mailbox is the member's mailbox when they filed a broker's form
	// (member_done): its answers are read there, as a letter's are.
	Mailbox string `json:"mailbox,omitempty"`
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
	// Outgoing is such a letter still on its way in this process: the mail
	// server's answer is awaited, not missing. It is not kept.
	Outgoing bool `json:"-"`
	Events   int  `json:"events"`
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
	case EventDone:
		// A form the member filed is the request: its answers are read from
		// then on in their mailbox, under a key of the form's own, as no
		// message of ours can be cited.
		if e.To == StateSubmitted && e.Mailbox != "" {
			c.SentAt, c.MessageID, c.From = e.At, fmt.Sprintf("form-%d.cloak.invalid", e.Seq), e.Mailbox
		}
	}
}

// ledgerFiles are a person's events and the snapshot of their cases.
type ledgerFiles struct{ dir string }

func (l ledgerFiles) events() string   { return filepath.Join(l.dir, "events.jsonl") }
func (l ledgerFiles) snapshot() string { return filepath.Join(l.dir, "cases.json") }

// maxLine bounds one line of the ledger; a longer one counts as damaged.
const maxLine = 1 << 20

// damagedFile keeps, as they were, the lines of a ledger that did not read.
func (l ledgerFiles) damagedFile() string { return filepath.Join(l.dir, "events.damaged.jsonl") }

// damagedLine is one line moved out of the events.
type damagedLine struct {
	Found time.Time `json:"found"`
	Line  int       `json:"line"`
	Why   string    `json:"why"`
	Text  string    `json:"text"`
}

// read returns the events in order. A line that does not read, such as one
// torn by a write that failed, does not cost the others: it is moved, as it
// was, to the damaged file, which Damaged counts for the member to see. The
// caller holds the service's lock.
func (l ledgerFiles) read() ([]Event, error) {
	data, err := os.ReadFile(l.events())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var events []Event
	var good bytes.Buffer
	var damaged []damagedLine
	lines := bytes.SplitAfter(data, []byte("\n"))
	for i, raw := range lines {
		line := bytes.TrimSpace(raw)
		if len(line) == 0 {
			continue
		}
		var e Event
		why := ""
		switch err := json.Unmarshal(line, &e); {
		case len(line) > maxLine:
			why = fmt.Sprintf("超过 %d 字节", maxLine)
		case err != nil && i == len(lines)-1 && !bytes.HasSuffix(raw, []byte("\n")):
			why = "写了一半（最后一行没有写完）：" + err.Error()
		case err != nil:
			why = err.Error()
		}
		if why != "" {
			damaged = append(damaged, damagedLine{Line: i + 1, Why: why, Text: string(line)})
			continue
		}
		events = append(events, e)
		good.Write(line)
		good.WriteByte('\n')
	}
	if len(damaged) > 0 {
		if err := l.setAside(damaged, good.Bytes()); err != nil {
			return nil, err
		}
	}
	return events, nil
}

// setAside appends damaged lines to the damaged file, then leaves only the
// good lines in the events.
func (l ledgerFiles) setAside(damaged []damagedLine, good []byte) error {
	f, err := os.OpenFile(l.damagedFile(), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	for _, d := range damaged {
		d.Found = now
		line, err := json.Marshal(d)
		if err == nil {
			_, err = f.Write(append(line, '\n'))
		}
		if err != nil {
			_ = f.Close()
			return err
		}
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	return atomicfile.Write(l.events(), good, 0o600)
}

// Damaged counts the lines of the ledger that were set aside.
func (l ledgerFiles) Damaged() int {
	data, err := os.ReadFile(l.damagedFile())
	if err != nil {
		return 0
	}
	return bytes.Count(data, []byte("\n"))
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

// writeEvent writes a line to the events file; tests make it fail.
var writeEvent = func(f *os.File, line []byte) (int, error) { return f.Write(line) }

// writeLine appends e to the events, synced. A write that fails, as on a
// full disk, is cut back off, so that no half line is left for the next one
// to run into.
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
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	_, err = writeEvent(f, append(line, '\n'))
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		err = errors.Join(err, f.Truncate(info.Size()))
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}
