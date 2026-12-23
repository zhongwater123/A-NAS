package cloak

import (
	"context"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

// A password the server refuses ends the batch, and the answer names every
// letter that did not go: VNAS repeats it to the member.
func TestARefusedPasswordNamesTheWholeBatch(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.Password = "an old one"
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	_, result := settle(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "nuwber", "zoominfo"}})
	if !strings.Contains(result, "没发出 3 封") || !strings.Contains(result, "TruthFinder") || !strings.Contains(result, "Nuwber") ||
		!strings.Contains(result, "ZoomInfo") || fake.sentCount() != 0 {
		t.Fatalf("result = %s", result)
	}
}

// A letter the mail server took is in the ledger even when recording the
// server's answer fails: it reads "可能已寄出", keeps its Message-ID, and a
// later card does not send it again.
func TestALetterTheServerTookIsNeverLost(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	// The disk fails once the server has the letter: the events file
	// cannot be read or written.
	events := s.ledger(ben.ID).events()
	var kept []byte
	fake.taken = func() {
		kept, _ = os.ReadFile(events)
		_ = os.Remove(events)
		_ = os.Mkdir(events, 0o700)
	}
	letters := map[string]any{"profile": "self", "brokers": []string{"truthfinder", "nuwber"}}
	card, result := confirm(t, s, "ben", ToolSendLetters, letters, nil)
	fake.taken = nil
	if err := os.Remove(events); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(events, kept, 0o600); err != nil {
		t.Fatal(err)
	}
	if card.Status != CardApplied || !strings.Contains(result, "可能已发出 1 封：TruthFinder") || !strings.Contains(result, "没发出 1 封") {
		t.Fatalf("card %s: %s", card.Status, result)
	}
	if n := fake.sentCount(); n != 1 {
		t.Fatalf("%d letters went out", n)
	}
	sent := string(fake.sent[0].Data)
	// Read back from the events alone, as after anas-api stopped between
	// the server's answer and the ledger.
	_ = os.Remove(s.ledger(ben.ID).snapshot())
	c := caseOf(t, s, ben.ID, "truthfinder")
	if c.State != StateSubmitted || !c.Unconfirmed || c.MessageID == "" || !strings.Contains(sent, c.MessageID) || c.Due.IsZero() {
		t.Fatalf("case = %+v", c)
	}
	status, err := s.Status("ben", "")
	if err != nil || !strings.Contains(status.Profiles[0].Cases[0].Label, "可能已寄出") {
		t.Fatalf("status = %+v, %v", status, err)
	}
	todo, err := s.Todo("ben")
	if err != nil || !strings.Contains(todoText(todo), "可能已寄出") {
		t.Fatalf("todo = %+v, %v", todo, err)
	}
	// The desktop says it too.
	if notices, err := s.Notices("ben"); err != nil || !slices.ContainsFunc(notices, func(n Notice) bool {
		return n.Kind == TodoUnconfirmed && n.BrokerName == "TruthFinder, LLC"
	}) {
		t.Fatalf("notices = %+v, %v", notices, err)
	}
	refused(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, "")
	if n := fake.sentCount(); n != 1 {
		t.Fatalf("%d letters went out", n)
	}
}

// While a letter is on its way nobody is told that it may have gone out:
// the desktop reads this every minute, and a batch takes a while.
func TestALetterOnItsWayIsNoReminder(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	var during []string
	fake.taken = func() {
		c := caseOf(t, s, ben.ID, "truthfinder")
		during = append(during, s.view(c, s.now()).Label)
		if !c.Unconfirmed || unconfirmedNotice(t, s, "ben") {
			t.Errorf("on its way: %+v", c)
		}
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if !slices.Equal(during, []string{"正在寄"}) || unconfirmedNotice(t, s, "ben") {
		t.Fatalf("labels %q, notice after %v", during, unconfirmedNotice(t, s, "ben"))
	}
}

// A letter whose answer never came is no longer on its way: the member is
// asked to look for it.
func TestALetterLeftWithoutAnAnswerIsAReminder(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, new(atomic.Int32), func() string { return "" })
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if !unconfirmedNotice(t, s, "ben") {
		t.Fatalf("notices = %+v", noticesOf(t, s, "ben"))
	}
}

func unconfirmedNotice(t *testing.T, s *Service, account string) bool {
	t.Helper()
	return slices.ContainsFunc(noticesOf(t, s, account), func(n Notice) bool { return n.Kind == TodoUnconfirmed })
}

// A letter the server refused did not go out: its broker can get a letter
// later, and the ledger keeps the attempt.
func TestALetterTheServerRefusedCanGoLater(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	fake.refuse = map[string]bool{s.broker("truthfinder").Email: true}
	letter := map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}
	raw := mustJSON(t, letter)
	card, err := s.Prepare(context.Background(), "ben", ToolSendLetters, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("ben", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	if result := s.Apply(context.Background(), "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "没发出 1 封") {
		t.Fatalf("result = %s", result)
	}
	if cases, _ := s.cases(ben.ID); cases["truthfinder"] != nil {
		t.Fatalf("a refused letter left a case: %+v", cases["truthfinder"])
	}
	fake.refuse = nil
	confirm(t, s, "ben", ToolSendLetters, letter, nil)
	if c := caseOf(t, s, ben.ID, "truthfinder"); c.State != StateSubmitted || c.Unconfirmed {
		t.Fatalf("case = %+v", c)
	}
	recorded, err := s.Events("ben", ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	var kinds []string
	for _, e := range recorded {
		if e.Broker == "truthfinder" {
			kinds = append(kinds, e.Kind)
		}
	}
	if strings.Join(kinds, " ") != "letter_sending letter_refused letter_sending letter_accepted" {
		t.Fatalf("ledger = %v", kinds)
	}
}

func todoText(items []TodoItem) string {
	var out []string
	for _, item := range items {
		out = append(out, item.What, item.Member)
	}
	return strings.Join(out, "\n")
}
