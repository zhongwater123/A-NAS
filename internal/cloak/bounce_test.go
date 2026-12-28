package cloak

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// bounce delivers a delivery failure quoting a profile's letter to broker.
func (f *inboxFixture) bounce(profile, broker string) {
	f.t.Helper()
	f.n++
	c := caseOf(f.t, f.s, profile, broker)
	f.fake.deliver(f.t, "ben@mail.test", rawMail([]string{
		header("From", "Mail Delivery Subsystem <mailer-daemon@mail.test>"), header("To", "ben@mail.test"),
		header("Subject", "Undelivered Mail Returned to Sender"), dateHeader(f.clock.Now()), messageIDHeader(fmt.Sprintf("bounce%d@mail.test", f.n)),
	}, "Delivery to "+f.s.broker(broker).Email+" failed: user unknown.\n\n--- Original message ---\nMessage-ID: <"+c.MessageID+">"), f.clock.Now())
	f.poll()
	expectCase(f.t, f.s, profile, broker, StateBlocked, "bounced")
}

// A letter that bounced is not the broker's last word: an answer from
// another of its addresses, verified or judged by the member, still counts.
func TestABouncedBrokerCanStillAnswer(t *testing.T) {
	f := newInboxFixture(t)
	f.bounce(f.ben.ID, "zoominfo")
	f.bounce(f.dan.ID, "zoominfo")

	// A verified answer to Ben's letter.
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted.", f.clock.Now(),
		header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID+">"))
	f.poll()
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")

	// An answer to Dan's that failed DMARC: Ben looks and says what it is.
	f.n++
	f.fake.deliver(t, "ben@mail.test", rawMail([]string{
		header("Authentication-Results", "mx.mail.test; spf=softfail smtp.mailfrom=zoominfo.com; dkim=none; dmarc=fail header.from=zoominfo.com"),
		header("From", "privacy@zoominfo.com"), header("To", "ben@mail.test"), header("Subject", "Re: privacy request"),
		dateHeader(f.clock.Now()), messageIDHeader("late@zoominfo.com"), header("In-Reply-To", "<"+caseOf(t, f.s, f.dan.ID, "zoominfo").MessageID+">"),
	}, "We could not find any personal information about this person."), f.clock.Now())
	f.poll()
	c := caseOf(t, f.s, f.dan.ID, "zoominfo")
	if c.State != StateBlocked || len(c.Review) != 1 {
		t.Fatalf("Dan's case = %+v", c)
	}
	confirm(t, f.s, "ben", ToolReviewReply, map[string]any{"profile": f.dan.ID, "reply": c.Review[0], "verdict": "no_data"}, nil)
	expectCase(t, f.s, f.dan.ID, "zoominfo", StateAwaitingProcessing, "no_data")
}

// A bounced letter goes again once the broker's address on the list has
// changed, and not to the same address.
func TestABouncedLetterGoesAgainWhenTheAddressChanges(t *testing.T) {
	f := newInboxFixture(t)
	f.bounce(f.ben.ID, "zoominfo")
	first := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	send := map[string]any{"profile": "self", "brokers": []string{"zoominfo"}}
	refused(t, f.s, "ben", ToolSendLetters, send, "同一个地址")
	if items, _ := f.s.Todo("ben"); !strings.Contains(todoText(items), "名单换了它的地址才能重寄") {
		t.Fatalf("todo: %s", todoText(items))
	}
	// Other cases are still sent once only.
	refused(t, f.s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"whitepages"}}, "不重发")

	i := slices.IndexFunc(f.s.brokers, func(b Broker) bool { return b.ID == "zoominfo" })
	f.s.brokers[i].Email = "privacy-requests@zoominfo.com"
	if items, _ := f.s.Todo("ben"); !strings.Contains(todoText(items), "名单上已经换了新地址（privacy-requests@zoominfo.com）") {
		t.Fatalf("todo: %s", todoText(items))
	}
	// It is a step of its own: told again, though the bounce was told.
	if kinds := kindsOf(noticesOf(t, f.s, "ben")); !strings.Contains(kinds, TodoResend) || strings.Contains(kinds, TodoBounced) {
		t.Fatalf("the desktop tells %s", kinds)
	}
	// Two cards for it, both approved: only the first goes.
	ctx, raw := context.Background(), mustJSON(t, send)
	for range 2 {
		card, err := f.s.Prepare(ctx, "ben", ToolSendLetters, raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.Decide("ben", card.ID, Approve); err != nil {
			t.Fatal(err)
		}
	}
	if result := f.s.Apply(ctx, "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "已发出 1 封") {
		t.Fatalf("first: %s", result)
	}
	if result := f.s.Apply(ctx, "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "已经发过") {
		t.Fatalf("second: %s", result)
	}
	c := caseOf(t, f.s, f.ben.ID, "zoominfo")
	if c.State != StateSubmitted || c.Outcome != "" || c.MessageID == first {
		t.Fatalf("after sending again: %+v", c)
	}
	events, err := f.s.Events("ben", f.ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	if last := sentLetter(events, c.MessageID); last == nil || last.To != "privacy-requests@zoominfo.com" {
		t.Fatalf("the letter went to %+v", last)
	}
	// Bounced again at the new address, it waits for the next change.
	f.bounce(f.ben.ID, "zoominfo")
	refused(t, f.s, "ben", ToolSendLetters, send, "同一个地址")
}
