package cloak

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"log/slog"
	"math/big"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

// The tests reach only these local fake servers: a TLS SMTP server that
// keeps what it is given and delivers nothing, and an in-memory IMAP server.
// Every person, address and mailbox in them is made up.

// fakeClock is a clock the tests move.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// sentMail is one message the fake SMTP server accepted.
type sentMail struct {
	User string
	From string
	To   []string
	Data []byte
}

// fakeMail is a mail provider on 127.0.0.1 with a self-signed certificate.
type fakeMail struct {
	// refuse are recipients the server answers 550.
	refuse map[string]bool
	// taken runs when the server has a message, before it answers 250.
	taken        func()
	client       *tls.Config
	server       *tls.Config
	smtpTLS      int
	smtpStartTLS int
	imapPort     int
	mem          *imapmemserver.Server

	mu        sync.Mutex
	isDown    bool
	passwords map[string]string
	users     map[string]*imapmemserver.User
	sent      []sentMail
}

func newFakeMail(t *testing.T) *fakeMail {
	t.Helper()
	serverTLS, clientTLS := testCertificate(t)
	f := &fakeMail{client: clientTLS, server: serverTLS, mem: imapmemserver.New(), passwords: map[string]string{}, users: map[string]*imapmemserver.User{}}

	smtpServer := smtp.NewServer(smtpBackend{f})
	smtpServer.Domain = "localhost"
	smtpServer.TLSConfig = serverTLS
	smtpServer.ReadTimeout, smtpServer.WriteTimeout = 10*time.Second, 10*time.Second
	implicit, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = smtpServer.Serve(implicit) }()
	go func() { _ = smtpServer.Serve(plain) }()
	f.smtpTLS, f.smtpStartTLS = implicit.Addr().(*net.TCPAddr).Port, plain.Addr().(*net.TCPAddr).Port

	imapServer := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.isDown {
				return nil, nil, errors.New("down for maintenance")
			}
			return f.mem.NewSession(), nil, nil
		},
		Caps:      imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapIMAP4rev2: {}},
		TLSConfig: serverTLS,
		Logger:    discardLogger{},
	})
	imapListener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = imapServer.Serve(imapListener) }()
	f.imapPort = imapListener.Addr().(*net.TCPAddr).Port

	t.Cleanup(func() {
		_ = smtpServer.Close()
		_ = imapServer.Close()
	})
	return f
}

type discardLogger struct{}

func (discardLogger) Printf(string, ...any) {}

func (f *fakeMail) transport() Transport {
	return Transport{TLS: f.client, Timeout: 10 * time.Second, AllowPrivate: true}
}

// mailbox opens an account at the provider and returns the member's
// settings for it.
func (f *fakeMail) mailbox(address, displayName string) Mailbox {
	password := "app-password-" + strings.SplitN(address, "@", 2)[0]
	user := imapmemserver.NewUser(address, password)
	_ = user.Create("INBOX", nil)
	f.mem.AddUser(user)
	f.mu.Lock()
	f.passwords[address] = password
	f.users[address] = user
	f.mu.Unlock()
	return Mailbox{Address: address, DisplayName: displayName, Username: address, Password: password,
		SMTPHost: "127.0.0.1", SMTPPort: f.smtpTLS, SMTPSecurity: SecurityTLS,
		IMAPHost: "127.0.0.1", IMAPPort: f.imapPort, TrustedAuthServID: "mx.mail.test"}
}

// down has the IMAP server turn every connection away, or stop doing so.
func (f *fakeMail) down(is bool) {
	f.mu.Lock()
	f.isDown = is
	f.mu.Unlock()
}

// deliver puts a message in a member's inbox as their provider received it.
func (f *fakeMail) deliver(t *testing.T, address string, raw []byte, at time.Time) {
	t.Helper()
	f.mu.Lock()
	user := f.users[address]
	f.mu.Unlock()
	if _, err := user.Append("INBOX", bytes.NewReader(raw), &imap.AppendOptions{Time: at}); err != nil {
		t.Fatal(err)
	}
}

// sentTo returns the messages accepted for a recipient.
func (f *fakeMail) sentTo(to string) []sentMail {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []sentMail
	for _, m := range f.sent {
		for _, rcpt := range m.To {
			if rcpt == to {
				out = append(out, m)
			}
		}
	}
	return out
}

func (f *fakeMail) sentCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sent)
}

// seenFlags counts the messages of a member's inbox that carry \Seen: the
// cloak must read without marking anything.
func (f *fakeMail) seenFlags(t *testing.T, address string) (total, seen int) {
	t.Helper()
	f.mu.Lock()
	password := f.passwords[address]
	f.mu.Unlock()
	client, err := imapclient.DialTLS("127.0.0.1:"+strconv.Itoa(f.imapPort), &imapclient.Options{TLSConfig: f.client})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()
	if err := client.Login(address, password).Wait(); err != nil {
		t.Fatal(err)
	}
	selected, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		t.Fatal(err)
	}
	if selected.NumMessages == 0 {
		return 0, 0
	}
	var set imap.SeqSet
	set.AddRange(1, selected.NumMessages)
	msgs, err := client.Fetch(set, &imap.FetchOptions{Flags: true}).Collect()
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range msgs {
		total++
		for _, flag := range msg.Flags {
			if flag == imap.FlagSeen {
				seen++
			}
		}
	}
	return total, seen
}

type smtpBackend struct{ f *fakeMail }

func (b smtpBackend) NewSession(*smtp.Conn) (smtp.Session, error) { return &smtpSession{f: b.f}, nil }

type smtpSession struct {
	f    *fakeMail
	user string
	from string
	to   []string
}

func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain} }

func (s *smtpSession) Auth(string) (sasl.Server, error) {
	return sasl.NewPlainServer(func(_, username, password string) error {
		s.f.mu.Lock()
		defer s.f.mu.Unlock()
		if want, ok := s.f.passwords[username]; !ok || want != password {
			return errors.New("invalid credentials")
		}
		s.user = username
		return nil
	}), nil
}

func (s *smtpSession) Mail(from string, _ *smtp.MailOptions) error {
	if s.user == "" {
		return &smtp.SMTPError{Code: 530, Message: "authentication required"}
	}
	if from != s.user {
		return &smtp.SMTPError{Code: 553, Message: "sender is not the signed-in account"}
	}
	s.from = from
	return nil
}

func (s *smtpSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	if s.f.refuse[to] {
		return &smtp.SMTPError{Code: 550, EnhancedCode: smtp.EnhancedCode{5, 1, 1}, Message: "no such user"}
	}
	s.to = append(s.to, to)
	return nil
}

func (s *smtpSession) Data(r io.Reader) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	s.f.mu.Lock()
	s.f.sent = append(s.f.sent, sentMail{User: s.user, From: s.from, To: s.to, Data: data})
	taken := s.f.taken
	s.f.mu.Unlock()
	if taken != nil {
		taken()
	}
	return nil
}

func (s *smtpSession) Reset()        { s.from, s.to = "", nil }
func (s *smtpSession) Logout() error { return nil }

// testCertificate makes a self-signed certificate for 127.0.0.1.
func testCertificate(t *testing.T) (server, client *tls.Config) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "cloak test mail"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:              []string{"localhost"},
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parsed)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12},
		&tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
}

// message writes a raw message; header lines come first in the order given,
// as a receiving server prepends its own.
func rawMail(headers []string, body string) []byte {
	var b strings.Builder
	for _, h := range headers {
		b.WriteString(h + "\r\n")
	}
	b.WriteString("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n")
	b.WriteString(strings.ReplaceAll(body, "\n", "\r\n"))
	b.WriteString("\r\n")
	return []byte(b.String())
}

func header(name, value string) string { return name + ": " + value }

func dateHeader(at time.Time) string { return header("Date", at.Format(time.RFC1123Z)) }

func messageIDHeader(id string) string { return header("Message-ID", "<"+id+">") }

// tinyPNG is a 1×1 picture standing for a DROP screenshot.
func tinyPNG(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// closedPort is a port on 127.0.0.1 that nothing listens on.
func (f *fakeMail) closedPort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}

// quitDropper is a flakySMTP that takes every message and drops the
// connection only at QUIT.
func (f *fakeMail) quitDropper(t *testing.T, taken *atomic.Int32) int {
	t.Helper()
	return f.flakySMTP(t, taken, func() string { return "250 2.0.0 queued" })
}

// flakySMTP is an SMTP server over TLS that reads every message to its end,
// counting them in taken, and then says what answer returns, or drops the
// connection when that is empty. It never answers QUIT. It returns the
// server's port.
func (f *fakeMail) flakySMTP(t *testing.T, taken *atomic.Int32, answer func() string) int {
	t.Helper()
	listener, err := tls.Listen("tcp", "127.0.0.1:0", f.server)
	if err != nil {
		t.Fatal(err)
	}
	serve := func(conn net.Conn) {
		defer func() { _ = conn.Close() }()
		r := bufio.NewReader(conn)
		say := func(lines ...string) { _, _ = io.WriteString(conn, strings.Join(lines, "\r\n")+"\r\n") }
		say("220 localhost ESMTP")
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			switch command := strings.ToUpper(strings.TrimSpace(line)); {
			case strings.HasPrefix(command, "EHLO"):
				say("250-localhost", "250 AUTH PLAIN")
			case strings.HasPrefix(command, "AUTH"):
				say("235 2.7.0 accepted")
			case command == "DATA":
				say("354 go ahead")
				for line != ".\r\n" {
					if line, err = r.ReadString('\n'); err != nil {
						return
					}
				}
				taken.Add(1)
				said := answer()
				if said == "" {
					return
				}
				say(said)
			case command == "QUIT":
				return
			default:
				say("250 ok")
			}
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serve(conn)
		}
	}()
	t.Cleanup(func() { _ = listener.Close() })
	return listener.Addr().(*net.TCPAddr).Port
}

// hangingIMAP is an IMAP server over TLS that greets and then never answers,
// counting its connections in conns. It returns the server's port.
func (f *fakeMail) hangingIMAP(t *testing.T, conns *atomic.Int32) int {
	t.Helper()
	listener, err := tls.Listen("tcp", "127.0.0.1:0", f.server)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conns.Add(1)
			go func() {
				defer func() { _ = conn.Close() }()
				if _, err := io.WriteString(conn, "* OK IMAP4rev1 ready\r\n"); err == nil {
					_, _ = io.Copy(io.Discard, conn)
				}
			}()
		}
	}()
	t.Cleanup(func() { _ = listener.Close() })
	return listener.Addr().(*net.TCPAddr).Port
}
