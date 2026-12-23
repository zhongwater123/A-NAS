package cloak

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// start is Monday 2026-12-14, 09:00 in California.
var start = time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)

func newTestService(t *testing.T, transport Transport) (*Service, *fakeClock) {
	t.Helper()
	clock := &fakeClock{now: start}
	s, err := New(Options{Dir: t.TempDir(), Now: clock.Now, Transport: transport, SendGap: time.Millisecond, Logger: quietLogger(),
		ChildProfiles: true})
	if err != nil {
		t.Fatal(err)
	}
	return s, clock
}

// confirm is one tool call the person approves on the card: Hermes's
// approval prepares the card, the person approves it, and the tool's own
// call carries it out.
func confirm(t *testing.T, s *Service, account, tool string, args any, attachment []byte) (Card, string) {
	t.Helper()
	raw := mustJSON(t, args)
	card, err := s.Prepare(context.Background(), account, tool, raw)
	if err != nil {
		t.Fatalf("%s %s: %v", account, tool, err)
	}
	if card.Status != CardAwaiting || card.Title == "" || len(card.Items) == 0 {
		t.Fatalf("card = %+v", card)
	}
	if _, err := s.Decide(account, card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	result := s.Apply(context.Background(), account, tool, raw, attachment)
	card, err = s.CardOf(account, card.ID)
	if err != nil {
		t.Fatal(err)
	}
	if card.Status != CardApplied {
		t.Fatalf("%s %s: card %s: %s", account, tool, card.Status, result)
	}
	return card, result
}

// settle is confirm for a call that may fail: the caller judges the result.
func settle(t *testing.T, s *Service, account, tool string, args any) (Card, string) {
	t.Helper()
	raw := mustJSON(t, args)
	card, err := s.Prepare(context.Background(), account, tool, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide(account, card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	result := s.Apply(context.Background(), account, tool, raw, nil)
	if card, err = s.CardOf(account, card.ID); err != nil {
		t.Fatal(err)
	}
	return card, result
}

func refused(t *testing.T, s *Service, account, tool string, args any, want string) {
	t.Helper()
	_, err := s.Prepare(context.Background(), account, tool, mustJSON(t, args))
	if !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrNotFound) {
		t.Fatalf("%s %s should be refused, got %v", account, tool, err)
	}
	if want != "" && !strings.Contains(err.Error(), want) {
		t.Fatalf("%s %s refused with %q, want %q", account, tool, err, want)
	}
}

// fill is the member filling in a profile on the settings page and
// ticking the consent it shows.
func fill(t *testing.T, s *Service, account string, args any, _ []byte) *Profile {
	t.Helper()
	var form ProfileForm
	if err := json.Unmarshal(mustJSON(t, args), &form); err != nil {
		t.Fatal(err)
	}
	consent, err := s.ConsentFor(account, form)
	if err != nil {
		t.Fatalf("%s's form: %v", account, err)
	}
	p, err := s.SaveProfile(account, form, consent)
	if err != nil {
		t.Fatalf("%s's form: %v", account, err)
	}
	return p
}

func refusedForm(t *testing.T, s *Service, account string, args any, want string) {
	t.Helper()
	var form ProfileForm
	if err := json.Unmarshal(mustJSON(t, args), &form); err != nil {
		t.Fatal(err)
	}
	_, err := s.SaveProfile(account, form, "")
	if !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrNotFound) {
		t.Fatalf("%s's form should be refused, got %v", account, err)
	}
	if consent, cerr := s.ConsentFor(account, form); cerr == nil {
		t.Fatalf("%s's form had a consent: %s", account, consent)
	}
	if want != "" && !strings.Contains(err.Error(), want) {
		t.Fatalf("%s's form refused with %q, want %q", account, err, want)
	}
}

func saveSelf(t *testing.T, s *Service, account, name, state string) *Profile {
	t.Helper()
	fill(t, s, account, map[string]any{"who": "self", "name": name, "state": state}, nil)
	p, err := s.profileFor(account, "self")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestGrantIsOnceAndExact(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	ctx := context.Background()
	saveSelf(t, s, "dana", "Dana Sample", "TX")
	args := []byte(`{"profile":"self"}`)

	// Without the person's approval nothing happens.
	card, err := s.Prepare(ctx, "dana", ToolWithdrawConsent, args)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Apply(ctx, "dana", ToolWithdrawConsent, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("applied without approval: %s", got)
	}
	// Someone else cannot decide it.
	if _, err := s.Decide("eve", card.ID, Approve); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another account decided the card: %v", err)
	}
	if _, err := s.Decide("dana", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("dana", card.ID, Reject); !errors.Is(err, ErrDecided) {
		t.Fatalf("decided twice: %v", err)
	}
	// Other arguments, another tool or another account are not what was approved.
	if got := s.Apply(ctx, "dana", ToolWithdrawConsent, []byte(`{"profile":"Dana Sample"}`), nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("changed arguments applied: %s", got)
	}
	if got := s.Apply(ctx, "eve", ToolWithdrawConsent, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("another account applied: %s", got)
	}
	if got := s.Apply(ctx, "dana", ToolSendLetters, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("another tool applied: %s", got)
	}
	// The same arguments written differently are the same call.
	if got := s.Apply(ctx, "dana", ToolWithdrawConsent, []byte(`{ "profile" : "self" }`), nil); !strings.Contains(got, "已撤回") {
		t.Fatalf("approved call not applied: %s", got)
	}
	if got := s.Apply(ctx, "dana", ToolWithdrawConsent, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("applied twice: %s", got)
	}
	if card, _ := s.CardOf("dana", card.ID); card.Status != CardApplied {
		t.Fatalf("card is %s", card.Status)
	}

	// A rejected card grants nothing.
	saveSelf(t, s, "fay", "Fay Sample", "TX")
	rejected, err := s.Prepare(ctx, "fay", ToolWithdrawConsent, args)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("fay", rejected.ID, Reject); err != nil {
		t.Fatal(err)
	}
	if got := s.Apply(ctx, "fay", ToolWithdrawConsent, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("rejected card applied: %s", got)
	}
}

func TestGrantExpires(t *testing.T) {
	s, clock := newTestService(t, Transport{})
	ctx := context.Background()
	saveSelf(t, s, "dana", "Dana Sample", "TX")
	args := []byte(`{"profile":"self"}`)
	card, err := s.Prepare(ctx, "dana", ToolWithdrawConsent, args)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("dana", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	clock.Advance(grantLife + time.Minute)
	if got := s.Apply(ctx, "dana", ToolWithdrawConsent, args, nil); !strings.HasPrefix(got, "没有执行") {
		t.Fatalf("stale approval applied: %s", got)
	}
	if card, _ := s.CardOf("dana", card.ID); card.Status != CardExpired {
		t.Fatalf("card is %s", card.Status)
	}
}

func TestProfilesStayWithTheirPeople(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	ava := saveSelf(t, s, "ava", "Ava Sample", "CA")
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	fill(t, s, "ava", map[string]any{"who": "child", "name": "Cleo Sample", "state": "NY"}, nil)
	cleo, err := s.profileFor("ava", "Cleo Sample")
	if err != nil || !cleo.Minor || cleo.Account != "" || cleo.Guardians[0] != "ava" || cleo.Consent.As != SenderParent {
		t.Fatalf("Cleo = %+v, %v", cleo, err)
	}

	// Ben sees only himself; no role widens that (the admin is a member too).
	status, err := s.Status("ben", "")
	if err != nil || len(status.Profiles) != 1 || status.Profiles[0].ID != ben.ID {
		t.Fatalf("Ben sees %+v, %v", status.Profiles, err)
	}
	for _, id := range []string{ava.ID, cleo.ID, "Cleo Sample"} {
		if _, err := s.Status("ben", id); !errors.Is(err, ErrNotFound) {
			t.Errorf("Ben reached %s: %v", id, err)
		}
		if _, err := s.Events("ben", id); !errors.Is(err, ErrNotFound) {
			t.Errorf("Ben read the ledger of %s: %v", id, err)
		}
	}
	refusedForm(t, s, "ben", map[string]any{"profile": ava.ID, "name": "Ava Sample", "state": "CA"}, "")
	refused(t, s, "ben", ToolWithdrawConsent, map[string]any{"profile": cleo.ID}, "")
	// Ava manages Cleo but an adult's profile is only its own person's.
	if status, _ := s.Status("ava", ""); len(status.Profiles) != 2 || !status.Profiles[0].Mine || status.Profiles[1].Mine {
		t.Fatalf("Ava sees %+v", status.Profiles)
	}
	refusedForm(t, s, "ava", map[string]any{"profile": cleo.ID, "who": "self", "name": "Cleo Sample", "state": "NY"}, "who")

	// A member keeps one profile of their own: saving again updates it.
	saveSelf(t, s, "ben", "Ben Q. Sample", "TX")
	if status, _ := s.Status("ben", ""); len(status.Profiles) != 1 || status.Profiles[0].Name != "Ben Q. Sample" || status.Profiles[0].ID != ben.ID {
		t.Fatalf("Ben's profile after update: %+v", status.Profiles)
	}

	// Files are the member's alone on disk.
	info, err := os.Stat(filepath.Join(s.dir, "profiles", ben.ID+".json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("profile file mode %v, %v", info.Mode(), err)
	}
}

// A status names the person and their state and holds nothing else of the
// profile: what it says may go to the assistant's cloud model.
func TestStatusCarriesNoProfileDetails(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	fill(t, s, "dana", map[string]any{"name": "Dana Sample", "state": "TX", "former_names": []string{"Dana Quillfeather"},
		"phones": []string{"+1 512 555 0142"}, "emails": []string{"dana.private@mail.test"},
		"addresses": []map[string]any{{"line": "742 Evergreen Terrace", "city": "Zephyrton", "state": "TX", "zip": "73301"}}}, nil)
	status, err := s.Status("dana", "")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(status)
	for _, detail := range []string{"Quillfeather", "555", "dana.private", "Evergreen", "Zephyrton", "73301", "guardians", "consent"} {
		if strings.Contains(string(raw), detail) {
			t.Errorf("the status carries %q: %s", detail, raw)
		}
	}
	if !strings.Contains(string(raw), `"name":"Dana Sample"`) || !strings.Contains(string(raw), `"state":"TX"`) {
		t.Fatalf("status = %s", raw)
	}
}

func TestProfileFieldsAreChecked(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	for _, args := range []map[string]any{
		{"name": "", "state": "TX"},
		{"name": "Ben Sample", "state": "Texas"},
		{"name": "Ben Sample", "state": "TX", "emails": []string{"not an address"}},
		{"name": "Ben Sample", "state": "TX", "addresses": []map[string]any{{"city": "Sampleton", "state": "TX", "zip": "7"}}},
		{"name": "Ben Sample", "state": "TX", "who": "spouse"},
	} {
		refusedForm(t, s, "ben", args, "")
	}
	refusedForm(t, s, "Not An Account", map[string]any{"name": "Ben Sample", "state": "TX"}, "")
}

func TestDropRules(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	ava := saveSelf(t, s, "ava", "Ava Sample", "CA")
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	fill(t, s, "ava", map[string]any{"who": "child", "name": "Dot Sample", "state": "CA"}, nil)

	refused(t, s, "ben", ToolRecordDrop, map[string]any{"profile": "self", "stage": "started"}, "加州")
	refused(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "Dot Sample", "stage": "started"}, "未成年")
	refused(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "self", "stage": "submitted"}, "截图")
	refused(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "self", "stage": "done"}, "stage")
	refused(t, s, "ava", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, "DROP")

	// A screenshot that is not a picture is not kept.
	args := mustJSON(t, map[string]any{"profile": ava.ID, "stage": "submitted", "screenshot": "Pictures/drop.png"})
	card, err := s.Prepare(context.Background(), "ava", ToolRecordDrop, args)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("ava", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	if got := s.Apply(context.Background(), "ava", ToolRecordDrop, args, []byte("#!/bin/sh\n")); !strings.Contains(got, "PNG") {
		t.Fatalf("a script was kept as a screenshot: %s", got)
	}
	if card, _ := s.CardOf("ava", card.ID); card.Status != CardFailed {
		t.Fatalf("card is %s", card.Status)
	}
	if events, _ := s.Events("ava", "self"); len(events) != 2 {
		t.Fatalf("the failed screenshot reached the ledger: %+v", events)
	}
}

// The card names the mailbox a letter goes from and the name it shows; a
// mailbox changed after the card was made sends nothing.
func TestCardSendsFromTheMailboxItShowed(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	renamed, moved := m, fake.mailbox("other@mail.test", "Ben Sample")
	renamed.DisplayName = "Someone Else"
	for _, changed := range []Mailbox{renamed, moved} {
		raw := mustJSON(t, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}})
		card, err := s.Prepare(ctx, "ben", ToolSendLetters, raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Decide("ben", card.ID, Approve); err != nil {
			t.Fatal(err)
		}
		if _, err := s.SetMailbox("ben", changed); err != nil {
			t.Fatal(err)
		}
		result := s.Apply(ctx, "ben", ToolSendLetters, raw, nil)
		// A new address changes the card itself; a new name only the sender.
		if card, _ = s.CardOf("ben", card.ID); card.Status != CardFailed || !strings.Contains(result, "改过了") && !strings.Contains(result, "情况变了") {
			t.Fatalf("sent from %s <%s>: card %s: %s", changed.DisplayName, changed.Address, card.Status, result)
		}
		if _, err := s.SetMailbox("ben", m); err != nil {
			t.Fatal(err)
		}
	}
	if n := fake.sentCount(); n != 0 {
		t.Fatalf("%d letters went out", n)
	}
}

// Consent withdrawn while a batch goes out stops the letters not sent yet:
// each letter checks it just before it goes.
func TestWithdrawnConsentStopsTheRestOfABatch(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	clock := &fakeClock{now: start}
	s, err := New(Options{Dir: t.TempDir(), Now: clock.Now, Transport: fake.transport(), SendGap: time.Second, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	raw := mustJSON(t, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "whitepages", "nuwber"}})
	card, err := s.Prepare(ctx, "ben", ToolSendLetters, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("ben", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	done := make(chan string)
	go func() { done <- s.Apply(ctx, "ben", ToolSendLetters, raw, nil) }()
	// Once the first letter is recorded, the next waits out the gap between letters.
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		cases, err := s.cases(ben.ID)
		if err != nil {
			t.Fatal(err)
		}
		if c := cases["truthfinder"]; c != nil && !c.SentAt.IsZero() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the first letter never went out")
		}
	}
	confirm(t, s, "ben", ToolWithdrawConsent, map[string]any{"profile": "self"}, nil)
	result := <-done
	if n := fake.sentCount(); n != 1 || strings.Count(result, "同意已经撤回") != 2 {
		t.Fatalf("%d letters went out: %s", n, result)
	}
}

// approve makes a card for a call and confirms it, without running it.
func approve(t *testing.T, s *Service, account, tool string, args any) (Card, []byte) {
	t.Helper()
	raw := mustJSON(t, args)
	card, err := s.Prepare(context.Background(), account, tool, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide(account, card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	return card, raw
}

// A confirmed card waits minutes for its tool, not the day a card waits for
// the person: a grant left over must not let a later call act without one.
func TestAnApprovedCardWaitsMinutes(t *testing.T) {
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	card, raw := approve(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}})
	clock.Advance(approvedLife + time.Second)
	if result := s.Apply(ctx, "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "过期") || len(fake.sentTo("privacy@truthfinder.com")) != 0 {
		t.Fatalf("a stale grant ran: %s", result)
	}
	if card, _ = s.CardOf("ben", card.ID); card.Status != CardExpired {
		t.Fatalf("card = %+v", card)
	}
	approve(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}})
	clock.Advance(approvedLife - time.Second)
	if result := s.Apply(ctx, "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "已发出 1 封") {
		t.Fatalf("a fresh grant did not run: %s", result)
	}
}

// What runs is what the card showed: a letter whose text has changed since
// it was confirmed is not sent.
func TestTheCardIsCheckedAgainBeforeItRuns(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	card, raw := approve(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}})
	fill(t, s, "ben", map[string]any{"profile": ben.ID, "who": "self", "name": "Benjamin Sample", "state": "TX"}, nil)
	result := s.Apply(context.Background(), "ben", ToolSendLetters, raw, nil)
	if !strings.Contains(result, "没有执行") || !strings.Contains(result, "情况变了") || len(fake.sentTo("privacy@truthfinder.com")) != 0 {
		t.Fatalf("a changed letter went: %s", result)
	}
	if card, _ = s.CardOf("ben", card.ID); card.Status != CardFailed {
		t.Fatalf("card = %+v", card)
	}
	if cases, err := s.cases(ben.ID); err != nil || cases["truthfinder"] != nil {
		t.Fatalf("a case was opened: %v", err)
	}
}

func TestSameCard(t *testing.T) {
	card := Card{ID: "c1", Status: CardApproved, Title: "撤回同意：Ben Sample", Items: []CardItem{{"撤回后", "不再发信"}}, Notes: []string{"下次提醒：2026-12-23"}}
	same := Card{Title: card.Title, Items: []CardItem{{"撤回后", "不再发信"}}, Notes: []string{"下次提醒：2026-12-24"}}
	if !sameCard(card, same) {
		t.Error("the same title and items differ")
	}
	for _, other := range []Card{
		{Title: "撤回同意：Benjamin Sample", Items: card.Items},
		{Title: card.Title, Items: []CardItem{{"撤回后", "不再发信了"}}},
		{Title: card.Title},
	} {
		if sameCard(card, other) {
			t.Errorf("%+v passed for %+v", other, card)
		}
	}
}
