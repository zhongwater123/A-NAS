package cloak

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// Brokers that take no email get no letter: the person is sent to their
// page, and the cloak keeps them on its to-do list until a case starts.
func TestBrokersWithoutEmailAreTasks(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	var email, others []string
	for _, b := range s.brokers {
		if b.Channel == ChannelEmail {
			email = append(email, b.ID)
		} else {
			others = append(others, b.ID)
		}
	}
	if len(email) == 0 || len(others) == 0 {
		t.Fatalf("the list should have both kinds: email %v, others %v", email, others)
	}

	status, err := s.Status("ben", "")
	if err != nil {
		t.Fatal(err)
	}
	ps := status.Profiles[0]
	if !slices.Equal(ps.Unsent, email) {
		t.Fatalf("unsent = %v, want only the email brokers %v", ps.Unsent, email)
	}
	var tasks []string
	for _, task := range ps.Tasks {
		tasks = append(tasks, task.Broker)
		if task.State != StateHumanTask || !strings.HasPrefix(task.URL, "https://") || task.Channel == ChannelEmail {
			t.Fatalf("task = %+v", task)
		}
	}
	if !slices.Equal(tasks, others) {
		t.Fatalf("tasks = %v, want %v", tasks, others)
	}
	todo, err := s.Todo("ben")
	if err != nil {
		t.Fatal(err)
	}
	links := map[string]TodoItem{}
	for _, item := range todo {
		if item.URL != "" {
			links[item.Broker] = item
		}
	}
	for _, task := range ps.Tasks {
		item, ok := links[task.Broker]
		if !ok || item.URL != task.URL || item.Profile != ben.ID || !strings.Contains(item.What, task.URL) ||
			!strings.Contains(item.Member, task.BrokerName) {
			t.Fatalf("todo for %s = %+v", task.Broker, item)
		}
	}
	if !strings.Contains(links["lexisnexis"].Member, "社保号") {
		t.Fatalf("LexisNexis should warn what it may ask for: %+v", links["lexisnexis"])
	}

	// A case already under way (say, a letter from before the broker stopped
	// taking email) is followed in the ledger, not listed again as a task.
	if _, _, err := s.record(ben.ID, Event{Kind: EventLetterSent, By: "ben", Broker: others[0], To: StateSubmitted,
		Letter: &Letter{Broker: others[0], From: "ben@mail.test", MessageID: "old.cloak@mail.test"}}); err != nil {
		t.Fatal(err)
	}
	if status, _ := s.Status("ben", ""); slices.ContainsFunc(status.Profiles[0].Tasks, func(task BrokerTask) bool { return task.Broker == others[0] }) ||
		len(status.Profiles[0].Tasks) != len(others)-1 {
		t.Fatalf("tasks with %s under way = %v", others[0], status.Profiles[0].Tasks)
	}

	refused(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{email[0], others[0]}}, "不收邮件")
	if fake.sentCount() != 0 {
		t.Fatal("a letter went out from a refused card")
	}

	// A Californian goes through DROP, which covers them all; a withdrawn
	// consent ends every reminder.
	saveSelf(t, s, "ava", "Ava Sample", "CA")
	if status, _ := s.Status("ava", ""); len(status.Profiles[0].Tasks) != 0 {
		t.Fatalf("Californian tasks = %v", status.Profiles[0].Tasks)
	}
	confirm(t, s, "ben", ToolWithdrawConsent, map[string]any{"profile": "self"}, nil)
	if status, _ := s.Status("ben", ""); len(status.Profiles[0].Tasks) != 0 {
		t.Fatalf("tasks after withdrawal = %v", status.Profiles[0].Tasks)
	}
	if todo, _ := s.Todo("ben"); slices.ContainsFunc(todo, func(item TodoItem) bool { return item.URL != "" }) {
		t.Fatalf("todo after withdrawal = %v", todo)
	}
}

// A letter to a broker with a second address shows the copy on its card and
// goes to both.
func TestLetterCopiesTheSecondAddress(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	b := s.broker("intelius")
	if b == nil || b.CC == "" || b.Channel != ChannelEmail {
		t.Fatalf("intelius = %+v", b)
	}
	card, _ := confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"intelius", "truthfinder"}}, nil)
	if !strings.Contains(card.Items[0].Label, b.CC) || !strings.Contains(card.Items[0].Text, "抄送："+b.CC) {
		t.Fatalf("card item = %+v", card.Items[0])
	}
	if strings.Contains(card.Items[1].Label, "抄送") {
		t.Fatalf("a letter without a copy shows one: %+v", card.Items[1])
	}
	to, cc := fake.sentTo(b.Email), fake.sentTo(b.CC)
	if len(to) != 1 || len(cc) != 1 || !strings.Contains(string(to[0].Data), "Cc: <"+b.CC+">") {
		t.Fatalf("to %d, cc %d: %q", len(to), len(cc), to)
	}
	if other := fake.sentTo("privacy@truthfinder.com"); len(other) != 1 || len(other[0].To) != 1 ||
		strings.Contains(string(other[0].Data), "Cc:") {
		t.Fatalf("truthfinder letter = %+v", other)
	}

	// A copy the server will not take does not hold back the letter.
	w := s.broker("whitepages")
	fake.refuse = map[string]bool{w.CC: true}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"whitepages"}}, nil)
	if got := fake.sentTo(w.Email); len(got) != 1 || len(got[0].To) != 1 {
		t.Fatalf("whitepages letter = %+v", got)
	}
	expectCase(t, s, ben.ID, "whitepages", StateSubmitted, "")
}

// A list whose channels do not add up is refused when it loads.
func TestBrokerChannelsMustAddUp(t *testing.T) {
	good := Broker{ID: "a", Channel: ChannelEmail, Email: "privacy@a.test"}
	if err := checkBrokers([]Broker{good, {ID: "b", Channel: ChannelForm, RequestURL: "https://b.test/optout"},
		{ID: "c", Channel: ChannelPhone}}); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Broker{
		{ID: "x", Channel: ChannelEmail},
		{ID: "x", Channel: ChannelEmail, Email: "privacy@x.test", CC: "not an address"},
		{ID: "x", Channel: ChannelForm, RequestURL: "http://x.test/optout"},
		{ID: "x", Channel: ChannelPortal},
		{ID: "x", Channel: "fax", Email: "privacy@x.test"},
		{ID: "x", Email: "privacy@x.test"},
	} {
		if err := checkBrokers([]Broker{good, bad}); err == nil {
			t.Errorf("%+v passed", bad)
		}
	}
}

// A bounce from the copy's address alone leaves the case where it is: the
// letter reached the broker. One from the letter's own address is a bounce,
// and one that does not say which address failed is for the person to look.
func TestCopyBouncingLeavesTheLetter(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"intelius", "whitepages"}}, nil)
	n := 0
	bounce := func(broker, report, text string) {
		n++
		c := caseOf(t, s, ben.ID, broker)
		parts := []string{"From: Mail Delivery Subsystem <mailer-daemon@mail.test>", "To: ben@mail.test",
			"Subject: Undelivered Mail Returned to Sender", fmt.Sprintf("Message-ID: <bounce%d@mail.test>", n),
			"Date: " + clock.Now().Format("Mon, 02 Jan 2006 15:04:05 -0700"),
			`Content-Type: multipart/report; report-type=delivery-status; boundary="b"`, "",
			"--b", "Content-Type: text/plain", "", text}
		if report != "" {
			parts = append(parts, "--b", "Content-Type: message/delivery-status", "", "Reporting-MTA: dns; mail.test", "", report)
		}
		parts = append(parts, "--b", "Content-Type: text/rfc822-headers", "", "Message-ID: <"+c.MessageID+">", "--b--")
		fake.deliver(t, "ben@mail.test", mime(parts...), clock.Now())
		if err := s.PollMail(ctx); err != nil {
			t.Fatal(err)
		}
	}
	intelius, whitepages := s.broker("intelius"), s.broker("whitepages")

	// The report names the copy alone, among a delayed letter's own address.
	bounce("intelius", "Final-Recipient: rfc822; "+intelius.Email+"\nAction: delayed\n\nFinal-Recipient: rfc822; <"+intelius.CC+">\nAction: failed\nStatus: 5.1.1",
		"Your message could not be delivered to one or more recipients.")
	if c := caseOf(t, s, ben.ID, "intelius"); c.State != StateSubmitted || c.Outcome != "" || len(c.Review) != 0 {
		t.Fatalf("after the copy bounced: %+v", c)
	}
	// No report, and the text names neither address: the person looks.
	bounce("whitepages", "", "Your message could not be delivered.")
	if c := caseOf(t, s, ben.ID, "whitepages"); c.State != StateSubmitted || len(c.Review) != 1 {
		t.Fatalf("after an unclear bounce: %+v", c)
	}
	// No report, and the text names the letter's own address: bounced.
	bounce("whitepages", "", "Delivery to "+whitepages.Email+" failed: user unknown.")
	expectCase(t, s, ben.ID, "whitepages", StateBlocked, "bounced")
	// The report names the letter's own address too: bounced.
	clock.Advance(time.Hour)
	bounce("intelius", "Final-Recipient: rfc822; "+intelius.Email+"\nAction: failed\n\nFinal-Recipient: rfc822; "+intelius.CC+"\nAction: failed",
		"Your message could not be delivered.")
	expectCase(t, s, ben.ID, "intelius", StateBlocked, "bounced")
}

func TestFailedRecipientsReadTheReport(t *testing.T) {
	report := "Reporting-MTA: dns; mail.test\r\n\r\nFinal-Recipient: rfc822; <A@X.test>\r\nAction: failed\r\n\r\n" +
		"Original-Recipient: rfc822; c@x.test\r\nFinal-Recipient: RFC822; b@x.test\r\nAction: delivered\r\n\r\nFinal-Recipient: rfc822; d@x.test\r\n"
	if got := failedRecipients(report); !slices.Equal(got, []string{"a@x.test", "d@x.test"}) {
		t.Fatalf("failed = %v", got)
	}
}
