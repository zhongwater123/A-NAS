package cloak

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// inboxFixture is Ben with letters out to ZoomInfo and Whitepages, whose
// customer he also is, his son Dan with one to ZoomInfo from Ben's mailbox,
// and Ava with one to ZoomInfo.
type inboxFixture struct {
	t             *testing.T
	s             *Service
	fake          *fakeMail
	clock         *fakeClock
	ben, dan, ava *Profile
	n             int
}

func newInboxFixture(t *testing.T) *inboxFixture {
	t.Helper()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	f := &inboxFixture{t: t, s: s, fake: fake, clock: clock}
	f.ben = saveSelf(t, s, "ben", "Ben Sample", "TX")
	f.ava = saveSelf(t, s, "ava", "Ava Sample", "TX")
	for _, who := range []string{"ben", "ava"} {
		if _, err := s.SetMailbox(who, fake.mailbox(who+"@mail.test", "")); err != nil {
			t.Fatal(err)
		}
	}
	f.dan = fill(t, s, "ben", map[string]any{"who": "child", "name": "Dan Sample", "state": "TX"}, nil)
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"zoominfo", "whitepages"}}, nil)
	clock.Advance(time.Minute)
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": f.dan.ID, "brokers": []string{"zoominfo"}}, nil)
	confirm(t, s, "ava", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"zoominfo"}}, nil)
	clock.Advance(2 * 24 * time.Hour)
	return f
}

// mail delivers a message from a broker that passed DMARC, written at
// written, to who's inbox.
func (f *inboxFixture) mail(who, broker, subject, body string, written time.Time, extra ...string) {
	f.t.Helper()
	f.n++
	domain := f.s.broker(broker).Domains[0]
	headers := append([]string{
		header("Authentication-Results", fmt.Sprintf("mx.mail.test; dkim=pass header.d=%s; spf=pass smtp.mailfrom=%s; dmarc=pass header.from=%s", domain, domain, domain)),
		header("From", "news@"+domain), header("To", who+"@mail.test"), header("Subject", subject), dateHeader(written),
		messageIDHeader(fmt.Sprintf("m%d@%s", f.n, domain)),
	}, extra...)
	f.fake.deliver(f.t, who+"@mail.test", rawMail(headers, body), written)
}

func (f *inboxFixture) poll() {
	f.t.Helper()
	if err := f.s.PollMail(context.Background()); err != nil {
		f.t.Fatal(err)
	}
}

// kept counts the files kept as evidence for a profile.
func (f *inboxFixture) kept(profile string) int {
	entries, _ := os.ReadDir(filepath.Join(f.s.dir, "evidence", profile))
	return len(entries)
}

// Mail from a broker's domain that cites none of our letters is taken only
// when it was written after the letter and reads like an answer to a
// privacy request. The rest is not kept at all, not even as evidence.
func TestOnlyAnswersAreTakenFromABrokersDomain(t *testing.T) {
	f := newInboxFixture(t)
	now := f.clock.Now()
	keptBefore, ledgerBefore := f.kept(f.ben.ID), ledgerLength(t, f.s, "ben")
	// Ben is a ZoomInfo and Whitepages customer: their newsletters, bills
	// and account mail say nothing about a privacy request.
	f.mail("ben", "zoominfo", "Your December invoice", "Thank you for your payment. We have received your payment of $99.", now)
	f.mail("ben", "whitepages", "Confirm your email", "Click the link below to verify your email address for your new account.", now)
	f.mail("ben", "zoominfo", "Webinar: data that converts", "Your listing has been removed from the waitlist. See our Privacy Policy.", now)
	f.mail("ben", "whitepages", "We updated our notice", "Read about your privacy rights and how we use personal information.", now)
	// An answer, but written before the letter went out.
	f.mail("ben", "whitepages", "Your privacy request", "Your personal information has been deleted.", now.Add(-3*24*time.Hour))
	f.poll()
	if kept, length := f.kept(f.ben.ID), ledgerLength(t, f.s, "ben"); kept != keptBefore || length != ledgerBefore {
		t.Fatalf("unrelated mail was kept: %d → %d files, %d → %d events", keptBefore, kept, ledgerBefore, length)
	}
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateSubmitted, "")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateSubmitted, "")

	// Written after the letter and answering it: taken.
	f.mail("ben", "whitepages", "Your privacy request", "Your personal information has been deleted.", now)
	f.poll()
	expectCase(t, f.s, f.ben.ID, "whitepages", StateAwaitingProcessing, "deleted")
	if kept := f.kept(f.ben.ID); kept != keptBefore+1 {
		t.Fatalf("the answer was not kept: %d → %d files", keptBefore, kept)
	}
}

// Once a case has its last word its inbox is no longer read for it: more
// mail citing it is not taken for another letter to the same broker from
// the same mailbox either.
func TestASettledCaseStopsCollecting(t *testing.T) {
	f := newInboxFixture(t)
	now := f.clock.Now()
	benLetter := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted.", now, header("In-Reply-To", "<"+benLetter+">"))
	f.poll()
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")
	keptBefore, ledgerBefore := f.kept(f.ben.ID), ledgerLength(t, f.s, "ben")

	f.clock.Advance(time.Hour)
	later := f.clock.Now()
	// A follow-up on Ben's settled letter, cited or quoted: it is not
	// Dan's answer, though Dan's letter to ZoomInfo is still out.
	f.mail("ben", "zoominfo", "Re: privacy request", "We are unable to honor your request.", later, header("In-Reply-To", "<"+benLetter+">"))
	f.mail("ben", "zoominfo", "Your privacy request", "Your request has been declined.\n\nYour reference: <"+benLetter+">", later)
	f.poll()
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")
	expectCase(t, f.s, f.dan.ID, "zoominfo", StateSubmitted, "")
	if kept, length := f.kept(f.ben.ID), ledgerLength(t, f.s, "ben"); kept != keptBefore || length != ledgerBefore {
		t.Fatalf("a settled case kept collecting: %d → %d files, %d → %d events", keptBefore, kept, ledgerBefore, length)
	}
	if kept := f.kept(f.dan.ID); kept != 1 {
		t.Fatalf("Dan kept %d files, want only his letter", kept)
	}
}

// Which domain sent a reply is compared by the organization it belongs to,
// through the whole reading of an inbox: a broker writing from one of its
// subdomains and signing with another is believed; a sender under no
// organization is no broker's, and the provider's own DMARC failure has the
// person look even beside an aligned signature.
func TestRepliesAreComparedByOrganization(t *testing.T) {
	f := newInboxFixture(t)
	write := func(from, results string, extra ...string) {
		f.n++
		now := f.clock.Now()
		headers := append([]string{header("Authentication-Results", "mx.mail.test; "+results), header("From", from), header("To", "ben@mail.test"),
			header("Subject", "Your privacy request"), dateHeader(now), messageIDHeader(fmt.Sprintf("org%d@broker.test", f.n))}, extra...)
		f.fake.deliver(t, "ben@mail.test", rawMail(headers, "Your personal information has been deleted."), now)
		f.poll()
	}
	untouched := func(broker string, review int) {
		t.Helper()
		if c := caseOf(t, f.s, f.ben.ID, broker); c.State != StateSubmitted || c.Outcome != "" || len(c.Review) != review {
			t.Fatalf("%s: %+v, want an open case with %d replies to review", broker, c, review)
		}
	}
	kept := f.kept(f.ben.ID) + f.kept(f.dan.ID)
	write("privacy@com", "dkim=pass header.d=signer.com")
	untouched("whitepages", 0)
	untouched("zoominfo", 0)
	// Ben's mailbox has his son's letters too.
	if n := f.kept(f.ben.ID) + f.kept(f.dan.ID); n != kept {
		t.Fatalf("%d files kept of a message that belongs to no broker", n-kept)
	}
	thread := header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, "whitepages").MessageID+">")
	write("privacy@whitepages.com", "dkim=pass header.d=whitepages.com; dmarc=fail header.from=whitepages.com", thread)
	untouched("whitepages", 1)

	write("privacy@reply.whitepages.com", "dkim=pass header.d=em77.whitepages.com")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateAwaitingProcessing, "deleted")
}

// How far an inbox was read belongs to that inbox: another account's is read
// from the start, also when the change comes during a read; a new password
// or display name goes on where it was.
func TestAnotherInboxIsReadFromItsStart(t *testing.T) {
	f := newInboxFixture(t)
	for i := range 5 {
		f.mail("ben", "nuwber", "Newsletter", fmt.Sprintf("Issue %d.", i), f.clock.Now())
	}
	f.poll()
	read := f.s.readState("ben")
	if read.LastUID == 0 {
		t.Fatalf("nothing read: %+v", read)
	}
	m, err := f.s.mailbox("ben")
	if err != nil {
		t.Fatal(err)
	}
	same := *m
	same.DisplayName, same.Password = "Ben Sample", ""
	if _, err := f.s.SetMailbox("ben", same); err != nil {
		t.Fatal(err)
	}
	if got := f.s.readState("ben"); got != read {
		t.Fatalf("the same inbox starts again: %+v, was %+v", got, read)
	}

	// Ben moves to another account while the old one is being read. Its
	// inbox has the same UIDVALIDITY and fewer messages.
	moved := f.fake.mailbox("ben.new@mail.test", "")
	f.mail("ben", "whitepages", "Your privacy request", "Your request needs more time.", f.clock.Now(),
		header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, "whitepages").MessageID+">"))
	f.s.parse = func(raw []byte) (parsedReply, error) {
		if _, err := f.s.SetMailbox("ben", moved); err != nil {
			t.Error(err)
		}
		return parseReply(raw)
	}
	f.poll()
	f.s.parse = parseReply
	if got := f.s.readState("ben"); got != (inboxState{}) {
		t.Fatalf("the new inbox starts at %+v", got)
	}
	confirm(t, f.s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"nuwber"}}, nil)
	f.mail("ben.new", "nuwber", "Your privacy request", "Your personal information has been deleted.", f.clock.Now())
	f.poll()
	expectCase(t, f.s, f.ben.ID, "nuwber", StateAwaitingProcessing, "deleted")

	// The settings page changes it between two reads too.
	if _, err := f.s.SetMailbox("ben", *m); err != nil {
		t.Fatal(err)
	}
	if got := f.s.readState("ben"); got != (inboxState{}) {
		t.Fatalf("the old account again starts at %+v", got)
	}
}

func TestSettled(t *testing.T) {
	for _, tc := range []struct {
		c    Case
		want bool
	}{
		{Case{Outcome: "deleted"}, true},
		{Case{Outcome: "no_data"}, true},
		{Case{Outcome: "rejected", Appealed: true}, true},
		{Case{Outcome: "rejected"}, false},
		{Case{Outcome: "received"}, false},
		{Case{Outcome: "verify_link"}, false},
		{Case{Outcome: "bounced"}, false},
		{Case{}, false},
	} {
		if got := settled(&tc.c); got != tc.want {
			t.Errorf("settled(%+v) = %v", tc.c, got)
		}
	}
}

// Two replies about one letter read together are each judged by the case as
// the one before left it, as they would be in two reads.
func TestRepliesReadTogetherFollowOneAnother(t *testing.T) {
	const deleted = "Your personal information has been deleted."
	for name, second := range map[string]string{
		"receipt":      "We have received your request and will respond within 45 days.",
		"verification": "Please confirm your request by clicking the link below to verify your privacy request.",
		"refusal":      "We are unable to honor your request.",
	} {
		t.Run(name, func(t *testing.T) {
			f := newInboxFixture(t)
			now := f.clock.Now()
			cite := header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID+">")
			kept := f.kept(f.ben.ID)
			f.mail("ben", "zoominfo", "Re: privacy request", deleted, now, cite)
			f.mail("ben", "zoominfo", "Re: privacy request", second, now, cite)
			f.mail("ben", "whitepages", "Your privacy request", deleted, now)
			f.poll()
			expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")
			expectCase(t, f.s, f.ben.ID, "whitepages", StateAwaitingProcessing, "deleted")
			expectCase(t, f.s, f.dan.ID, "zoominfo", StateSubmitted, "")
			if got := f.kept(f.ben.ID); got != kept+2 {
				t.Fatalf("%d replies kept, want 2", got-kept)
			}
		})
	}
}

// A message that makes a mail library panic is left out: the replies after
// it are read, it is not read again, and the log says nothing of its words.
func TestAMessageThatPanicsIsSkipped(t *testing.T) {
	f := newInboxFixture(t)
	var log bytes.Buffer
	f.s.logger = slog.New(slog.NewTextHandler(&log, nil))
	reads := 0
	f.s.parse = func(raw []byte) (parsedReply, error) {
		if bytes.Contains(raw, []byte("poison")) {
			reads++
			panic("cannot read: " + string(raw))
		}
		return parseReply(raw)
	}
	now := f.clock.Now()
	f.mail("ben", "whitepages", "Your privacy request", "poison: your personal information has been deleted.", now)
	f.mail("ben", "zoominfo", "Your privacy request", "Your personal information has been deleted.", now,
		header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID+">"))
	f.poll()
	f.poll()
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateSubmitted, "")
	if reads != 1 {
		t.Errorf("the message was read %d times", reads)
	}
	if said := log.String(); !strings.Contains(said, "ben") || strings.Contains(said, "poison") {
		t.Errorf("log = %s", said)
	}
}
