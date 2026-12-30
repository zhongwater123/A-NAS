package cloak

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-message/mail"
)

func TestAppealWording(t *testing.T) {
	packs, err := LoadPacks()
	if err != nil {
		t.Fatal(err)
	}
	tx := packs.Pack("us-tx")
	letter, err := packs.RenderAppeal(tx, "Example Broker, Inc.", "Sam Q. Sample", SenderSelf, "sam@mail.test", "2026-12-14")
	if err != nil {
		t.Fatal(err)
	}
	if letter.Subject != "Appeal of your decision on my consumer privacy request" || letter.Template != "us-state-appeal-v1" {
		t.Errorf("TX appeal subject %q template %q", letter.Subject, letter.Template)
	}
	for _, want := range []string{"To Example Broker, Inc.:",
		"I am a resident of Texas. On 2026-12-14 you received my request under the Texas Data Privacy and Security Act (",
		"To the extent your organization is subject to that law, I appeal your decision not to act on it, in whole or in part.",
		"a controller tells me in writing what it did in response to an appeal within 60 days of receiving it.",
		"I am sending this request myself.", "Name: Sam Q. Sample\nReply to: sam@mail.test\n"} {
		if !strings.Contains(letter.Body, want) {
			t.Errorf("TX appeal lacks %q:\n%s", want, letter.Body)
		}
	}
	if strings.Contains(letter.Body, "$") || strings.Contains(letter.Body, "extend") {
		t.Errorf("TX appeal has an unfilled field or an extension Texas does not give:\n%s", letter.Body)
	}

	// Colorado lets the controller extend; a parent appeals for the child.
	co, err := packs.RenderAppeal(packs.Pack("us-co"), "Example Broker, Inc.", "Kit Sample", SenderParent, "parent@mail.test", "2026-12-14")
	if err != nil {
		t.Fatal(err)
	}
	if co.Subject != "Appeal of your decision on the consumer's privacy request" {
		t.Errorf("CO appeal subject %q", co.Subject)
	}
	for _, want := range []string{"The consumer is a resident of Colorado.", "you received the consumer's request under",
		"I appeal on the consumer's behalf your decision", "tells the consumer in writing", "may extend that by up to 60 more days",
		"parent or legal guardian of the minor named below"} {
		if !strings.Contains(co.Body, want) {
			t.Errorf("CO appeal lacks %q:\n%s", want, co.Body)
		}
	}

	// Utah's law has no appeal, California's only for automated decisions, and a voluntary request none.
	for _, id := range []string{"us-ut", "us-ca", "us-universal"} {
		if _, err := packs.RenderAppeal(packs.Pack(id), "Example Broker, Inc.", "Sam Q. Sample", SenderSelf, "sam@mail.test", "2026-12-14"); err == nil {
			t.Errorf("%s has an appeal", id)
		}
	}
	if due := AppealDue(tx, time.Date(2026, 12, 17, 17, 0, 0, 0, time.UTC)); due.Format(time.DateOnly) != "2027-02-15" {
		t.Errorf("TX appeal due %s", due)
	}
}

// An appeal whose answer never came is not sent again either. One the mail
// server refuses can go later; the assistant is told only that it refused,
// and the card has the server's words.
func TestAnAppealWithoutAnAnswerMayHaveGone(t *testing.T) {
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	var taken atomic.Int32
	said := "250 2.0.0 queued"
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, &taken, func() string { return said })
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if _, _, err := s.record(ben.ID, Event{Kind: EventReply, By: "inbox", Broker: "truthfinder", To: StateHumanTask, Outcome: "rejected",
		Reply: &Reply{ID: "r-0000000001", Kind: ReplyRejected}}); err != nil {
		t.Fatal(err)
	}
	clock.Advance(24 * time.Hour)
	appeal := map[string]any{"profile": "self", "broker": "truthfinder"}
	said = "554 5.7.1 ben@mail.test may not send this"
	if card, told := settle(t, s, "ben", ToolSendAppeal, appeal); !strings.Contains(card.Result, "ben@mail.test may not send this") ||
		!strings.Contains(told, "邮箱服务器拒收") || strings.Contains(told, "ben@mail.test") {
		t.Fatalf("refused appeal: card %q, told %q", card.Result, told)
	}
	said = ""
	if _, result := confirm(t, s, "ben", ToolSendAppeal, appeal, nil); taken.Load() != 3 || !strings.Contains(result, "可能已寄出") {
		t.Fatalf("taken %d: %s", taken.Load(), result)
	}
	refused(t, s, "ben", ToolSendAppeal, appeal, "")
}

// A broker that refuses can be appealed once, under the law the letter cited:
// the appeal goes in the original letter's thread, waits on the appeal's own
// clock, and a second refusal points the person at the attorney general.
func TestAppealAfterARefusal(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	m := fake.mailbox("ben@mail.test", "")
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	appeal := map[string]any{"profile": "self", "broker": "truthfinder"}
	refused(t, s, "ben", ToolSendAppeal, appeal, "还没有给")
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder", "nuwber"}}, nil)
	refused(t, s, "ben", ToolSendAppeal, appeal, "没有拒绝")

	first := caseOf(t, s, ben.ID, "truthfinder").MessageID
	refusal := func(n int, inReplyTo string) []byte {
		return rawMail([]string{
			header("Authentication-Results", "mx.mail.test; dkim=pass header.d=truthfinder.com; spf=pass smtp.mailfrom=truthfinder.com; dmarc=pass header.from=truthfinder.com"),
			header("From", "TruthFinder Privacy <privacy@truthfinder.com>"), header("To", "ben@mail.test"), header("Subject", "Re: your request"),
			dateHeader(clock.Now()), messageIDHeader(fmt.Sprintf("refusal%d@truthfinder.com", n)), header("In-Reply-To", "<"+inReplyTo+">"),
		}, "We are unable to comply with your request.")
	}
	clock.Advance(3 * 24 * time.Hour)
	fake.deliver(t, "ben@mail.test", refusal(1, first), clock.Now())
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	expectCase(t, s, ben.ID, "truthfinder", StateHumanTask, "rejected")
	if !hasTodo(t, s, "ben", "cloak_send_appeal") {
		t.Fatal("Ben is not told he can appeal")
	}

	// An appeal card whose mailbox changed before it ran sends nothing.
	raw := mustJSON(t, appeal)
	stale, err := s.Prepare(ctx, "ben", ToolSendAppeal, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("ben", stale.ID, Approve); err != nil {
		t.Fatal(err)
	}
	renamed := m
	renamed.DisplayName = "Ben Sample"
	if _, err := s.SetMailbox("ben", renamed); err != nil {
		t.Fatal(err)
	}
	if result := s.Apply(ctx, "ben", ToolSendAppeal, raw, nil); !strings.Contains(result, "改过了") || len(fake.sentTo("privacy@truthfinder.com")) != 1 {
		t.Fatalf("appeal from a changed mailbox: %s", result)
	}
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}

	card, result := confirm(t, s, "ben", ToolSendAppeal, appeal, nil)
	if !strings.Contains(card.Title, "上诉信") || !strings.Contains(card.Items[0].Text, "I appeal your decision") || !strings.Contains(result, "TruthFinder") {
		t.Fatalf("appeal card %+v, result %q", card, result)
	}
	sent := fake.sentTo("privacy@truthfinder.com")
	if len(sent) != 2 {
		t.Fatalf("letters to TruthFinder: %d", len(sent))
	}
	r, err := mail.CreateReader(bytes.NewReader(sent[1].Data))
	if err != nil {
		t.Fatal(err)
	}
	subject, _ := r.Header.Subject()
	if replyTo := r.Header.Get("In-Reply-To"); replyTo != "<"+first+">" || r.Header.Get("References") != replyTo ||
		subject != "Appeal of your decision on my consumer privacy request" {
		t.Errorf("appeal headers: In-Reply-To %q References %q Subject %q", replyTo, r.Header.Get("References"), subject)
	}
	part, err := r.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(part.Body)
	if !strings.Contains(string(body), "On 2026-12-14 you received my request under the Texas Data Privacy and Security Act") {
		t.Errorf("appeal body:\n%s", body)
	}
	c := caseOf(t, s, ben.ID, "truthfinder")
	if c.State != StateSubmitted || !c.Appealed || c.Outcome != "" || c.Due.Format(time.DateOnly) != "2027-02-15" {
		t.Fatalf("case after the appeal: %+v", c)
	}
	if label := labelOf(t, s, "ben", "truthfinder"); label != "已上诉，等回信" {
		t.Errorf("label after the appeal: %q", label)
	}
	refused(t, s, "ben", ToolSendAppeal, appeal, "一家只上诉一次")

	clock.Advance(24 * time.Hour)
	fake.deliver(t, "ben@mail.test", refusal(2, c.MessageID), clock.Now())
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	expectCase(t, s, ben.ID, "truthfinder", StateHumanTask, "rejected")
	if label := labelOf(t, s, "ben", "truthfinder"); label != "上诉也被拒绝" {
		t.Errorf("label after the second refusal: %q", label)
	}
	if !hasTodo(t, s, "ben", "州检察长") {
		t.Error("Ben is not pointed at the attorney general")
	}
	refused(t, s, "ben", ToolSendAppeal, appeal, "一家只上诉一次")
}

func labelOf(t *testing.T, s *Service, account, broker string) string {
	t.Helper()
	status, err := s.Status(account, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range status.Profiles {
		for _, c := range p.Cases {
			if c.Broker == broker {
				return c.Label
			}
		}
	}
	t.Fatalf("no case %s for %s", broker, account)
	return ""
}
