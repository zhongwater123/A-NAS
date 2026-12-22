package cloak

import (
	"bytes"
	"errors"
	"os"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"
)

func TestTransitions(t *testing.T) {
	if len(States) != 13 || len(unbrokerTransitions) != 13 {
		t.Fatalf("unbroker has 13 states: %d states, %d with transitions", len(States), len(unbrokerTransitions))
	}
	for _, tc := range []struct {
		from, to string
		ok       bool
	}{
		{StateNew, StateNew, true},
		{StateNew, StateSubmitted, true}, // A-NAS: letter without a scan
		{StateNew, StateHumanTask, true}, // A-NAS: DROP started
		{StateNew, StateConfirmedRemoved, false},
		{StateFound, StateNotFound, true},
		{StateSubmitted, StateAwaitingProcessing, true},
		{StateSubmitted, StateConfirmedRemoved, false},
		{StateAwaitingProcessing, StateVerificationPending, false},
		{StateConfirmedRemoved, StateReappeared, true},
		{StateConfirmedRemoved, StateSubmitted, false},
		{StateHumanTask, StateSubmitted, true},
		{StateBlocked, StateSubmitted, true},          // A-NAS: the broker's address changed, the letter goes again
		{StateBlocked, StateAwaitingProcessing, true}, // A-NAS: answered from another address after all
		{StateBlocked, StateHumanTask, true},
		{StateBlocked, StateConfirmedRemoved, false},
	} {
		if got := CanTransition(tc.from, tc.to); got != tc.ok {
			t.Errorf("%s → %s = %v, want %v", tc.from, tc.to, got, tc.ok)
		}
	}
}

func TestLedgerAppendAndRebuild(t *testing.T) {
	l := ledgerFiles{dir: t.TempDir()}
	at := time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)
	letter := &Letter{Broker: "truthfinder", From: "ben@mail.test", Pack: "us-tx", MessageID: "abc.cloak@mail.test"}
	steps := []Event{
		{At: at, Kind: EventConsent, By: "ben"},
		{At: at, Kind: EventLetterSent, By: "ben", Broker: "truthfinder", To: StateSubmitted, Letter: letter, Due: at.AddDate(0, 0, 45)},
		{At: at.Add(time.Hour), Kind: EventReply, By: "inbox", Broker: "truthfinder", Reply: &Reply{ID: "r-1", NeedsReview: true}},
		{At: at.Add(2 * time.Hour), Kind: EventReply, By: "inbox", Broker: "truthfinder", To: StateAwaitingProcessing, Outcome: "received", Reply: &Reply{ID: "r-2"}},
		{At: at.Add(3 * time.Hour), Kind: EventReview, By: "ben", Broker: "truthfinder", Reply: &Reply{ID: "r-1"}},
	}
	for i, e := range steps {
		got, _, err := l.append(e)
		if err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
		if got.Seq != i+1 {
			t.Fatalf("step %d has seq %d", i, got.Seq)
		}
	}
	if _, _, err := l.append(Event{Kind: EventReply, Broker: "truthfinder", To: StateSubmitted}); !errors.Is(err, ErrTransition) {
		t.Fatalf("awaiting_processing → submitted should be refused, got %v", err)
	}
	snap, err := l.cases()
	if err != nil {
		t.Fatal(err)
	}
	c := snap.Cases["truthfinder"]
	if c.State != StateAwaitingProcessing || c.Outcome != "received" || c.MessageID != letter.MessageID || len(c.Review) != 0 || c.Events != 4 {
		t.Fatalf("case = %+v", c)
	}
	events, err := l.read()
	if err != nil || len(events) != 5 || events[1].From != StateNew || events[3].From != StateSubmitted {
		t.Fatalf("events = %+v, %v", events, err)
	}
	// The snapshot is only a cache of the events.
	if err := os.Remove(l.snapshot()); err != nil {
		t.Fatal(err)
	}
	rebuilt, err := l.cases()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(rebuilt.Cases["truthfinder"], c) {
		t.Fatalf("rebuilt %+v, was %+v", rebuilt.Cases["truthfinder"], c)
	}
	// A snapshot behind the events is rebuilt too.
	stale := snapshot{Seq: 1, Cases: map[string]*Case{}}
	if err := l.writeSnapshot(stale); err != nil {
		t.Fatal(err)
	}
	if again, _ := l.cases(); again.Seq != 5 || again.Cases["truthfinder"] == nil {
		t.Fatalf("stale snapshot was trusted: %+v", again)
	}
}

// One bad line costs only itself: a damaged line in the middle and a line
// torn by a failed write are set aside as they were, the rest reads, the
// member is told, and the ledger goes on.
func TestADamagedLineCostsOnlyItself(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	letter := &Letter{Broker: "truthfinder", From: "ben@mail.test", Pack: "us-tx", MessageID: "abc.cloak@mail.test"}
	if _, _, err := s.record(ben.ID, Event{Kind: EventLetterSent, By: "ben", Broker: "truthfinder", To: StateSubmitted, Letter: letter}); err != nil {
		t.Fatal(err)
	}
	l := s.ledger(ben.ID)
	data, err := os.ReadFile(l.events())
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.SplitAfter(bytes.TrimSuffix(data, []byte("\n")), []byte("\n"))
	if len(lines) != 3 {
		t.Fatalf("%d lines", len(lines))
	}
	damaged := append(append(append([]byte{}, lines[0]...), "{\"seq\": 2, oops\n"...), lines[1]...)
	damaged = append(append(damaged, lines[2]...), "\n{\"seq\":4,\"at\":\"2026-12-"...)
	if err := os.WriteFile(l.events(), damaged, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(l.snapshot())

	status, err := s.Status("ben", "")
	if err != nil {
		t.Fatal(err)
	}
	if note := status.Profiles[0].LedgerNote; !strings.Contains(note, "2 行读不出来") {
		t.Fatalf("the member is not told: %q", note)
	}
	if c := caseOf(t, s, ben.ID, "truthfinder"); c.State != StateSubmitted || c.MessageID != letter.MessageID {
		t.Fatalf("case = %+v", c)
	}
	if _, err := s.Todo("ben"); err != nil {
		t.Fatal(err)
	}
	set, err := os.ReadFile(l.damagedFile())
	if err != nil || !strings.Contains(string(set), "oops") || !strings.Contains(string(set), "写了一半") || !strings.Contains(string(set), "2026-12-") {
		t.Fatalf("set aside: %s, %v", set, err)
	}
	if e, _, err := s.record(ben.ID, Event{Kind: EventReply, By: "inbox", Broker: "truthfinder", Reply: &Reply{ID: "r-1", NeedsReview: true}}); err != nil || e.Seq != 4 {
		t.Fatalf("the next event: %+v, %v", e, err)
	}
	events, err := s.Events("ben", ben.ID)
	if err != nil || len(events) != 4 || l.Damaged() != 2 {
		t.Fatalf("events = %d, %v; damaged %d", len(events), err, l.Damaged())
	}
}

// A write that fails halfway, as on a full disk, leaves no half line for the
// next event to run into.
func TestAFailedWriteLeavesNoHalfLine(t *testing.T) {
	l := ledgerFiles{dir: t.TempDir()}
	if _, _, err := l.append(Event{Kind: EventConsent, By: "ben"}); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(l.events())
	write := writeEvent
	writeEvent = func(f *os.File, line []byte) (int, error) {
		n, _ := f.Write(line[:len(line)/2])
		return n, syscall.ENOSPC
	}
	_, _, err := l.append(Event{Kind: EventConsent, By: "ben", Note: strings.Repeat("x", 200)})
	writeEvent = write
	if !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("append = %v", err)
	}
	if after, _ := os.ReadFile(l.events()); !bytes.Equal(after, before) {
		t.Fatalf("a half line was left: %q", after)
	}
	if _, _, err := l.append(Event{Kind: EventConsent, By: "ben"}); err != nil {
		t.Fatal(err)
	}
	if events, err := l.read(); err != nil || len(events) != 2 || l.Damaged() != 0 {
		t.Fatalf("events = %+v, %v, damaged %d", events, err, l.Damaged())
	}
}

// A sender's subject of any length is kept short enough for the ledger.
func TestALongSubjectIsClipped(t *testing.T) {
	f := newInboxFixture(t)
	letter := caseOf(t, f.s, f.ben.ID, "whitepages").MessageID
	f.mail("ben", "whitepages", "Re: "+strings.Repeat("privacy request ", 4000), "Your personal information has been deleted.", f.clock.Now(),
		header("In-Reply-To", "<"+letter+">"))
	f.poll()
	events, err := f.s.Events("ben", f.ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	last := events[len(events)-1]
	if last.Reply == nil || utf8.RuneCountInString(last.Reply.Subject) > maxHeaderText+1 || !strings.HasPrefix(last.Reply.Subject, "Re: privacy request") {
		t.Fatalf("reply = %+v", last.Reply)
	}
}
