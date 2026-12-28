package cloak

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func noticesOf(t *testing.T, s *Service, account string) []Notice {
	t.Helper()
	got, err := s.Notices(account)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func kindsOf(notices []Notice) string {
	kinds := make([]string, 0, len(notices))
	for _, n := range notices {
		kinds = append(kinds, n.Kind)
	}
	return strings.Join(kinds, ",")
}

func markSeen(t *testing.T, s *Service, account string, notices ...Notice) {
	t.Helper()
	keys := make([]string, 0, len(notices))
	for _, n := range notices {
		keys = append(keys, n.Key)
	}
	if err := s.MarkNoticesSeen(account, keys); err != nil {
		t.Fatal(err)
	}
}

// The desktop tells a member once about each thing waiting for them, on
// whichever device they were told, and again when the case moves on; a
// minor's is told with their name (docs/architecture/cloak.md#桌面提示).
func TestNoticesTellEachStepOnce(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	saveSelf(t, s, "ava", "Ava Sample", "CA")
	// Brokers that take no email have a notice of their own
	// (TestBrokerTasksAreNotices); here they would only add to every list.
	s.brokers = slices.DeleteFunc(s.brokers, func(b Broker) bool { return b.Channel != ChannelEmail })
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	fill(t, s, "ava", map[string]any{"who": "child", "name": "Cleo Sample", "state": "TX"}, nil)
	cleo, err := s.profileFor("ava", "Cleo Sample")
	if err != nil {
		t.Fatal(err)
	}

	got := noticesOf(t, s, "ava")
	if kindsOf(got) != "mailbox,drop_start" || !got[0].Mine || got[0].Name != "" || got[1].Name != "Ava Sample" || !got[1].Mine {
		t.Fatalf("Ava before a mailbox: %+v", got)
	}
	if kindsOf(noticesOf(t, s, "ben")) != "mailbox" {
		t.Fatalf("Ben is told %+v", noticesOf(t, s, "ben"))
	}
	markSeen(t, s, "ava", got[0])
	if kindsOf(noticesOf(t, s, "ava")) != "drop_start" {
		t.Fatalf("after the mailbox was told: %+v", noticesOf(t, s, "ava"))
	}
	if kindsOf(noticesOf(t, s, "ben")) != "mailbox" {
		t.Fatal("Ava being told counts for Ben")
	}

	if _, err := s.SetMailbox("ava", fake.mailbox("ava@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ava", ToolSendLetters, map[string]any{"profile": cleo.ID, "brokers": []string{"truthfinder"}}, nil)
	refusal := func(n int, inReplyTo string) []byte {
		return rawMail([]string{
			header("Authentication-Results", "mx.mail.test; dkim=pass header.d=truthfinder.com; spf=pass smtp.mailfrom=truthfinder.com; dmarc=pass header.from=truthfinder.com"),
			header("From", "TruthFinder Privacy <privacy@truthfinder.com>"), header("To", "ava@mail.test"), header("Subject", "Re: your request"),
			dateHeader(clock.Now()), messageIDHeader(fmt.Sprintf("refusal%d@truthfinder.com", n)), header("In-Reply-To", "<"+inReplyTo+">"),
		}, "We are unable to comply with your request.")
	}
	clock.Advance(3 * 24 * time.Hour)
	fake.deliver(t, "ava@mail.test", refusal(1, caseOf(t, s, cleo.ID, "truthfinder").MessageID), clock.Now())
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	got = noticesOf(t, s, "ava")
	if kindsOf(got) != "drop_start,rejected" || got[1].Name != "Cleo Sample" || got[1].Mine || got[1].BrokerName != "TruthFinder, LLC" {
		t.Fatalf("after TruthFinder refused Cleo: %+v", got)
	}

	// Told is told on every device; only what still waits is kept, so the
	// mailbox's key, set since, is gone from the file.
	markSeen(t, s, "ava", got...)
	if left := noticesOf(t, s, "ava"); len(left) != 0 {
		t.Fatalf("after both were told: %+v", left)
	}
	data, err := os.ReadFile(s.noticesPath("ava"))
	if err != nil {
		t.Fatal(err)
	}
	var file seenNotices
	if err := json.Unmarshal(data, &file); err != nil || len(file.Seen) != 2 {
		t.Fatalf("kept keys: %s, %v", data, err)
	}
	if info, err := os.Stat(s.noticesPath("ava")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("notices file: %v, %v", info, err)
	}

	// The case moving on is a new thing to tell: refused again after the
	// appeal. A mailbox forgotten again is told again too.
	refusedAt := caseOf(t, s, cleo.ID, "truthfinder").Updated
	confirm(t, s, "ava", ToolSendAppeal, map[string]any{"profile": cleo.ID, "broker": "truthfinder"}, nil)
	clock.Advance(24 * time.Hour)
	fake.deliver(t, "ava@mail.test", refusal(2, caseOf(t, s, cleo.ID, "truthfinder").MessageID), clock.Now())
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteMailbox("ava"); err != nil {
		t.Fatal(err)
	}
	got = noticesOf(t, s, "ava")
	if kindsOf(got) != "mailbox,rejected" || !caseOf(t, s, cleo.ID, "truthfinder").Updated.After(refusedAt) {
		t.Fatalf("after the second refusal and the mailbox gone: %+v", got)
	}

	// Two devices telling the server at once lose neither.
	var wg sync.WaitGroup
	for _, n := range got {
		wg.Go(func() {
			if err := s.MarkNoticesSeen("ava", []string{n.Key}); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if left := noticesOf(t, s, "ava"); len(left) != 0 {
		t.Fatalf("after two devices told the server at once: %+v", left)
	}

	// Keys that name nothing waiting are left out; bad requests are refused.
	if err := s.MarkNoticesSeen("ava", []string{"rejected-000000000000000000000000"}); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkNoticesSeen("ava", []string{""}); !errors.Is(err, ErrInvalid) {
		t.Errorf("an empty key: %v", err)
	}
	if err := s.MarkNoticesSeen("ava", []string{strings.Repeat("k", maxNoticeKey+1)}); !errors.Is(err, ErrInvalid) {
		t.Errorf("a long key: %v", err)
	}
	if err := s.MarkNoticesSeen("ava", make([]string, MaxNoticeKeys+1)); !errors.Is(err, ErrInvalid) {
		t.Errorf("too many keys: %v", err)
	}
	if err := s.MarkNoticesSeen("../ava", nil); !errors.Is(err, ErrNotFound) {
		t.Errorf("a bad account: %v", err)
	}
	if got, err := s.Notices("../ava"); err != nil || len(got) != 0 {
		t.Errorf("notices of a bad account: %+v, %v", got, err)
	}
}

// A broker the person has to visit is told once, with whose profile it is.
func TestBrokerTasksAreNotices(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	var tasks []Notice
	for _, n := range noticesOf(t, s, "ben") {
		if n.Kind == TodoBrokerTask {
			tasks = append(tasks, n)
		}
	}
	status, err := s.Status("ben", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) == 0 || len(tasks) != len(status.Profiles[0].Tasks) {
		t.Fatalf("broker notices %+v for tasks %+v", tasks, status.Profiles[0].Tasks)
	}
	for i, n := range tasks {
		if !n.Mine || n.Name != "Ben Sample" || n.BrokerName != status.Profiles[0].Tasks[i].BrokerName {
			t.Fatalf("notice %+v", n)
		}
	}
	markSeen(t, s, "ben", tasks[0])
	for _, n := range noticesOf(t, s, "ben") {
		if n.Key == tasks[0].Key {
			t.Fatalf("told again: %+v", n)
		}
	}
}

// Withdrawing consent promises no more reminders, and that holds for the
// mailbox too, missing or unreadable; a child's consent still in force keeps
// them.
func TestNoMailboxReminderWithoutConsent(t *testing.T) {
	ctx := context.Background()
	f := newInboxFixture(t)
	f.s.brokers = slices.DeleteFunc(f.s.brokers, func(b Broker) bool { return b.Channel != ChannelEmail })
	f.fake.down(true)
	for range readFailures {
		if err := f.s.PollMail(ctx); err == nil {
			t.Fatal("the inbox was read")
		}
	}
	kinds := func(want string) {
		t.Helper()
		if got := kindsOf(noticesOf(t, f.s, "ben")); got != want {
			t.Fatalf("notices = %q, want %q", got, want)
		}
	}
	kinds("mailbox_unreadable")
	confirm(t, f.s, "ben", ToolWithdrawConsent, map[string]any{"profile": "self"}, nil)
	kinds("mailbox_unreadable")
	confirm(t, f.s, "ben", ToolWithdrawConsent, map[string]any{"profile": f.dan.ID}, nil)
	kinds("")
	if err := f.s.DeleteMailbox("ben"); err != nil {
		t.Fatal(err)
	}
	kinds("")
	// Consent given again, the missing mailbox is said again.
	saveSelf(t, f.s, "ben", "Ben Sample", "TX")
	kinds("mailbox")
}

// A mailbox told missing, set, and removed again is told again, even with
// no mark in between to drop the old key.
func TestMailboxNoticeReturnsAfterTheMailboxGoesAgain(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	s.brokers = slices.DeleteFunc(s.brokers, func(b Broker) bool { return b.Channel != ChannelEmail })
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	got := noticesOf(t, s, "ben")
	if kindsOf(got) != "mailbox" {
		t.Fatalf("before a mailbox: %+v", got)
	}
	markSeen(t, s, "ben", got...)
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteMailbox("ben"); err != nil {
		t.Fatal(err)
	}
	if kindsOf(noticesOf(t, s, "ben")) != "mailbox" {
		t.Fatalf("after the mailbox went again: %+v", noticesOf(t, s, "ben"))
	}
}

// A mark that read what waits before a step was added cannot drop a newer
// mark of that step.
func TestAnOlderMarkKeepsANewerOne(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	s.brokers = slices.DeleteFunc(s.brokers, func(b Broker) bool { return b.Channel != ChannelEmail })
	saveSelf(t, s, "ava", "Ava Sample", "CA")
	if _, err := s.SetMailbox("ava", fake.mailbox("ava@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	first := noticesOf(t, s, "ava")
	if kindsOf(first) != "drop_start" {
		t.Fatalf("before: %+v", first)
	}
	mailboxKey := noticeKey(TodoItem{Kind: TodoMailbox})
	newer := make(chan struct{})
	// Only the first mark waits here; the newer one goes straight on.
	var started atomic.Bool
	s.afterNoticeSnapshot = func() {
		if started.Swap(true) {
			return
		}
		func() {
			// The mailbox goes while this mark holds what it read; another
			// device tells the member about it.
			if err := s.DeleteMailbox("ava"); err != nil {
				t.Error(err)
			}
			go func() {
				defer close(newer)
				if err := s.MarkNoticesSeen("ava", []string{mailboxKey}); err != nil {
					t.Error(err)
				}
			}()
			select {
			case <-newer:
			case <-time.After(200 * time.Millisecond):
			}
		}()
	}
	markSeen(t, s, "ava", first...)
	<-newer
	if left := noticesOf(t, s, "ava"); len(left) != 0 {
		t.Fatalf("after both marks: %+v", left)
	}
}

// Every step that waits has a kind the contract names: the desktop words its
// notice from the kind alone, and a kind left out would be an empty line.
func TestEveryTodoHasAKindOfTheContract(t *testing.T) {
	contract, err := os.ReadFile("../../api/components/cloak.yaml")
	if err != nil {
		t.Fatal(err)
	}
	list := regexp.MustCompile(`kind: \{ type: string, enum: \[(mailbox, [^\]]*)\] \}`).FindSubmatch(contract)
	if list == nil {
		t.Fatal("the contract lists no kinds of notice")
	}
	want := strings.Split(string(list[1]), ", ")
	slices.Sort(want)

	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	saveSelf(t, s, "ava", "Ava Sample", "CA") // No mailbox, no DROP.
	dan, eve := saveSelf(t, s, "dan", "Dan Sample", "CA"), saveSelf(t, s, "eve", "Eve Sample", "CA")
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX") // No DROP, so brokers' forms.
	for _, who := range []string{"dan", "eve", "ben"} {
		if _, err := s.SetMailbox(who, fake.mailbox(who+"@mail.test", "")); err != nil {
			t.Fatal(err)
		}
	}

	put := func(profile *Profile, e Event) {
		t.Helper()
		e.By = "test"
		if _, _, err := s.record(profile.ID, e); err != nil {
			t.Fatal(err)
		}
	}
	due := clock.Now().Add(24 * time.Hour)
	put(dan, Event{Kind: EventDrop, Broker: dropCase, Note: DropStarted, Due: due})
	put(eve, Event{Kind: EventDrop, Broker: dropCase, Note: DropSubmitted, Due: due})
	var mail []string
	for _, b := range s.brokers {
		if b.Channel == ChannelEmail {
			mail = append(mail, b.ID)
		}
	}
	// One broker for each way a letter may end; Dan has what Ben has no broker left for.
	for i, end := range []Event{
		{}, // No answer by the deadline.
		{Kind: EventReply, Outcome: "verify_link"},
		{Kind: EventReply, Outcome: "needs_info"},
		{Kind: EventReply, Outcome: "rejected", To: StateBlocked},
		{Kind: EventReply, Outcome: "bounced", To: StateBlocked},
		{Kind: EventReply, Outcome: "bounced", To: StateBlocked, Note: "moved"},
		{Kind: EventReply, Reply: &Reply{ID: "r-1", NeedsReview: true}},
		{Kind: EventLetterSending},
	} {
		who, b := ben, s.broker(mail[i%len(mail)])
		if i >= len(mail) {
			who = dan
		}
		sent := Event{Kind: EventLetterSent, Broker: b.ID, To: StateSubmitted, Due: due,
			Letter: &Letter{MessageID: fmt.Sprintf("l%d@cloak.invalid", i), From: "ben@mail.test", To: b.Email, CC: b.CC}}
		switch {
		case end.Kind == EventLetterSending:
			sent.Kind = end.Kind
		case end.Note == "moved":
			sent.Letter.To = "old@broker.test"
		}
		put(who, sent)
		if end.Kind == EventReply {
			end.Broker = b.ID
			put(who, end)
		}
	}
	clock.Advance(48 * time.Hour)
	fake.down(true)
	for range readFailures {
		_ = s.PollMail(context.Background())
	}

	var got []string
	for _, account := range []string{"ava", "dan", "eve", "ben"} {
		items, err := s.Todo(account)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if !slices.Contains(want, item.Kind) {
				t.Errorf("%q is of kind %q, which the contract does not name", item.What, item.Kind)
			}
			got = append(got, item.Kind)
		}
	}
	slices.Sort(got)
	if got = slices.Compact(got); !slices.Equal(got, want) {
		t.Errorf("the kinds seen are %v, the contract's %v", got, want)
	}
}

// A mark that read what waits before the account was removed does not write
// the account's file back.
func TestAMarkDoesNotOutliveTheAccount(t *testing.T) {
	s, _ := newTestService(t, newFakeMail(t).transport())
	saveSelf(t, s, "ava", "Ava Sample", "CA")
	told := noticesOf(t, s, "ava")
	if len(told) == 0 {
		t.Fatal("nothing waits for Ava")
	}
	removed := make(chan error, 1)
	s.afterNoticeSnapshot = func() {
		go func() { removed <- s.RemoveAccount("ava") }()
		select {
		case err := <-removed:
			removed <- err
		case <-time.After(200 * time.Millisecond):
		}
	}
	markSeen(t, s, "ava", told...)
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.noticesPath("ava")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("what Ava was told is still kept: %v", err)
	}
}
