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

// TestFamilyDemo walks a made-up family of three through the first phase
// against local fake mail servers, and logs their ledgers:
//
//	go test ./internal/cloak -run TestFamilyDemo -v
//
// Ava (California) files DROP herself and records each step with a
// screenshot. Ben (Texas) sends letters under the Texas law from his own
// mailbox. Cleo (16, New York, no state pack) is managed by Ava, whose
// mailbox sends voluntary letters as her parent. The brokers' replies, one
// of them forged, come back into the inboxes and move the ledger.
func TestFamilyDemo(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, clock := newTestService(t, fake.transport())

	// 1. Profiles: each adult in their own account, Cleo by her mother.
	confirm(t, s, "ava", ToolSaveProfile, map[string]any{
		"who": "self", "name": "Ava Sample", "former_names": []string{"Ava Testerson"}, "state": "CA",
		"addresses": []map[string]any{{"line": "100 Example St", "city": "Sampleville", "state": "CA", "zip": "90000", "from": "2019"}},
		"phones":    []string{"+1 555 0100"}, "emails": []string{"ava@mail.test"},
	}, nil)
	_, result := confirm(t, s, "ava", ToolSaveProfile, map[string]any{
		"who": "child", "name": "Cleo Sample", "state": "NY",
		"addresses": []map[string]any{{"line": "5 Placeholder Rd", "city": "Exampleton", "state": "NY", "zip": "10000"}},
	}, nil)
	t.Log("Cleo:", result)
	confirm(t, s, "ben", ToolSaveProfile, map[string]any{
		"who": "self", "name": "Ben Sample", "state": "TX",
		"addresses": []map[string]any{{"line": "200 Sample Ave", "city": "Testville", "state": "TX", "zip": "70000"}},
		"phones":    []string{"+1 555 0101"},
	}, nil)
	ava, _ := s.profileFor("ava", "self")
	cleo, _ := s.profileFor("ava", "Cleo Sample")
	ben, _ := s.profileFor("ben", "self")

	// 2. Mailboxes are set on the web, never through the assistant.
	for account, address := range map[string]string{"ava": "ava@mail.test", "ben": "ben@mail.test"} {
		if _, err := s.SetMailbox(account, fake.mailbox(address, strings.ToUpper(account[:1])+account[1:]+" Sample")); err != nil {
			t.Fatal(err)
		}
	}

	// 3. Ava starts DROP; letters for her are refused, DROP covers the registry.
	if !hasTodo(t, s, "ava", "开始加州 DROP") {
		t.Fatal("Ava is not told to start DROP")
	}
	refused(t, s, "ava", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, "DROP")
	confirm(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "self", "stage": "started"}, nil)
	expectCase(t, s, ava.ID, dropCase, StateHumanTask, "")

	// 4. Ben sends five letters under the Texas law.
	benBrokers := []string{"beenverified", "whitepages", "truthfinder", "nuwber", "zoominfo"}
	card, result := confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": benBrokers}, nil)
	t.Log("Ben:", result)
	if len(card.Items) != 5 || !strings.Contains(card.Title, "ben@mail.test") {
		t.Fatalf("Ben's card = %+v", card)
	}
	if fake.sentCount() != 5 {
		t.Fatalf("%d messages reached the fake server", fake.sentCount())
	}
	for _, id := range benBrokers {
		b := s.broker(id)
		got := fake.sentTo(b.Email)
		if len(got) != 1 || got[0].From != "ben@mail.test" {
			t.Fatalf("letter to %s: %+v", id, got)
		}
		body := string(got[0].Data)
		for _, want := range []string{"I am a resident of Texas.", "Texas Data Privacy and Security Act", "Name: Ben Sample", "To " + b.Name} {
			if !strings.Contains(body, want) {
				t.Errorf("letter to %s lacks %q", id, want)
			}
		}
		for _, private := range []string{"200 Sample Ave", "555 0101", "Testville"} {
			if strings.Contains(body, private) {
				t.Errorf("letter to %s discloses %q", id, private)
			}
		}
		expectCase(t, s, ben.ID, id, StateSubmitted, "")
	}
	refused(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, "不重发")

	// 5. Ava writes to two brokers for Cleo, as her parent, in voluntary wording.
	card, _ = confirm(t, s, "ava", ToolSendLetters, map[string]any{"profile": cleo.ID, "brokers": []string{"intelius", "truepeoplesearch"}}, nil)
	// The From header carries Ava's display name: the card says so.
	if !slices.ContainsFunc(card.Notes, func(note string) bool { return strings.Contains(note, "发件人显示为“Ava Sample”") }) {
		t.Errorf("the card does not say the parent's name shows as sender: %v", card.Notes)
	}
	for _, id := range []string{"intelius", "truepeoplesearch"} {
		got := fake.sentTo(s.broker(id).Email)
		if len(got) != 1 || got[0].From != "ava@mail.test" {
			t.Fatalf("letter for Cleo to %s: %+v", id, got)
		}
		_, body, _ := strings.Cut(string(got[0].Data), "\r\n\r\n")
		for _, want := range []string{"parent or legal guardian of the minor named below", "Name: Cleo Sample", "voluntary request"} {
			if !strings.Contains(body, want) {
				t.Errorf("letter for Cleo to %s lacks %q", id, want)
			}
		}
		for _, private := range []string{"Exampleton", "5 Placeholder", "Ava Sample", "100 Example St", "resident of"} {
			if strings.Contains(body, private) {
				t.Errorf("letter for Cleo to %s has %q", id, private)
			}
		}
		expectCase(t, s, cleo.ID, id, StateSubmitted, "")
	}

	// 6. Three days later the replies are in the inboxes.
	clock.Advance(3 * 24 * time.Hour)
	now := clock.Now()
	letterID := func(profile, broker string) string {
		cases, err := s.cases(profile)
		if err != nil || cases[broker] == nil {
			t.Fatalf("no case %s/%s", profile, broker)
		}
		return cases[broker].MessageID
	}
	common := func(from, to, subject string, n int) []string {
		return []string{header("From", from), header("To", to), header("Subject", subject), dateHeader(now), messageIDHeader(fmt.Sprintf("reply%d@broker.test", n))}
	}
	ar := func(results string) string { return header("Authentication-Results", "mx.mail.test; "+results) }
	// A genuine answer: the provider saw DMARC pass for beenverified.com.
	fake.deliver(t, "ben@mail.test", rawMail(append([]string{ar("dkim=pass header.d=beenverified.com; spf=pass smtp.mailfrom=beenverified.com; dmarc=pass header.from=beenverified.com")},
		common("BeenVerified Privacy <privacy@beenverified.com>", "ben@mail.test", "Your privacy request", 1)...),
		"Hello,\n\nYour personal information has been deleted from BeenVerified and PeopleLooker."), now)
	// A forgery in Whitepages's name: DMARC failed, and it wants a card number.
	fake.deliver(t, "ben@mail.test", rawMail(append([]string{ar("spf=softfail smtp.mailfrom=whitepages.com; dkim=none; dmarc=fail header.from=whitepages.com")},
		common("Whitepages Legal <legal@whitepages.com>", "ben@mail.test", "Re: Consumer privacy request", 2)...),
		"We have removed your listing. To finish, confirm your identity at http://whitepages-verify.example/ with your card."), now)
	// TruthFinder answers the letter itself and asks for more.
	fake.deliver(t, "ben@mail.test", rawMail(append(common("privacy@truthfinder.com", "ben@mail.test", "Re: Consumer privacy request", 3),
		header("In-Reply-To", "<"+letterID(ben.ID, "truthfinder")+">")),
		"Thank you for contacting TruthFinder. To process your request, please provide additional information: your date of birth."), now)
	// Nuwber's address bounced; the bounce quotes the letter.
	fake.deliver(t, "ben@mail.test", rawMail(common("Mail Delivery Subsystem <mailer-daemon@mail.test>", "ben@mail.test", "Undelivered Mail Returned to Sender", 4),
		"Delivery to support@nuwber.com failed: user unknown.\n\n--- Original message ---\nMessage-ID: <"+letterID(ben.ID, "nuwber")+">"), now)
	// Unrelated mail is not even downloaded.
	fake.deliver(t, "ben@mail.test", rawMail(common("deals@shop.example", "ben@mail.test", "Big sale", 5), "50% off."), now)
	// For Cleo: Intelius wants its link clicked; PeopleFinders acknowledges.
	fake.deliver(t, "ava@mail.test", rawMail(append([]string{ar("dkim=pass header.d=intelius.com; spf=pass smtp.mailfrom=intelius.com")},
		common("privacy@intelius.com", "ava@mail.test", "Action required", 6)...),
		"Please click the link below to verify your email address: https://intelius.example/verify/123"), now)
	fake.deliver(t, "ava@mail.test", rawMail(append(common("privacy@truepeoplesearch.com", "ava@mail.test", "Re: Request to delete personal information", 7),
		header("References", "<"+letterID(cleo.ID, "truepeoplesearch")+">")),
		"We have received your request. Your ticket number is 48213."), now)

	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	expectCase(t, s, ben.ID, "beenverified", StateAwaitingProcessing, "deleted")
	expectCase(t, s, ben.ID, "whitepages", StateSubmitted, "")
	expectCase(t, s, ben.ID, "truthfinder", StateHumanTask, "needs_info")
	expectCase(t, s, ben.ID, "nuwber", StateBlocked, "bounced")
	expectCase(t, s, ben.ID, "zoominfo", StateSubmitted, "")
	expectCase(t, s, cleo.ID, "intelius", StateVerificationPending, "verify_link")
	// A receipt leaves the state where it was (the reply table in docs/architecture/cloak.md).
	expectCase(t, s, cleo.ID, "truepeoplesearch", StateSubmitted, "received")
	for _, address := range []string{"ben@mail.test", "ava@mail.test"} {
		if total, seen := fake.seenFlags(t, address); seen != 0 || total == 0 {
			t.Fatalf("%s: %d of %d messages marked seen", address, seen, total)
		}
	}
	before := ledgerLength(t, s, "ben") + ledgerLength(t, s, "ava")
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	if after := ledgerLength(t, s, "ben") + ledgerLength(t, s, "ava"); after != before {
		t.Fatalf("reading again added %d events", after-before)
	}
	events, _ := s.Events("ben", "self")
	if slices.ContainsFunc(events, func(e Event) bool { return e.Reply != nil && strings.Contains(e.Reply.From, "shop.example") }) {
		t.Fatal("an unrelated message reached the ledger")
	}

	// 7. Ben judges the forgery himself.
	whitepages := caseOf(t, s, ben.ID, "whitepages")
	if len(whitepages.Review) != 1 || !hasTodo(t, s, "ben", "分不出真假") || !hasTodo(t, s, "ben", "要补材料") || !hasTodo(t, s, "ben", "退信") {
		t.Fatalf("Ben's todo misses the review, the request for more or the bounce: %+v", whitepages)
	}
	if pending := pendingOf(t, s, "ben", "whitepages"); len(pending) != 1 || pending[0].ID != whitepages.Review[0] ||
		pending[0].From != "legal@whitepages.com" || !strings.Contains(pending[0].Snippet, "removed your listing") ||
		!strings.Contains(pending[0].Why, "DMARC 没有通过") {
		t.Fatalf("the status does not show the reply to judge: %+v", pending)
	}
	card, result = confirm(t, s, "ben", ToolReviewReply, map[string]any{"profile": "self", "reply": whitepages.Review[0], "verdict": "not_broker",
		"note": "DMARC 没过，还要卡号，不是 Whitepages 发的"}, nil)
	t.Log("Ben:", result, "—", card.Items[3].Text)
	if c := caseOf(t, s, ben.ID, "whitepages"); len(c.Review) != 0 || c.State != StateSubmitted {
		t.Fatalf("after review: %+v", c)
	}
	if !hasTodo(t, s, "ava", "确认链接") {
		t.Fatal("Ava is not told to click Intelius's link for Cleo")
	}

	// 8. A week after starting, Ava is reminded and submits DROP with a screenshot.
	clock.Advance(5 * 24 * time.Hour)
	if !hasTodo(t, s, "ava", "DROP 开始一周") {
		t.Fatal("no reminder for an unfinished DROP")
	}
	screenshot := tinyPNG(t)
	_, result = confirm(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "self", "stage": "submitted", "screenshot": "Pictures/drop-submitted.png"}, screenshot)
	t.Log("Ava:", result)
	drop := caseOf(t, s, ava.ID, dropCase)
	if drop.State != StateSubmitted || !drop.Due.Equal(clock.Now().UTC().Add(45*24*time.Hour)) {
		t.Fatalf("DROP after submitting: %+v", drop)
	}
	events, _ = s.Events("ava", "self")
	last := events[len(events)-1]
	if last.Evidence == nil || last.Evidence.Type != "drop_screenshot" {
		t.Fatalf("no screenshot kept: %+v", last)
	}
	if info, err := os.Stat(filepath.Join(s.dir, filepath.FromSlash(last.Evidence.Path))); err != nil || info.Size() != int64(len(screenshot)) || info.Mode().Perm() != 0o600 {
		t.Fatalf("screenshot file: %v %v", info, err)
	}

	// 9. Past the deadlines: Ava is due back in DROP (now on the 30-day
	// cycle); Ben's silent brokers are overdue.
	clock.Advance(46 * 24 * time.Hour)
	if !hasTodo(t, s, "ava", "该回 DROP") || !hasTodo(t, s, "ben", "过了答复期限") {
		t.Fatal("deadline reminders missing")
	}
	confirm(t, s, "ava", ToolRecordDrop, map[string]any{"profile": "self", "stage": "status", "screenshot": "Pictures/drop-status.png"}, screenshot)
	if drop := caseOf(t, s, ava.ID, dropCase); drop.State != StateAwaitingProcessing || !drop.Due.Equal(clock.Now().UTC().Add(30*24*time.Hour)) {
		t.Fatalf("DROP after the status check: %+v", drop)
	}

	// 10. Ben withdraws; nothing more goes out in his name.
	confirm(t, s, "ben", ToolWithdrawConsent, map[string]any{"profile": "self"}, nil)
	refused(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"epsilon"}}, "撤回")

	for _, account := range []string{"ava", "ben"} {
		logLedger(t, s, account)
	}
}

func caseOf(t *testing.T, s *Service, profile, broker string) *Case {
	t.Helper()
	cases, err := s.cases(profile)
	if err != nil || cases[broker] == nil {
		t.Fatalf("no case %s for %s: %v", broker, profile, err)
	}
	return cases[broker]
}

func expectCase(t *testing.T, s *Service, profile, broker, state, outcome string) {
	t.Helper()
	if c := caseOf(t, s, profile, broker); c.State != state || c.Outcome != outcome {
		t.Errorf("%s: state %s outcome %q review %v, want %s %q", broker, c.State, c.Outcome, c.Review, state, outcome)
	}
}

// checkMemberWords: the settings page shows each thing waiting in the
// member's own words, with no tool names and no "tell me".
func checkMemberWords(t *testing.T, s *Service, account string) {
	t.Helper()
	items, err := s.Todo(account)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.Member == "" || strings.Contains(item.Member, "cloak_") || strings.Contains(item.Member, "告诉我") {
			t.Errorf("%s: the settings page would say %q (assistant: %q)", account, item.Member, item.What)
		}
	}
}

func hasTodo(t *testing.T, s *Service, account, what string) bool {
	t.Helper()
	checkMemberWords(t, s, account)
	items, err := s.Todo(account)
	if err != nil {
		t.Fatal(err)
	}
	return slices.ContainsFunc(items, func(item TodoItem) bool { return strings.Contains(item.What, what) })
}

func ledgerLength(t *testing.T, s *Service, account string) int {
	t.Helper()
	status, err := s.Status(account, "")
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, p := range status.Profiles {
		events, err := s.Events(account, p.ID)
		if err != nil {
			t.Fatal(err)
		}
		n += len(events)
	}
	return n
}

func logLedger(t *testing.T, s *Service, account string) {
	t.Helper()
	status, err := s.Status(account, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range status.Profiles {
		t.Logf("== %s（%s，%s，同意有效 %v）通道：%s", p.Name, p.ID, StateName(p.State), p.Active, p.Channel.Note)
		if p.Drop != nil {
			t.Logf("   DROP：%s（下次 %s）", p.Drop.Label, p.Drop.NextCheck.Format(time.DateOnly))
		}
		for _, c := range p.Cases {
			t.Logf("   %-28s %-20s %s", c.BrokerName, c.State, c.Label)
		}
		if len(p.Counts) > 0 {
			t.Logf("   合计：%s", strings.Join(p.Counts, "，"))
		}
		events, err := s.Events(account, p.ID)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range events {
			line := fmt.Sprintf("   #%-2d %s %-17s by %-5s", e.Seq, e.At.Format("01-02"), e.Kind, e.By)
			if e.Broker != "" {
				line += " " + e.Broker
			}
			if e.To != "" {
				line += fmt.Sprintf(" %s → %s", e.From, e.To)
			}
			if e.Outcome != "" {
				line += " (" + e.Outcome + ")"
			}
			if e.Reply != nil {
				line += fmt.Sprintf(" [回信 %s 验证=%v %s]", e.Reply.Kind, e.Reply.Verified, e.Reply.Why)
			}
			if e.Evidence != nil {
				line += " 证据 " + e.Evidence.SHA256[:12]
			}
			t.Log(line)
		}
	}
}

// pendingOf is what the status shows of the replies a case waits on.
func pendingOf(t *testing.T, s *Service, account, broker string) []PendingReply {
	t.Helper()
	status, err := s.Status(account, "self")
	if err != nil {
		t.Fatal(err)
	}
	for _, ps := range status.Profiles {
		for _, c := range ps.Cases {
			if c.Broker == broker {
				return c.Pending
			}
		}
	}
	return nil
}
