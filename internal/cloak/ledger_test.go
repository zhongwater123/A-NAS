package cloak

import (
	"errors"
	"os"
	"reflect"
	"testing"
	"time"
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
		{StateBlocked, StateSubmitted, false},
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
