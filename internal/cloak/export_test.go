package cloak

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The member reads the letters the cloak sent and the replies it took,
// newest first; another member reads none of them, and a letter the mail
// server refused was never sent.
func TestTheMemberReadsTheMail(t *testing.T) {
	f := newInboxFixture(t)
	f.fake.refuse = map[string]bool{f.s.broker("truthfinder").Email: true}
	raw := mustJSON(t, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}})
	card, err := f.s.Prepare(context.Background(), "ben", ToolSendLetters, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Decide("ben", card.ID, Approve); err != nil {
		t.Fatal(err)
	}
	if result := f.s.Apply(context.Background(), "ben", ToolSendLetters, raw, nil); !strings.Contains(result, "没发出 1 封") {
		t.Fatalf("result = %s", result)
	}
	f.fake.refuse = nil
	letter := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted. <a href=x>", f.clock.Now(),
		header("In-Reply-To", "<"+letter+">"))
	f.poll()

	list, err := f.s.Mails("ben", "self")
	if err != nil {
		t.Fatal(err)
	}
	kinds := []string{}
	for _, m := range list {
		kinds = append(kinds, m.Kind+":"+m.Broker)
	}
	if want := []string{"reply:zoominfo", "letter:whitepages", "letter:zoominfo"}; !slices.Equal(kinds, want) {
		t.Fatalf("mail = %v, want %v", kinds, want)
	}
	if !list[0].Kept || list[0].Unverified || list[0].BrokerName != "ZoomInfo Technologies, LLC" || list[1].To != f.s.broker("whitepages").Email {
		t.Fatalf("mail = %+v", list)
	}
	reply, err := f.s.MailText("ben", "self", list[0].ID)
	if err != nil || !strings.Contains(reply.Text, "has been deleted. <a href=x>") {
		t.Fatalf("reply = %+v, %v", reply, err)
	}
	sent, err := f.s.MailText("ben", "self", list[2].ID)
	if err != nil || !strings.Contains(sent.Text, "Ben Sample") {
		t.Fatalf("letter = %+v, %v", sent, err)
	}
	// Ava may not read Ben's; nor may anyone a made-up mail.
	if _, err := f.s.Mails("ava", f.ben.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member's mail: %v", err)
	}
	if _, err := f.s.MailText("ava", f.ben.ID, list[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member's mail text: %v", err)
	}
	// Only mail is mail: the ledger's first line is the profile, not a letter.
	for _, id := range []string{"m9999", "m1", "x1", "1", ""} {
		if _, err := f.s.MailText("ben", "self", id); !errors.Is(err, ErrNotFound) {
			t.Fatalf("mail %q: %v", id, err)
		}
	}
	// Dan's mail is his, not Ben's own.
	if dan, err := f.s.Mails("ben", f.dan.ID); err != nil || len(dan) != 1 || dan[0].Broker != "zoominfo" {
		t.Fatalf("Dan's mail = %+v, %v", dan, err)
	}
}

// A reply past the size limit is recorded by its header: listed, with no
// words to show.
func TestAReplyKeptByItsHeaderHasNoWords(t *testing.T) {
	f := newInboxFixture(t)
	f.s.replyLimit = 200
	letter := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted. "+strings.Repeat("x", 400), f.clock.Now(),
		header("In-Reply-To", "<"+letter+">"))
	f.poll()
	list, _ := f.s.Mails("ben", "self")
	if list[0].Kind != MailReply || list[0].Kept {
		t.Fatalf("a header-only reply = %+v", list[0])
	}
	if got, err := f.s.MailText("ben", "self", list[0].ID); err != nil || got.Text != "" {
		t.Fatalf("its words = %q, %v", got.Text, err)
	}
}

// Evidence is read only from under the evidence directory, whatever the
// ledger says.
func TestEvidenceIsReadOnlyFromItsDirectory(t *testing.T) {
	f := newInboxFixture(t)
	for _, path := range []string{"mailboxes/ben.json", "evidence/../mailboxes/ben.json", "/etc/passwd"} {
		if _, err := f.s.readEvidence(&Evidence{Path: path}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: %v", path, err)
		}
	}
}

// A long reply is shown clipped, on a whole character.
func TestALongReplyIsClipped(t *testing.T) {
	f := newInboxFixture(t)
	letter := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted. "+strings.Repeat("é", maxMailText), f.clock.Now(),
		header("In-Reply-To", "<"+letter+">"))
	f.poll()
	list, _ := f.s.Mails("ben", "self")
	got, err := f.s.MailText("ben", "self", list[0].ID)
	if err != nil || !got.Clipped || len(got.Text) > maxMailText || !strings.HasSuffix(got.Text, "é") {
		t.Fatalf("clipped = %v, %d bytes, %v", got.Clipped, len(got.Text), err)
	}
}

// The export holds the ledger as written, every file kept as evidence and
// where each broker stands; only the member and their child's guardian
// may take it.
func TestTheLedgerIsExported(t *testing.T) {
	f := newInboxFixture(t)
	letter := caseOf(t, f.s, f.ben.ID, "zoominfo").MessageID
	f.mail("ben", "zoominfo", "Re: privacy request", "Your personal information has been deleted.", f.clock.Now(),
		header("In-Reply-To", "<"+letter+">"))
	f.poll()
	name, write, err := f.s.Export("ben", "self")
	if err != nil {
		t.Fatal(err)
	}
	if want := "cloak-" + f.ben.ID + "-" + f.clock.Now().In(time.Local).Format("20060102") + ".zip"; name != want {
		t.Fatalf("name = %q, want %q", name, want)
	}
	var buf bytes.Buffer
	if err := write(&buf); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, file := range archive.File {
		r, _ := file.Open()
		data, _ := io.ReadAll(r)
		files[file.Name] = string(data)
	}
	events, _ := os.ReadFile(filepath.Join(f.s.dir, "ledger", f.ben.ID, "events.jsonl"))
	if files["events.jsonl"] != string(events) || files["README.txt"] == "" {
		t.Fatalf("export = %v", keys(files))
	}
	if _, ok := files["events.damaged.jsonl"]; ok {
		t.Fatal("a ledger with nothing set aside exports a damaged file")
	}
	if !strings.Contains(files["cases.csv"], "zoominfo,\"ZoomInfo Technologies, LLC\",awaiting_processing,已删（经纪商回报）,") || !strings.Contains(files["cases.csv"], "whitepages,") {
		t.Fatalf("cases.csv = %s", files["cases.csv"])
	}
	evidence := 0
	for name, data := range files {
		if strings.HasPrefix(name, "evidence/"+f.ben.ID+"/") && strings.HasSuffix(name, ".eml") {
			evidence++
			if !strings.Contains(data, "Message-I") {
				t.Fatalf("%s is not a mail", name)
			}
		}
	}
	if entries, _ := os.ReadDir(filepath.Join(f.s.dir, "evidence", f.ben.ID)); evidence != 3 || len(entries) != 3 {
		t.Fatalf("evidence = %d in the export, %d kept", evidence, len(entries))
	}

	// A file two lines of the ledger name is in the export once.
	events, _ = os.ReadFile(filepath.Join(f.s.dir, "ledger", f.ben.ID, "events.jsonl"))
	lines := strings.SplitAfter(strings.TrimSuffix(string(events), "\n"), "\n")
	if err := os.WriteFile(filepath.Join(f.s.dir, "ledger", f.ben.ID, "events.jsonl"), []byte(string(events)+lines[len(lines)-1]+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	buf.Reset()
	if _, write, err = f.s.Export("ben", "self"); err != nil || write(&buf) != nil {
		t.Fatal(err)
	}
	archive, _ = zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	names := map[string]int{}
	for _, file := range archive.File {
		names[file.Name]++
		if names[file.Name] > 1 {
			t.Fatalf("%s is in the export twice", file.Name)
		}
	}

	// A file the ledger names that is gone is listed, not a failure.
	_ = os.Remove(filepath.Join(f.s.dir, "evidence", f.ben.ID, strings.TrimPrefix(firstEvidence(t, f.s, "ben"), "evidence/"+f.ben.ID+"/")))
	buf.Reset()
	if _, write, err = f.s.Export("ben", "self"); err != nil || write(&buf) != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(buf.Bytes(), []byte("missing.txt")) {
		t.Fatal("a missing file is not listed")
	}
	if _, _, err := f.s.Export("ava", f.ben.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member's export: %v", err)
	}
	if _, _, err := f.s.Export("ben", f.dan.ID); err != nil {
		t.Fatalf("the guardian's export of the child's ledger: %v", err)
	}
}

func keys(m map[string]string) []string {
	out := []string{}
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func firstEvidence(t *testing.T, s *Service, account string) string {
	t.Helper()
	events, err := s.Events(account, "self")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range events {
		if e.Evidence != nil {
			return e.Evidence.Path
		}
	}
	t.Fatal("no evidence")
	return ""
}

// A reply nothing showed to be the broker's is marked, so the page does not
// send the member to click its links.
func TestAReplyThatMayBeForgedIsMarked(t *testing.T) {
	f := newInboxFixture(t)
	letter := caseOf(t, f.s, f.ben.ID, "whitepages").MessageID
	f.fake.deliver(t, "ben@mail.test", rawMail([]string{
		header("Authentication-Results", "mx.mail.test; spf=softfail smtp.mailfrom=whitepages.com; dkim=none; dmarc=fail header.from=whitepages.com"),
		header("From", "legal@whitepages.com"), header("To", "ben@mail.test"), header("Subject", "Re: privacy request"),
		dateHeader(f.clock.Now()), messageIDHeader("forged@whitepages.com"), header("In-Reply-To", "<"+letter+">"),
	}, "Your personal information has been deleted. Confirm at http://verify.example/ with your card number."), f.clock.Now())
	f.poll()
	list, err := f.s.Mails("ben", "self")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) == 0 || list[0].Kind != MailReply || !list[0].Unverified {
		t.Fatalf("mail = %+v", list)
	}
	text, err := f.s.MailText("ben", "self", list[0].ID)
	if err != nil || !text.Unverified {
		t.Fatalf("text = %+v, %v", text, err)
	}
}
