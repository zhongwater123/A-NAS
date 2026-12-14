package cloak

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-message/mail"
)

func TestSendOverStartTLSAndImplicitTLS(t *testing.T) {
	fake := newFakeMail(t)
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	letter := Letter{Broker: "acxiom", BrokerName: "Acxiom LLC", To: "askprivacy@acxiom.com", From: m.Address, Subject: "Consumer privacy request",
		Body: "To Acxiom LLC:\n\nPlease delete.\n\nName: Ben Sample\nReply to: ben@mail.test\n"}
	at := time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)
	raw, err := compose(letter, m.DisplayName, at, "abc.cloak@mail.test")
	if err != nil {
		t.Fatal(err)
	}
	for _, security := range []string{SecurityTLS, SecurityStartTLS} {
		box := m
		box.SMTPSecurity = security
		if security == SecurityStartTLS {
			box.SMTPPort = fake.smtpStartTLS
		}
		if err := fake.transport().Send(context.Background(), &box, letter.To, raw); err != nil {
			t.Fatalf("%s: %v", security, err)
		}
	}
	got := fake.sentTo("askprivacy@acxiom.com")
	if len(got) != 2 || got[0].From != "ben@mail.test" || got[0].User != "ben@mail.test" {
		t.Fatalf("sent = %+v", got)
	}
	r, err := mail.CreateReader(bytes.NewReader(got[0].Data))
	if err != nil {
		t.Fatal(err)
	}
	if id, _ := r.Header.MessageID(); id != "abc.cloak@mail.test" {
		t.Errorf("Message-ID %q", id)
	}
	if subject, _ := r.Header.Subject(); subject != letter.Subject {
		t.Errorf("subject %q", subject)
	}

	// A wrong password is told apart, so sending stops instead of retrying.
	bad := m
	bad.Password = "wrong"
	if err := fake.transport().Send(context.Background(), &bad, letter.To, raw); !errors.Is(err, ErrMailAuth) {
		t.Fatalf("wrong password: %v", err)
	}
	// A certificate the member's system does not trust is refused.
	if err := (Transport{Timeout: 5 * time.Second}).Send(context.Background(), &m, letter.To, raw); err == nil || errors.Is(err, ErrMailAuth) {
		t.Fatalf("untrusted certificate: %v", err)
	}
}

func TestMailboxNeverShowsPassword(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	fake := newFakeMail(t)
	view, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample"))
	if err != nil {
		t.Fatal(err)
	}
	again, err := s.MailboxOf("ben")
	if err != nil || again.Address != "ben@mail.test" || view.SMTPHost != "127.0.0.1" {
		t.Fatalf("mailbox = %+v, %v", again, err)
	}
	if encoded := string(mustJSON(t, again)); strings.Contains(encoded, "app-password") || strings.Contains(strings.ToLower(encoded), "password") {
		t.Fatalf("the view carries the password: %s", encoded)
	}
	if _, err := s.MailboxOf("ava"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Ava has no mailbox: %v", err)
	}
	plain := fake.mailbox("ava@mail.test", "")
	plain.SMTPSecurity = "none"
	if _, err := s.SetMailbox("ava", plain); !errors.Is(err, ErrInvalid) {
		t.Fatalf("plain-text SMTP accepted: %v", err)
	}
	if err := s.DeleteMailbox("ben"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MailboxOf("ben"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted mailbox still there: %v", err)
	}
}

func TestCheckMailboxSendsNothingAndSaysWhatIsWrong(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	if _, err := s.CheckMailbox(context.Background(), "ben"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("no mailbox: %v", err)
	}
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	check, err := s.CheckMailbox(context.Background(), "ben")
	if err != nil || !check.SMTP.OK || !check.IMAP.OK {
		t.Fatalf("check = %+v, %v", check, err)
	}
	if sent := fake.sentCount(); sent != 0 {
		t.Fatalf("a check sent %d messages", sent)
	}

	wrong := m
	wrong.Password = "wrong"
	if _, err := s.SetMailbox("ben", wrong); err != nil {
		t.Fatal(err)
	}
	check, _ = s.CheckMailbox(context.Background(), "ben")
	if check.SMTP.OK || check.IMAP.OK || !strings.Contains(check.SMTP.Problem, "应用专用密码") || !strings.Contains(check.IMAP.Problem, "应用专用密码") {
		t.Fatalf("wrong password: %+v", check)
	}

	closed := m
	closed.SMTPPort, closed.IMAPPort = fake.closedPort(t), fake.closedPort(t)
	if _, err := s.SetMailbox("ben", closed); err != nil {
		t.Fatal(err)
	}
	check, _ = s.CheckMailbox(context.Background(), "ben")
	if check.SMTP.OK || !strings.Contains(check.SMTP.Problem, "连不上 127.0.0.1:") || !strings.Contains(check.IMAP.Problem, "连不上") {
		t.Fatalf("closed ports: %+v", check)
	}

	untrusted, _ := newTestService(t, Transport{Timeout: 5 * time.Second})
	if _, err := untrusted.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	check, _ = untrusted.CheckMailbox(context.Background(), "ben")
	if check.SMTP.OK || !strings.Contains(check.SMTP.Problem, "证书不可信") || !strings.Contains(check.IMAP.Problem, "证书不可信") {
		t.Fatalf("untrusted certificate: %+v", check)
	}
}
