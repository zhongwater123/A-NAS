package cloak

import (
	"context"
	"strings"
	"testing"
	"time"
)

// A reply in the letter's thread that the provider found failing DMARC
// waits for the person, however sure it sounds: a forged "deleted" would
// have the family believe the listing is gone. The same reply with no DMARC
// verdict is taken as the broker's.
func TestThreadedReplyFailingDMARCIsReviewed(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "")); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "beenverified"}}, nil)
	deleted := func(broker, results string, n int) []byte {
		headers := []string{header("From", "Privacy <privacy@"+broker+".com>"), header("To", "ben@mail.test"),
			header("Subject", "Re: Consumer privacy request"), dateHeader(clock.Now()), messageIDHeader("deleted" + strings.Repeat("x", n) + "@" + broker + ".com"),
			header("In-Reply-To", "<"+caseOf(t, s, ben.ID, broker).MessageID+">")}
		if results != "" {
			headers = append([]string{header("Authentication-Results", "mx.mail.test; "+results)}, headers...)
		}
		return rawMail(headers, "Your personal information has been deleted.")
	}
	clock.Advance(2 * 24 * time.Hour)
	fake.deliver(t, "ben@mail.test", deleted("truthfinder", "spf=softfail smtp.mailfrom=truthfinder.com; dkim=none; dmarc=fail header.from=truthfinder.com", 1), clock.Now())
	fake.deliver(t, "ben@mail.test", deleted("beenverified", "dmarc=none header.from=beenverified.com", 2), clock.Now())
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	expectCase(t, s, ben.ID, "truthfinder", StateSubmitted, "")
	pending := pendingOf(t, s, "ben", "truthfinder")
	if len(pending) != 1 || !strings.Contains(pending[0].Why, "DMARC 没有通过") || !strings.Contains(pending[0].Why, "Message-ID") {
		t.Fatalf("the forged deletion is not waiting for Ben: %+v", pending)
	}
	expectCase(t, s, ben.ID, "beenverified", StateAwaitingProcessing, "deleted")
}
