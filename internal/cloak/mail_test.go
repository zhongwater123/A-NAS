package cloak

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-message/mail"
)

func TestSendOverStartTLSAndImplicitTLS(t *testing.T) {
	fake := newFakeMail(t)
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	letter := Letter{Broker: "truthfinder", BrokerName: "TruthFinder, LLC", To: "privacy@truthfinder.com", From: m.Address, Subject: "Consumer privacy request",
		Body: "To TruthFinder, LLC:\n\nPlease delete.\n\nName: Ben Sample\nReply to: ben@mail.test\n"}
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
		if err := fake.transport().Send(context.Background(), &box, letter.To, "", raw); err != nil {
			t.Fatalf("%s: %v", security, err)
		}
	}
	got := fake.sentTo("privacy@truthfinder.com")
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
	if err := fake.transport().Send(context.Background(), &bad, letter.To, "", raw); !errors.Is(err, ErrMailAuth) {
		t.Fatalf("wrong password: %v", err)
	}
	// A certificate the member's system does not trust is refused.
	if err := (Transport{Timeout: 5 * time.Second}).Send(context.Background(), &m, letter.To, "", raw); err == nil || errors.Is(err, ErrMailAuth) {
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

// An empty password keeps the kept one only for the account it was given
// for: switching provider, server, port, address or user name asks for it
// again, so the old password never goes to another server.
func TestAPasswordStaysWithItsServer(t *testing.T) {
	s, _ := newTestService(t, Transport{})
	m := Mailbox{Address: "ben@gmail.com", Username: "ben@gmail.com", Password: "gmail-app-password", SMTPHost: "smtp.gmail.com",
		SMTPPort: 465, SMTPSecurity: SecurityTLS, IMAPHost: "imap.gmail.com", IMAPPort: 993, TrustedAuthServID: "mx.google.com"}
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	blank := m
	blank.Password = ""
	for name, change := range map[string]func(*Mailbox){
		"provider": func(m *Mailbox) {
			m.SMTPHost, m.SMTPPort, m.SMTPSecurity, m.IMAPHost = "smtp.mail.yahoo.com", 465, SecurityTLS, "imap.mail.yahoo.com"
		},
		"smtp host": func(m *Mailbox) { m.SMTPHost = "smtp.attacker.test" },
		"smtp port": func(m *Mailbox) { m.SMTPPort = 587 },
		"security":  func(m *Mailbox) { m.SMTPSecurity = SecurityStartTLS },
		"imap host": func(m *Mailbox) { m.IMAPHost = "imap.attacker.test" },
		"imap port": func(m *Mailbox) { m.IMAPPort = 1993 },
		"address":   func(m *Mailbox) { m.Address = "ben@yahoo.com" },
		"username":  func(m *Mailbox) { m.Username = "ben.other" },
	} {
		changed := blank
		change(&changed)
		if _, err := s.SetMailbox("ben", changed); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "重新填") {
			t.Errorf("%s changed with no password: %v", name, err)
		}
		if kept, _ := s.mailbox("ben"); kept.Password != m.Password || kept.SMTPHost != m.SMTPHost || kept.Address != m.Address {
			t.Fatalf("%s: the mailbox changed: %+v", name, kept)
		}
	}
	// The name brokers see, the verification server and the hosts' case
	// keep the password.
	renamed := blank
	renamed.DisplayName, renamed.TrustedAuthServID, renamed.SMTPHost = "Ben Sample", "", "SMTP.gmail.com"
	if _, err := s.SetMailbox("ben", renamed); err != nil {
		t.Fatal(err)
	}
	if kept, _ := s.mailbox("ben"); kept.Password != m.Password || kept.DisplayName != "Ben Sample" {
		t.Fatalf("renamed: %+v", kept)
	}
	// With the new password, any change goes.
	moved := blank
	moved.SMTPHost, moved.IMAPHost, moved.Password = "smtp.mail.yahoo.com", "imap.mail.yahoo.com", "yahoo-app-password"
	if _, err := s.SetMailbox("ben", moved); err != nil {
		t.Fatal(err)
	}
	if kept, _ := s.mailbox("ben"); kept.Password != "yahoo-app-password" {
		t.Fatalf("moved: %+v", kept)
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

	untrusted, _ := newTestService(t, Transport{Timeout: 5 * time.Second, AllowPrivate: true})
	if _, err := untrusted.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	check, _ = untrusted.CheckMailbox(context.Background(), "ben")
	if check.SMTP.OK || !strings.Contains(check.SMTP.Problem, "证书不可信") || !strings.Contains(check.IMAP.Problem, "证书不可信") {
		t.Fatalf("untrusted certificate: %+v", check)
	}
}

// A member names their own mail servers; the Product Service still only
// connects to public addresses, so the NAS and the home network cannot be
// probed through a mailbox check or a letter.
func TestMailServersMustBePublic(t *testing.T) {
	for address, public := range map[string]bool{
		"8.8.8.8": true, "2607:f8b0:4005::1": true,
		"127.0.0.1": false, "10.1.2.3": false, "172.16.0.9": false, "192.168.1.20": false, "100.64.0.1": false,
		"169.254.1.1": false, "0.0.0.0": false, "198.51.100.7": false, "255.255.255.255": false, "224.0.0.1": false,
		"::1": false, "fe80::1": false, "fd00::1": false, "::ffff:192.168.1.20": false, "2001:db8::1": false, "64:ff9b::a00:1": false,
	} {
		if got := publicAddress(netip.MustParseAddr(address)); got != public {
			t.Errorf("publicAddress(%s) = %v", address, got)
		}
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	port := listener.Addr().(*net.TCPAddr).Port
	s, _ := newTestService(t, Transport{Timeout: 5 * time.Second})
	m := Mailbox{Address: "ben@mail.test", Username: "ben@mail.test", Password: "test-app-password",
		SMTPHost: "localhost", SMTPPort: port, SMTPSecurity: SecurityTLS, IMAPHost: "127.0.0.1", IMAPPort: port}
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	check, err := s.CheckMailbox(context.Background(), "ben")
	if err != nil || check.SMTP.OK || check.IMAP.OK || !strings.Contains(check.SMTP.Problem, "localhost 指向这台 NAS") ||
		!strings.Contains(check.IMAP.Problem, "只连公网") {
		t.Fatalf("check of a home address = %+v, %v", check, err)
	}
	_ = listener.(*net.TCPListener).SetDeadline(time.Now().Add(200 * time.Millisecond))
	if conn, err := listener.Accept(); err == nil {
		_ = conn.Close()
		t.Fatal("the check connected to a home address")
	}
}

// A provider that takes a letter and then drops the connection at QUIT has
// still taken it: the letter counts as sent, so it is not offered again.
func TestLetterTakenBeforeQuitCountsAsSent(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	var taken atomic.Int32
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.quitDropper(t, &taken)
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	_, result := confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if taken.Load() != 1 || !strings.Contains(result, "已发出 1 封") {
		t.Fatalf("taken %d: %s", taken.Load(), result)
	}
	expectCase(t, s, ben.ID, "truthfinder", StateSubmitted, "")
}

// A connection that drops after the whole letter went out, before the server
// answers, leaves it unknown whether the letter was taken: it reads
// "可能已寄出", keeps its Message-ID, the rest of the batch goes on, and no
// later card sends it again. Only a server that says no takes it back.
func TestAnAnswerLostAfterTheLetterIsNotARefusal(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	var taken atomic.Int32
	said := ""
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, &taken, func() string { return said })
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"profile": "self", "brokers": []string{"truthfinder", "zoominfo", "nuwber"}}
	_, result := confirm(t, s, "ben", ToolSendLetters, args, nil)
	// The rest of the batch waits: it is not sent into the same silence.
	if taken.Load() != 1 || !strings.Contains(result, "可能已发出 1 封") || !strings.Contains(result, "没发出 2 封") ||
		strings.Count(result, "前一封没等到答复，没有寄") != 2 {
		t.Fatalf("taken %d: %s", taken.Load(), result)
	}
	expectCase(t, s, ben.ID, "truthfinder", StateSubmitted, "")
	cases, err := s.cases(ben.ID)
	if err != nil || !cases["truthfinder"].Unconfirmed || cases["truthfinder"].MessageID == "" || cases["zoominfo"] != nil || cases["nuwber"] != nil {
		t.Fatalf("cases %+v, %v", cases, err)
	}
	refused(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, "已经发过")
	if n := len(s.sent["ben"]); n != 1 {
		t.Fatalf("%d letters count towards the day's limit", n)
	}

	// They can still go once the server answers.
	said = "250 2.0.0 queued"
	args["brokers"] = []string{"zoominfo", "nuwber"}
	if _, result = confirm(t, s, "ben", ToolSendLetters, args, nil); taken.Load() != 3 || !strings.Contains(result, "已发出 2 封") {
		t.Fatalf("taken %d: %s", taken.Load(), result)
	}

	said = "554 5.7.1 not here"
	args["brokers"] = []string{"intelius"}
	if _, result = settle(t, s, "ben", ToolSendLetters, args); !strings.Contains(result, "没发出 1 封") || strings.Contains(result, "可能") {
		t.Fatalf("refused: %s", result)
	}
	if cases, err = s.cases(ben.ID); err != nil || cases["intelius"] != nil {
		t.Fatalf("a refused letter left %+v, %v", cases["intelius"], err)
	}
}

// A letter that breaks off before its end was not sent, whatever the size.
func TestALetterThatBreaksOffWasNotSent(t *testing.T) {
	fake := newFakeMail(t)
	listener, err := tls.Listen("tcp", "127.0.0.1:0", fake.server)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		r := bufio.NewReader(conn)
		_, _ = io.WriteString(conn, "220 localhost ESMTP\r\n")
		for _, answer := range []string{"250-localhost\r\n250 AUTH PLAIN", "235 ok", "250 ok", "250 ok", "354 go ahead"} {
			_, _ = r.ReadString('\n')
			_, _ = io.WriteString(conn, answer+"\r\n")
		}
		_, _ = r.ReadString('\n')
	}()
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = listener.Addr().(*net.TCPAddr).Port
	err = fake.transport().Send(context.Background(), &m, "privacy@broker.test", "", bytes.Repeat([]byte("one more line\r\n"), 1<<20))
	if err == nil || isUnanswered(err) {
		t.Fatalf("err = %v, want one that says it was not sent", err)
	}
}

// An IMAP server that stops answering holds neither a mailbox check nor a
// read of the inbox past their time, and checks asked for while one runs
// share it.
func TestStalledIMAPServerIsCutOff(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	var conns atomic.Int32
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.IMAPPort = fake.hangingIMAP(t, &conns)
	transport := fake.transport()
	transport.Timeout = time.Second
	s, _ := newTestService(t, transport)
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}

	began := time.Now()
	checks := make(chan MailboxCheck, 5)
	ask := func() {
		check, err := s.CheckMailbox(ctx, "ben")
		if err != nil {
			t.Error(err)
		}
		checks <- check
	}
	go ask()
	for deadline := time.Now().Add(10 * time.Second); conns.Load() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the check never reached the IMAP server")
		}
	}
	for range 4 {
		go ask()
	}
	for range 5 {
		if check := <-checks; !check.SMTP.OK || check.IMAP.OK || !strings.Contains(check.IMAP.Problem, "超时") {
			t.Fatalf("check = %+v", check)
		}
	}
	if elapsed := time.Since(began); elapsed > 10*time.Second {
		t.Fatalf("the checks took %v", elapsed)
	}
	if n := conns.Load(); n != 1 {
		t.Fatalf("five checks opened %d IMAP connections", n)
	}

	quick := fake.transport()
	quick.Timeout = 300 * time.Millisecond
	began = time.Now()
	_, err := quick.Read(ctx, &m, inboxState{}, start, 0, func([]byte) bool { return true }, func(fetched) bool { return true })
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(began) > 10*time.Second {
		t.Fatalf("read of a stalled inbox: %v after %v", err, time.Since(began))
	}
}
