package cloak

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const ourLetter = "1f2e3d4c5b6a.cloak@mail.test"

func parse(t *testing.T, raw []byte) parsedReply {
	t.Helper()
	p, err := parseReply(raw)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestVerifyReply(t *testing.T) {
	at := time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)
	sent := map[string]bool{ourLetter: true}
	base := []string{header("From", "Privacy Team <privacy@beenverified.com>"), header("To", "ben@mail.test"),
		header("Subject", "Your request"), dateHeader(at), messageIDHeader("x1@beenverified.com")}
	with := func(top ...string) []byte { return rawMail(append(top, base...), "Your information has been deleted.") }
	for _, tc := range []struct {
		name    string
		raw     []byte
		trusted string
		ok      bool
		// reason is what the assistant is told, when the person must look.
		reason string
	}{
		{"dmarc pass", with(header("Authentication-Results", "mx.mail.test; dkim=pass header.d=beenverified.com; spf=pass smtp.mailfrom=beenverified.com; dmarc=pass header.from=beenverified.com")), "mx.mail.test", true, ""},
		{"aligned dkim without dmarc", with(header("Authentication-Results", "mx.mail.test; dkim=pass header.d=mail.beenverified.com")), "mx.mail.test", true, ""},
		{"dkim for another domain", with(header("Authentication-Results", "mx.mail.test; dkim=pass header.d=bulkmailer.example; dmarc=fail header.from=beenverified.com")), "mx.mail.test", false, ReasonDMARCFail},
		{"dmarc fail", with(header("Authentication-Results", "mx.mail.test; spf=fail smtp.mailfrom=beenverified.com; dmarc=fail header.from=beenverified.com")), "", false, ReasonDMARCFail},
		{"dmarc fail after an aligned dkim", with(header("Authentication-Results", "mx.mail.test; dkim=pass header.d=beenverified.com; dmarc=fail header.from=beenverified.com")), "mx.mail.test", false, ReasonDMARCFail},
		{"dmarc fail before an aligned dkim", with(header("Authentication-Results", "mx.mail.test; dmarc=fail header.from=beenverified.com; dkim=pass header.d=beenverified.com")), "mx.mail.test", false, ReasonDMARCFail},
		{"no results", with(), "", false, ReasonNoAuth},
		{"a fail with no dmarc", with(header("Authentication-Results", "mx.mail.test; dkim=fail header.d=beenverified.com; spf=fail smtp.mailfrom=beenverified.com")), "mx.mail.test", false, ReasonNoAuth},
		{"unreadable results", with(header("Authentication-Results", "mx.mail.test; dkim")), "mx.mail.test", false, ReasonNoAuth},
		// The sender wrote a passing header of its own below the receiving server's.
		{"forged lower header", with(header("Authentication-Results", "mx.mail.test; dmarc=fail header.from=beenverified.com"),
			header("Authentication-Results", "mx.mail.test; dmarc=pass header.from=beenverified.com")), "mx.mail.test", false, ReasonDMARCFail},
		{"someone else's server", with(header("Authentication-Results", "evil.example; dmarc=pass header.from=beenverified.com")), "mx.mail.test", false, ReasonNotProvider},
		// Without a trusted name the top header may be the sender's own.
		{"a pass when none is trusted", with(header("Authentication-Results", "mx.other.test; dmarc=pass header.from=beenverified.com")), "", false, ReasonUnbelievedResult},
		{"aligned dkim when none is trusted", with(header("Authentication-Results", "mx.other.test; dkim=pass header.d=beenverified.com")), "", false, ReasonUnbelievedResult},
		{"a pass in our thread when none is trusted", with(header("Authentication-Results", "mx.other.test; dmarc=pass header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "", true, ""},
		{"answers our letter", with(header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", true, ""},
		// The provider's DMARC verdict comes before the quoted Message-ID: a fail
		// is reviewed even in the letter's thread, and only without a verdict does
		// the thread show the reply is the broker's.
		{"dmarc fail in our thread", with(header("Authentication-Results", "mx.mail.test; spf=softfail smtp.mailfrom=beenverified.com; dkim=none; dmarc=fail header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", false, ReasonDMARCFail},
		{"dmarc fail quoting our letter", with(header("Authentication-Results", "mx.mail.test; dmarc=fail header.from=beenverified.com"),
			header("References", "<other@mail.test> <"+ourLetter+">")), "", false, ReasonDMARCFail},
		{"dmarc none in our thread", with(header("Authentication-Results", "mx.mail.test; spf=pass smtp.mailfrom=zendesk.example; dmarc=none header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", true, ""},
		{"dmarc temperror in our thread", with(header("Authentication-Results", "mx.mail.test; dmarc=temperror header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", true, ""},
		{"dmarc pass in our thread", with(header("Authentication-Results", "mx.mail.test; dmarc=pass header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", true, ""},
		// A fail from a server that is not the provider is no verdict of the provider's.
		{"another server's fail in our thread", with(header("Authentication-Results", "evil.example; dmarc=fail header.from=beenverified.com"),
			header("In-Reply-To", "<"+ourLetter+">")), "mx.mail.test", true, ""},
		{"references another letter", with(header("References", "<other@mail.test>")), "mx.mail.test", false, ReasonNoAuth},
	} {
		ok, why, reason := verify(parse(t, tc.raw), sent, tc.trusted)
		if ok != tc.ok {
			t.Errorf("%s: verified %v (%s), want %v", tc.name, ok, why, tc.ok)
		}
		if reason != tc.reason {
			t.Errorf("%s: reason %q, want %q", tc.name, reason, tc.reason)
		}
		if why == "" {
			t.Errorf("%s: no reason given", tc.name)
		}
	}
}

func TestBounceQuotingLetterIsVerified(t *testing.T) {
	raw := rawMail([]string{header("From", "Mail Delivery Subsystem <mailer-daemon@mail.test>"), header("To", "ben@mail.test"),
		header("Subject", "Delivery Status Notification (Failure)"), dateHeader(time.Now())},
		"Your message wasn't delivered to legal@whitepages.com because the address couldn't be found.\n\n"+
			"----- Original message -----\nMessage-ID: <"+ourLetter+">\nSubject: Consumer privacy request")
	p := parse(t, raw)
	if ok, why, _ := verify(p, map[string]bool{ourLetter: true}, "mx.mail.test"); !ok {
		t.Fatalf("bounce quoting our Message-ID not verified: %s", why)
	}
	if kind := classify(p); kind != ReplyBounced {
		t.Fatalf("bounce classified %s", kind)
	}
}

func TestClassifyReply(t *testing.T) {
	for _, tc := range []struct{ subject, body, want string }{
		{"Re: Consumer privacy request", "We have deleted your personal information from our systems.", ReplyDeleted},
		{"Request complete", "Your opt-out request has been processed and your records have been suppressed.", ReplyDeleted},
		{"Your request", "We were unable to find any records matching the information you provided.", ReplyNoData},
		{"Action required", "Please click the link below to verify your email address and confirm the request.", ReplyVerification},
		{"Your request", "To proceed, please provide additional information so we can locate your record.", ReplyNeedsInfo},
		{"Your request", "We cannot process requests sent by email. Please use our web form.", ReplyNeedsInfo},
		{"Your request", "We are unable to honor your request because the data is exempt.", ReplyRejected},
		{"Automatic reply", "This is an automated response. We have received your request; ticket number 48213.", ReplyReceived},
		{"Hello", "Thanks for writing.", ReplyUnknown},
		{"Undeliverable: Consumer privacy request", "", ReplyBounced},
	} {
		raw := rawMail([]string{header("From", "privacy@broker.example"), header("Subject", tc.subject)}, tc.body)
		if got := classify(parse(t, raw)); got != tc.want {
			t.Errorf("%q / %q = %s, want %s", tc.subject, tc.body, got, tc.want)
		}
	}
}

// A receipt also says what would follow, and a rule that holds for everyone:
// only a sentence that states a result as done is a conclusion, and one that
// may be either is for the person.
func TestAReceiptIsNoConclusion(t *testing.T) {
	const received = "We have received your request. "
	for _, tc := range []struct {
		body, want string
		unsure     bool
	}{
		// What would follow, in a receipt.
		{received + "We will notify you once your personal information has been deleted.", ReplyReceived, false},
		{"We have received your deletion request (ticket # 4411) and will email you when your records have been removed.", ReplyReceived, false},
		{"We've received your request. You will receive a confirmation once your deletion request has been processed.", ReplyReceived, false},
		{"We’ve received your request. You’ll hear from us as soon as your records have been removed.", ReplyReceived, false},
		{received + "If we find no information about you, we will let you know within 45 days.", ReplyReceived, false},
		{received + "If your request is denied, you may appeal.", ReplyReceived, false},
		{received + "Some public records are exempt from deletion.", ReplyReceived, false},
		{received + "We will write to you once\nyour personal information\nhas been deleted.", ReplyReceived, false},
		// The same without a receipt says nothing yet.
		{"We will notify you once your personal information has been deleted.", ReplyUnknown, false},
		// A result beside a receipt, or in doubt by its own sentence.
		{received + "We will notify you once the records held by\nExample Holdings, Inc. have been removed.", ReplyDeleted, true},
		{received + "Your personal information has been deleted.", ReplyDeleted, true},
		{received + "We did not find any records about you.", ReplyNoData, true},
		{received + "We are unable to honor your request.", ReplyRejected, true},
		{received + "Some of your records are exempt from deletion.", ReplyRejected, true},
		{"This email will serve as confirmation that your information has been deleted.", ReplyDeleted, true},
		{"If you are the person named above, your information has been deleted.", ReplyDeleted, true},
		{"Your information has been deleted unless the law has us keep it.", ReplyDeleted, true},
		{"Your personal information has been deleted. Some of your records are exempt from deletion.", ReplyDeleted, true},
		{"We are unable to comply with your request in part. The rest of your data has been deleted.", ReplyRejected, true},
		// Results, however they are put.
		{"After reviewing your request, we have deleted your personal information.", ReplyDeleted, false},
		{"As of May 5, 2027 your records have been removed and will no longer appear in our search results.", ReplyDeleted, false},
		{"Your opt-out request has been completed. If you have any questions, please reply to this email. Your ticket number is 4411.", ReplyDeleted, false},
		{"Your information has been deleted; if you have questions, write to us.", ReplyDeleted, false},
		{"When we searched our systems, we did not find any records matching your details.", ReplyNoData, false},
		{"We have no personal information about you. We may keep this email for our records.", ReplyNoData, false},
		{"Your request was denied because we could not match it to a consumer. You may appeal within 45 days.", ReplyRejected, false},
		{"Your information is exempt from deletion under the Gramm-Leach-Bliley Act.", ReplyRejected, false},
	} {
		kind, unsure := readReply(parse(t, rawMail([]string{header("From", "privacy@broker.test"), header("Subject", "Re: Consumer privacy request")}, tc.body)))
		if kind != tc.want || unsure != tc.unsure {
			t.Errorf("%q = %s, unsure %v; want %s, %v", tc.body, kind, unsure, tc.want, tc.unsure)
		}
	}
}

func TestParseHTMLReply(t *testing.T) {
	raw := []byte("From: privacy@truthfinder.com\r\nSubject: Update\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
		"<html><style>p{color:red}</style><body><p>Your data has <b>been deleted</b>.</p><script>alert(1)</script></body></html>\r\n")
	p := parse(t, raw)
	if strings.Contains(p.text, "color") || strings.Contains(p.text, "alert") || !strings.Contains(p.text, "been deleted") {
		t.Fatalf("html text = %q", p.text)
	}
	if classify(p) != ReplyDeleted || p.fromDomain != "truthfinder.com" {
		t.Fatalf("html reply: %s from %s", classify(p), p.fromDomain)
	}
}

func TestAligned(t *testing.T) {
	for _, tc := range []struct {
		signer, from string
		ok           bool
	}{
		{"beenverified.com", "beenverified.com", true},
		{"mail.beenverified.com", "beenverified.com", true},
		{"beenverified.com", "privacy.beenverified.com", true},
		// Two names under one organization, as a mail system and its sender.
		{"em123.beenverified.com", "privacy.beenverified.com", true},
		{"BeenVerified.com.", "beenverified.com", true},
		{"privacy.broker.co.uk", "broker.co.uk", true},
		{"notbeenverified.com", "beenverified.com", false},
		{"", "beenverified.com", false},
		{"", "", false},
		// A public suffix belongs to no organization.
		{"evil.com", "com", false},
		{"intelius.com", "com", false},
		{"com", "com", false},
		{"evil.co.uk", "co.uk", false},
		{"evil.co.uk", "broker.co.uk", false},
	} {
		if got := aligned(tc.signer, tc.from); got != tc.ok {
			t.Errorf("aligned(%q, %q) = %v", tc.signer, tc.from, got)
		}
	}
}

// A sender is a broker's when its domain is one on the list or under it.
func TestWithin(t *testing.T) {
	for _, tc := range []struct {
		sender, domain string
		ok             bool
	}{
		{"mtalley.zendesk.com", "mtalley.zendesk.com", true},
		{"mail.Intelius.com", "intelius.com", true},
		{"notintelius.com", "intelius.com", false},
		{"com", "intelius.com", false},
		{"zendesk.com", "mtalley.zendesk.com", false},
		{"other.zendesk.com", "mtalley.zendesk.com", false},
		{"", "intelius.com", false},
		{"intelius.com", "", false},
	} {
		if got := within(tc.sender, tc.domain); got != tc.ok {
			t.Errorf("within(%q, %q) = %v", tc.sender, tc.domain, got)
		}
	}
}

// A broker's answer may attach a PDF, and a provider's bounce attaches its
// report and the returned letter: the reader reads the text, skips the PDF,
// and still finds the letter's Message-ID in the bounce.
func TestReplyWithAttachments(t *testing.T) {
	answer := mime("From: TruthFinder Privacy <privacy@truthfinder.com>", "Subject: Re: Consumer privacy request",
		"In-Reply-To: <"+ourLetter+">", `Content-Type: multipart/mixed; boundary="b1"`, "",
		"--b1", "Content-Type: text/plain; charset=utf-8", "", "Your personal information has been deleted. Our answer is attached.",
		"--b1", "Content-Type: application/pdf", `Content-Disposition: attachment; filename="answer.pdf"`, "Content-Transfer-Encoding: base64", "",
		"JVBERi0xLjQKJSBzYW1wbGUK", "--b1--")
	p := parse(t, answer)
	if kind := classify(p); kind != ReplyDeleted || strings.Contains(p.text, "PDF") {
		t.Fatalf("answer with a PDF: %s, text %q", kind, p.text)
	}
	bounce := mime("From: Mail Delivery Subsystem <mailer-daemon@mail.test>", "Subject: Undelivered Mail Returned to Sender",
		`Content-Type: multipart/report; report-type=delivery-status; boundary="b2"`, "",
		"--b2", "Content-Type: text/plain", "", "Your message could not be delivered.",
		"--b2", "Content-Type: message/delivery-status", "", "Reporting-MTA: dns; mail.test", "",
		"Final-Recipient: rfc822; support@nuwber.com", "Action: failed", "Status: 5.1.1",
		"--b2", "Content-Type: message/rfc822", "", "Message-ID: <"+ourLetter+">", "Subject: Consumer privacy request", "", "To Nuwber Inc",
		"--b2--")
	p = parse(t, bounce)
	if ok, why, _ := verify(p, map[string]bool{ourLetter: true}, "mx.mail.test"); !ok || classify(p) != ReplyBounced {
		t.Fatalf("bounce with the letter attached: verified %v (%s), %s", ok, why, classify(p))
	}
}

// mime joins a raw MIME message's lines.
func mime(lines ...string) []byte {
	return []byte("MIME-Version: 1.0\r\n" + strings.Join(lines, "\r\n") + "\r\n")
}

// A broker that acknowledges first may still ask for verification: the
// receipt leaves the case where it was, and so does a receipt the person
// confirms on review.
func TestReceiptLeavesTheCaseOpen(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "whitepages"}}, nil)
	clock.Advance(24 * time.Hour)
	cases, err := s.cases(ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	reply := func(n int, from, inReplyTo, body string) {
		headers := []string{header("From", from), header("To", "ben@mail.test"), header("Subject", "Re: Consumer privacy request"),
			dateHeader(clock.Now()), messageIDHeader(fmt.Sprintf("receipt%d@broker.test", n))}
		if inReplyTo != "" {
			headers = append(headers, header("In-Reply-To", "<"+inReplyTo+">"))
		}
		fake.deliver(t, "ben@mail.test", rawMail(headers, body), clock.Now())
		if err := s.PollMail(ctx); err != nil {
			t.Fatal(err)
		}
	}
	reply(1, "privacy@truthfinder.com", cases["truthfinder"].MessageID, "We have received your request. Your ticket number is 48213.")
	expectCase(t, s, ben.ID, "truthfinder", StateSubmitted, "received")
	reply(2, "privacy@truthfinder.com", cases["truthfinder"].MessageID, "Please click the link below to verify your email address.")
	expectCase(t, s, ben.ID, "truthfinder", StateVerificationPending, "verify_link")

	// Unverified, a receipt waits for Ben, and he says it is only that.
	reply(3, "legal@whitepages.com", "", "We have received your request.")
	pending := caseOf(t, s, ben.ID, "whitepages")
	if len(pending.Review) != 1 {
		t.Fatalf("whitepages: %+v", pending)
	}
	confirm(t, s, "ben", ToolReviewReply, map[string]any{"profile": "self", "reply": pending.Review[0], "verdict": "received"}, nil)
	expectCase(t, s, ben.ID, "whitepages", StateSubmitted, "received")
}

// A receipt that tells what will follow settles nothing: the answer after it
// is still read. A result that may be only talk waits for the person.
func TestAReceiptThatTellsWhatFollowsSettlesNothing(t *testing.T) {
	f := newInboxFixture(t)
	reply := func(broker, body string) {
		f.mail("ben", broker, "Re: Consumer privacy request", body, f.clock.Now(), header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, broker).MessageID+">"))
		f.poll()
	}
	reply("whitepages", "We have received your request. We will notify you once your personal information has been deleted.")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateSubmitted, "received")
	reply("whitepages", "We are unable to honor your request.")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateHumanTask, "rejected")

	reply("zoominfo", "We have received your request. Your personal information has been deleted.")
	c := caseOf(t, f.s, f.ben.ID, "zoominfo")
	if c.State != StateSubmitted || c.Outcome != "" || len(c.Review) != 1 {
		t.Fatalf("a result beside a receipt: %+v", c)
	}
	events, err := f.s.Events("ben", f.ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	if last := events[len(events)-1].Reply; last == nil || !slices.Equal(last.Reasons, []string{ReasonUnsure}) || last.Kind != ReplyDeleted {
		t.Fatalf("the reply to review: %+v", last)
	}
	confirm(t, f.s, "ben", ToolReviewReply, map[string]any{"profile": "self", "reply": c.Review[0], "verdict": "deleted"}, nil)
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "deleted")
}

// A reply is classified by what its sender wrote, not by the history it
// quotes: our own letter and older answers sit below it.
func TestClassifyReadsWhatTheSenderWrote(t *testing.T) {
	for _, tc := range []struct{ name, body, want string }{
		{"quoted with >", "We have received your request. Your ticket number is 48213.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Ben Sample <ben@mail.test> wrote:\n> Please provide confirmation once my information has been deleted.", ReplyReceived},
		{"wrapped quote header", "Your records have been removed.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Ben Sample\n<ben@mail.test> wrote:\n> We decline nothing.", ReplyDeleted},
		{"outlook", "We have removed your listing.\n\n-----Original Message-----\nFrom: Ben Sample\nSent: Monday, December 14, 2026 9:00 AM\n\nIf you are not able to honor this request, tell me why.", ReplyDeleted},
		{"outlook without the rule", "We have removed your listing.\n\nFrom: Ben Sample <ben@mail.test>\nSent: Monday, December 14, 2026 9:00 AM\nSubject: Consumer privacy request\n\nIf you are not able to honor this request, tell me why.", ReplyDeleted},
		{"only a quote", "> Your personal information has been deleted.", ReplyDeleted},
	} {
		p := parse(t, rawMail([]string{header("From", "privacy@broker.test"), header("Subject", "Re: Consumer privacy request")}, tc.body))
		if kind := classify(p); kind != tc.want {
			t.Errorf("%s: %s, want %s", tc.name, kind, tc.want)
		}
	}
	attached := mime("From: privacy@broker.test", "Subject: Re: Consumer privacy request", `Content-Type: multipart/mixed; boundary="b3"`, "",
		"--b3", "Content-Type: text/plain", "", "Thanks, we will get back to you.",
		"--b3", "Content-Type: message/rfc822", "", "Subject: Consumer privacy request", "", "If you are not able to honor this request, tell me why.",
		"--b3--")
	if kind := classify(parse(t, attached)); kind != ReplyUnknown {
		t.Errorf("our letter attached to an answer: %s", kind)
	}
}

// A reply past the size limit is not downloaded, and one past its profile's
// quota of kept mail is not kept: each waits for the person's judgment from
// their own mailbox, recorded once.
func TestRepliesKeepWithinLimits(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	clock := &fakeClock{now: start}
	s, err := New(Options{Dir: t.TempDir(), Now: clock.Now, Transport: fake.transport(), SendGap: time.Millisecond,
		ReplyLimit: 64 << 10, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "whitepages"}}, nil)
	clock.Advance(24 * time.Hour)
	cases, err := s.cases(ben.ID)
	if err != nil {
		t.Fatal(err)
	}
	kept := func() int {
		entries, _ := os.ReadDir(filepath.Join(s.dir, "evidence", ben.ID))
		return len(entries)
	}
	letters := kept()
	reply := func(n int, broker, from, body string) {
		fake.deliver(t, "ben@mail.test", rawMail([]string{header("From", from), header("To", "ben@mail.test"),
			header("Subject", "Re: Consumer privacy request"), dateHeader(clock.Now()), messageIDHeader(fmt.Sprintf("big%d@broker.test", n)),
			header("In-Reply-To", "<"+cases[broker].MessageID+">")}, body), clock.Now())
		for range 2 {
			if err := s.PollMail(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	expectUnkept := func(broker, why string) {
		t.Helper()
		c := caseOf(t, s, ben.ID, broker)
		pending := pendingOf(t, s, "ben", broker)
		if c.State != StateSubmitted || len(c.Review) != 1 || len(pending) != 1 || !strings.Contains(pending[0].Why, why) || kept() != letters ||
			!slices.Equal(pending[0].Reasons, []string{ReasonUnkept}) {
			t.Fatalf("%s: %+v, pending %+v, %d files kept for %d letters", broker, c, pending, kept(), letters)
		}
	}
	reply(1, "truthfinder", "privacy@truthfinder.com", "Your personal information has been deleted.\n"+strings.Repeat("padding ", 16<<10))
	expectUnkept("truthfinder", "没有下载")

	s.evidenceQuota = s.evidenceUsage(ben.ID) + 100
	reply(2, "whitepages", "legal@whitepages.com", "Your personal information has been deleted.")
	expectUnkept("whitepages", "没有存原件")
}
