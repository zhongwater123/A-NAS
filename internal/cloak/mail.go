package cloak

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// Mailbox is a member's own mail account: letters go out from it and the
// replies are read from its inbox. The password is an app password the
// member made for this; it is never returned.
type Mailbox struct {
	Address      string `json:"address"`
	DisplayName  string `json:"display_name,omitempty"`
	Username     string `json:"username"`
	Password     string `json:"password"`
	SMTPHost     string `json:"smtp_host"`
	SMTPPort     int    `json:"smtp_port"`
	SMTPSecurity string `json:"smtp_security"`
	IMAPHost     string `json:"imap_host"`
	IMAPPort     int    `json:"imap_port"`
	// TrustedAuthServID is the authserv-id the member's provider writes in
	// Authentication-Results (mx.google.com for Gmail). Empty believes no
	// pass: a reply then counts only when it cites the letter.
	TrustedAuthServID string    `json:"trusted_authserv_id,omitempty"`
	Updated           time.Time `json:"updated"`
}

// SMTP security modes: implicit TLS (465) or STARTTLS (587). Plain text is
// not offered.
const (
	SecurityTLS      = "tls"
	SecurityStartTLS = "starttls"
)

// MailboxView is a mailbox as an API shows it: everything but the password.
type MailboxView struct {
	Address           string    `json:"address"`
	DisplayName       string    `json:"displayName,omitempty"`
	Username          string    `json:"username"`
	SMTPHost          string    `json:"smtpHost"`
	SMTPPort          int       `json:"smtpPort"`
	SMTPSecurity      string    `json:"smtpSecurity"`
	IMAPHost          string    `json:"imapHost"`
	IMAPPort          int       `json:"imapPort"`
	TrustedAuthServID string    `json:"trustedAuthServId,omitempty"`
	Updated           time.Time `json:"updated"`
}

func (m *Mailbox) view() MailboxView {
	return MailboxView{Address: m.Address, DisplayName: m.DisplayName, Username: m.Username, SMTPHost: m.SMTPHost, SMTPPort: m.SMTPPort,
		SMTPSecurity: m.SMTPSecurity, IMAPHost: m.IMAPHost, IMAPPort: m.IMAPPort, TrustedAuthServID: m.TrustedAuthServID, Updated: m.Updated}
}

func (m *Mailbox) check() error {
	var problems []string
	if !emailPattern.MatchString(m.Address) {
		problems = append(problems, "address is not an email address")
	}
	if m.Username == "" || m.Password == "" {
		problems = append(problems, "username and password are required")
	}
	if m.SMTPHost == "" || m.IMAPHost == "" {
		problems = append(problems, "smtp_host and imap_host are required")
	}
	if m.SMTPPort <= 0 || m.SMTPPort > 65535 || m.IMAPPort <= 0 || m.IMAPPort > 65535 {
		problems = append(problems, "ports must be between 1 and 65535")
	}
	if m.SMTPSecurity != SecurityTLS && m.SMTPSecurity != SecurityStartTLS {
		problems = append(problems, "smtp_security must be tls or starttls")
	}
	if len(m.DisplayName) > maxField || strings.ContainsAny(m.DisplayName+m.Address, "\r\n") {
		problems = append(problems, "display_name is too long or has line breaks")
	}
	if len(problems) > 0 {
		return fmt.Errorf("%w: %s", ErrInvalid, strings.Join(problems, "; "))
	}
	return nil
}

func (s *Service) mailboxPath(account string) string {
	return filepath.Join(s.dir, "mailboxes", account+".json")
}

// sameAccount reports whether m logs in where old does: the same address,
// user name and servers.
func sameAccount(old, m *Mailbox) bool {
	return strings.EqualFold(old.Address, m.Address) && old.Username == m.Username &&
		strings.EqualFold(old.SMTPHost, m.SMTPHost) && old.SMTPPort == m.SMTPPort && old.SMTPSecurity == m.SMTPSecurity &&
		strings.EqualFold(old.IMAPHost, m.IMAPHost) && old.IMAPPort == m.IMAPPort
}

// sameInbox reports whether two accounts read the same inbox. How far an
// inbox was read means nothing in another: two accounts may have the same
// UIDVALIDITY.
func sameInbox(old, m *Mailbox) bool {
	return strings.EqualFold(old.Address, m.Address) && old.Username == m.Username &&
		strings.EqualFold(old.IMAPHost, m.IMAPHost) && old.IMAPPort == m.IMAPPort
}

// SetMailbox keeps a member's mail account.
func (s *Service) SetMailbox(account string, m Mailbox) (MailboxView, error) {
	if !accountPattern.MatchString(account) {
		return MailboxView{}, ErrNotFound
	}
	old, oldErr := s.mailbox(account)
	if m.Password == "" && oldErr == nil {
		// Changing the name the brokers see or the verification server
		// does not ask for the password again. A password is never sent to
		// another server or account than the one it was given for.
		if !sameAccount(old, &m) {
			return MailboxView{}, invalid("换了邮箱地址、用户名或服务器，要重新填应用专用密码：旧密码不会发给新的服务器")
		}
		m.Password = old.Password
	}
	if err := m.check(); err != nil {
		return MailboxView{}, err
	}
	m.Updated = s.now()
	//nolint:gosec // G117: the member's own mailbox file (0600, never returned by the API) is where its password is kept.
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return MailboxView{}, err
	}
	s.noticesMu.Lock()
	defer s.noticesMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Join(s.dir, "mailboxes"), 0o700); err != nil {
		return MailboxView{}, err
	}
	if err := atomicfile.Write(s.mailboxPath(account), data, 0o600); err != nil {
		return MailboxView{}, err
	}
	// The missing-mailbox notice has the same key every time: forgetting
	// it here tells the member again if the mailbox goes away later.
	if err := s.forgetNotice(account, noticeKey(TodoItem{Kind: TodoMailbox})); err != nil {
		s.logger.Warn("cloak: forget the mailbox notice", "account", account, "error", err)
	}
	if oldErr == nil && !sameInbox(old, &m) {
		_ = os.Remove(s.inboxStatePath(account))
	}
	// A new password or server may well read again: the next read says.
	if state := s.readState(account); state.Failures > 0 {
		state.Failures, state.FailedSince, state.Problem, state.Trouble = 0, time.Time{}, "", ""
		if data, err := json.Marshal(state); err == nil {
			_ = atomicfile.Write(s.inboxStatePath(account), data, 0o600)
		}
	}
	return m.view(), nil
}

// MailboxOf returns a member's mail account without its password;
// ErrNotFound when they have none.
func (s *Service) MailboxOf(account string) (MailboxView, error) {
	m, err := s.mailbox(account)
	if err != nil {
		return MailboxView{}, err
	}
	return m.view(), nil
}

// DeleteMailbox forgets a member's mail account and where its inbox was read to.
func (s *Service) DeleteMailbox(account string) error {
	if !accountPattern.MatchString(account) {
		return ErrNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(s.mailboxPath(account))
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	_ = os.Remove(s.inboxStatePath(account))
	return err
}

func (s *Service) mailbox(account string) (*Mailbox, error) {
	if !accountPattern.MatchString(account) {
		return nil, ErrNotFound
	}
	data, err := os.ReadFile(s.mailboxPath(account))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var m Mailbox
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("mailbox of %s: %w", account, err)
	}
	return &m, nil
}

// Letter is one request letter as the card showed it and as it was sent.
type Letter struct {
	Broker     string `json:"broker"`
	BrokerName string `json:"broker_name"`
	To         string `json:"to"`
	CC         string `json:"cc,omitempty"`
	From       string `json:"from"`
	Subject    string `json:"subject"`
	Body       string `json:"body"`
	Pack       string `json:"pack"`
	PackVer    string `json:"pack_version"`
	Template   string `json:"template"`
	Universal  bool   `json:"universal"`
	// Disclosed names what the letter tells the broker about the person.
	Disclosed []string `json:"disclosed"`
	MessageID string   `json:"message_id,omitempty"`
	// Kind is LetterAppeal for an appeal; empty for the request itself.
	Kind string `json:"kind,omitempty"`
	// InReplyTo is the Message-ID of the letter an appeal answers, so that
	// the broker's system and the replies keep to one thread.
	InReplyTo string `json:"in_reply_to,omitempty"`
}

// LetterAppeal marks an appeal of a broker's refusal.
const LetterAppeal = "appeal"

// compose writes the letter as a message.
func compose(letter Letter, displayName string, at time.Time, messageID string) ([]byte, error) {
	var h mail.Header
	h.SetDate(at)
	h.SetAddressList("From", []*mail.Address{{Name: displayName, Address: letter.From}})
	h.SetAddressList("To", []*mail.Address{{Name: letter.BrokerName, Address: letter.To}})
	if letter.CC != "" {
		h.SetAddressList("Cc", []*mail.Address{{Address: letter.CC}})
	}
	h.SetSubject(letter.Subject)
	h.Set("Message-Id", "<"+messageID+">")
	if letter.InReplyTo != "" {
		h.Set("In-Reply-To", "<"+letter.InReplyTo+">")
		h.Set("References", "<"+letter.InReplyTo+">")
	}
	h.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
	var buf bytes.Buffer
	w, err := mail.CreateSingleInlineWriter(&buf, h)
	if err != nil {
		return nil, err
	}
	if _, err := io.WriteString(w, letter.Body); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func newMessageID(from string) string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	_, domain, _ := strings.Cut(from, "@")
	return hex.EncodeToString(b[:]) + ".cloak@" + domain
}

// Transport sends and reads a member's mail. The real one dials the
// member's servers; tests trust their own certificate through TLS.
type Transport struct {
	// TLS is the client configuration; nil uses the system's roots.
	TLS *tls.Config
	// Timeout bounds dialing and each step of an exchange; sending one
	// letter takes at most sendRounds of them, reading an inbox readRounds.
	Timeout time.Duration
	// AllowPrivate lets tests reach their servers on the loopback. Otherwise
	// only public addresses are dialed, the range web search may reach: a
	// member names the servers, and the NAS itself and the home network are
	// not theirs to probe from the Product Service.
	AllowPrivate bool
}

// ErrMailAddress means a mail server's name led to an address that is not on
// the public internet: the NAS itself, the home network or a reserved range.
var ErrMailAddress = errors.New("the mail server is not on the public internet")

func (t Transport) dialer() *net.Dialer {
	dialer := &net.Dialer{Timeout: t.timeout()}
	if !t.AllowPrivate {
		dialer.Control = refusePrivate
	}
	return dialer
}

// refusePrivate runs for every address a dial tries, after the name is
// resolved, so a public name that resolves into the home network is refused
// as well.
func refusePrivate(_, address string, _ syscall.RawConn) error {
	addrPort, err := netip.ParseAddrPort(address)
	if err != nil || !publicAddress(addrPort.Addr()) {
		return ErrMailAddress
	}
	return nil
}

// reservedPrefixes are the ranges besides loopback, link-local, multicast
// and private ones that are not on the public internet; the same list as
// the web search unit's IPAddressDeny (deploy/systemd/system/anas-search.service).
var reservedPrefixes = func() []netip.Prefix {
	var prefixes []netip.Prefix
	for _, p := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
		"64:ff9b::/96", "100::/64", "2001::/23", "2001:db8::/32", "2002::/16"} {
		prefixes = append(prefixes, netip.MustParsePrefix(p))
	}
	return prefixes
}()

func publicAddress(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() {
		return false
	}
	for _, p := range reservedPrefixes {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

func (t Transport) tlsConfig(host string) *tls.Config {
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if t.TLS != nil {
		config = t.TLS.Clone()
	}
	config.ServerName = host
	return config
}

// readRounds and sendRounds are how many timeouts one read of an inbox and
// the sending of one letter may take in all.
const (
	readRounds = 10
	sendRounds = 3
)

// boundedConn keeps every deadline on a connection near: go-smtp sets its
// own, minutes long, for each command and clears them in between. Here none
// is further away than step or past until, and clearing one starts a step.
type boundedConn struct {
	net.Conn
	step  time.Duration
	until time.Time
}

func (c boundedConn) bound(t time.Time) time.Time {
	latest := time.Now().Add(c.step)
	if !c.until.IsZero() && c.until.Before(latest) {
		latest = c.until
	}
	if t.IsZero() || t.After(latest) {
		return latest
	}
	return t
}

func (c boundedConn) SetDeadline(t time.Time) error      { return c.Conn.SetDeadline(c.bound(t)) }
func (c boundedConn) SetReadDeadline(t time.Time) error  { return c.Conn.SetReadDeadline(c.bound(t)) }
func (c boundedConn) SetWriteDeadline(t time.Time) error { return c.Conn.SetWriteDeadline(c.bound(t)) }

func (t Transport) timeout() time.Duration {
	if t.Timeout > 0 {
		return t.Timeout
	}
	return 60 * time.Second
}

// smtpLogin dials the member's SMTP server, encrypted, and logs in. The
// connection ends at ctx's deadline.
func (t Transport) smtpLogin(ctx context.Context, m *Mailbox) (*smtp.Client, error) {
	address := net.JoinHostPort(m.SMTPHost, strconv.Itoa(m.SMTPPort))
	dialed, err := t.dialer().DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	until, _ := ctx.Deadline()
	conn := boundedConn{Conn: dialed, step: t.timeout(), until: until}
	_ = conn.SetDeadline(time.Time{})
	var client *smtp.Client
	if m.SMTPSecurity == SecurityTLS {
		tlsConn := tls.Client(conn, t.tlsConfig(m.SMTPHost))
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		client = smtp.NewClient(tlsConn)
	} else {
		client, err = smtp.NewClientStartTLS(conn, t.tlsConfig(m.SMTPHost))
		if err != nil {
			_ = conn.Close()
			return nil, err
		}
	}
	if err := client.Auth(sasl.NewPlainClient("", m.Username, m.Password)); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("%w: %v", ErrMailAuth, err)
	}
	return client, nil
}

// unansweredError is a message that went out whole and whose answer never
// came: the server may have taken it or not.
type unansweredError struct{ err error }

func (e unansweredError) Error() string { return e.err.Error() }
func (e unansweredError) Unwrap() error { return e.err }

// Send delivers one message from the member's own account. An
// unansweredError means it may have gone out; any other error that it did
// not.
func (t Transport) Send(ctx context.Context, m *Mailbox, to, cc string, message []byte) error {
	ctx, cancel := context.WithTimeout(ctx, sendRounds*t.timeout())
	defer cancel()
	client, err := t.smtpLogin(ctx, m)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	if err := client.Mail(m.Address, nil); err != nil {
		return err
	}
	if err := client.Rcpt(to, nil); err != nil {
		return err
	}
	// A copy the server will not take does not hold back the letter.
	if cc != "" {
		_ = client.Rcpt(cc, nil)
	}
	data, err := client.Data()
	if err != nil {
		return err
	}
	// Without its end the server drops a message, so one that breaks off
	// here was not sent. Closing data would write that end after half a
	// letter; closing the connection does not.
	if _, err := data.Write(message); err != nil {
		return err
	}
	if err := data.Close(); err != nil {
		if _, ok := errors.AsType[*smtp.SMTPError](err); ok {
			return err
		}
		return unansweredError{err}
	}
	// The server has taken the letter: a connection that drops at QUIT does
	// not undo that, and reporting it unsent would invite sending it twice.
	_ = client.Quit()
	return nil
}

// imapLogin dials the member's IMAP server over TLS and logs in; closing the
// client also ends a command that ctx cancelled.
func (t Transport) imapLogin(ctx context.Context, m *Mailbox) (*imapclient.Client, func(), error) {
	address := net.JoinHostPort(m.IMAPHost, strconv.Itoa(m.IMAPPort))
	client, err := imapclient.DialTLS(address, &imapclient.Options{TLSConfig: t.tlsConfig(m.IMAPHost), Dialer: t.dialer()})
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	done := func() {
		stop()
		_ = client.Close()
	}
	if err := client.Login(m.Username, m.Password).Wait(); err != nil {
		done()
		if ctx.Err() != nil {
			// A server that never answered did not refuse the password.
			return nil, nil, ctx.Err()
		}
		return nil, nil, fmt.Errorf("%w: %v", ErrMailAuth, err)
	}
	return client, done, nil
}

// Check logs in to the member's SMTP and IMAP servers and opens the inbox
// read-only, sending nothing and changing nothing: whether the settings work
// before any letter depends on them.
func (t Transport) Check(ctx context.Context, m *Mailbox) (smtpErr, imapErr error) {
	// Each server has one timeout: an SMTP server that stops answering
	// leaves the IMAP server its own.
	ctx, cancel := context.WithTimeout(ctx, 2*t.timeout())
	defer cancel()
	defer func() {
		if imapErr != nil && ctx.Err() != nil {
			imapErr = ctx.Err()
		}
	}()
	smtpCtx, smtpCancel := context.WithTimeout(ctx, t.timeout())
	defer smtpCancel()
	if client, err := t.smtpLogin(smtpCtx, m); err != nil {
		smtpErr = err
	} else {
		smtpErr = client.Quit()
		_ = client.Close()
	}
	client, done, err := t.imapLogin(ctx, m)
	if err != nil {
		return smtpErr, err
	}
	defer done()
	if _, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		return smtpErr, err
	}
	return smtpErr, client.Logout().Wait()
}

// MailboxCheck is how a check of a member's mailbox went, in their words.
type MailboxCheck struct {
	SMTP CheckResult `json:"smtp"`
	IMAP CheckResult `json:"imap"`
}

// CheckResult is one server's part of a check; Problem is empty when it worked.
type CheckResult struct {
	OK      bool   `json:"ok"`
	Problem string `json:"problem,omitempty"`
}

// CheckMailbox tries account's kept mailbox (MailboxCheck). One check per
// account runs at a time: a request that comes while one runs gets its
// answer, so repeated requests hold no more connections than one.
func (s *Service) CheckMailbox(ctx context.Context, account string) (MailboxCheck, error) {
	// Apart from the request that started it, so that one leaving does not
	// cut the check short for the others; Transport.Check bounds its time.
	result := s.checks.DoChan(account, func() (any, error) { return s.checkMailbox(context.WithoutCancel(ctx), account) })
	select {
	case r := <-result:
		check, _ := r.Val.(MailboxCheck)
		return check, r.Err
	case <-ctx.Done():
		return MailboxCheck{}, ctx.Err()
	}
}

func (s *Service) checkMailbox(ctx context.Context, account string) (MailboxCheck, error) {
	m, err := s.mailbox(account)
	if err != nil {
		return MailboxCheck{}, err
	}
	smtpErr, imapErr := s.transport.Check(ctx, m)
	return MailboxCheck{SMTP: checkResult(smtpErr, m.SMTPHost, m.SMTPPort), IMAP: checkResult(imapErr, m.IMAPHost, m.IMAPPort)}, nil
}

func checkResult(err error, host string, port int) CheckResult {
	if err == nil {
		return CheckResult{OK: true}
	}
	switch mailTrouble(err) {
	case troubleAuth:
		return CheckResult{Problem: "服务器不接受这个用户名和密码。多数邮箱要用专门生成的应用专用密码，而不是登录密码。"}
	case troubleAddress:
		return CheckResult{Problem: fmt.Sprintf("%s 指向这台 NAS、家里的网络或保留的网段。斗篷只连公网上的邮箱服务器，没有连接。", host)}
	case troubleCertificate:
		return CheckResult{Problem: "服务器的证书不可信，没有登录。请核对服务器地址。"}
	case troubleTimeout:
		return CheckResult{Problem: fmt.Sprintf("连接 %s:%d 超时。", host, port)}
	case troubleUnreachable:
		return CheckResult{Problem: fmt.Sprintf("连不上 %s:%d，请核对服务器地址和端口。", host, port)}
	default:
		return CheckResult{Problem: "服务器回答出错：" + err.Error()}
	}
}

// What went wrong with a member's mail server, as fixed codes: the member's
// own words for it name the server and may quote its answer, so only these
// reach the assistant's model (troubleWords).
const (
	troubleAuth        = "auth"
	troubleAddress     = "address"
	troubleCertificate = "certificate"
	troubleTimeout     = "timeout"
	troubleUnreachable = "unreachable"
	troubleRefused     = "refused"
	troubleAnswer      = "answer"
)

var troubleSentences = map[string]string{
	troubleAuth:        "邮箱服务器不接受用户名和密码",
	troubleAddress:     "邮箱服务器的地址不在公网上，没有连接",
	troubleCertificate: "邮箱服务器的证书不可信，没有登录",
	troubleTimeout:     "连接邮箱服务器超时",
	troubleUnreachable: "连不上邮箱服务器",
	troubleRefused:     "邮箱服务器拒收",
	troubleAnswer:      "邮箱服务器回答出错",
}

// troubleWords is a trouble in a fixed sentence, for the assistant.
func troubleWords(code string) string {
	if words, ok := troubleSentences[code]; ok {
		return words
	}
	return troubleSentences[troubleAnswer]
}

func mailTrouble(err error) string {
	var certificate *tls.CertificateVerificationError
	var dial *net.OpError
	var refused *smtp.SMTPError
	var timeout interface{ Timeout() bool }
	switch {
	case errors.Is(err, ErrMailAuth):
		return troubleAuth
	case errors.Is(err, ErrMailAddress):
		return troubleAddress
	case errors.As(err, &certificate):
		return troubleCertificate
	case errors.As(err, &timeout) && timeout.Timeout():
		return troubleTimeout
	case errors.As(err, &dial) && dial.Op == "dial":
		return troubleUnreachable
	case errors.As(err, &refused):
		return troubleRefused
	}
	return troubleAnswer
}

// ErrMailAuth reports that the member's mail server refused the password.
var ErrMailAuth = errors.New("the mail server refused the login")

// fetched is one message read from the inbox: its UID and whole content or,
// for one past the size limit, only the header fields read first and its size.
type fetched struct {
	UID    uint32
	Raw    []byte
	Header []byte
	Size   int64
}

// inboxState is how far a member's inbox was read.
type inboxState struct {
	UIDValidity uint32 `json:"uid_validity"`
	LastUID     uint32 `json:"last_uid"`
	// Failures counts the reads in a row that could not log in or read the
	// inbox, since FailedSince; Problem says why in the member's words, and
	// Trouble as a code, for the assistant.
	Failures    int       `json:"failures,omitempty"`
	FailedSince time.Time `json:"failed_since,omitzero"`
	Problem     string    `json:"problem,omitempty"`
	Trouble     string    `json:"trouble,omitempty"`
}

// readFailures is how many failed reads in a row, ten minutes apart, tell
// the member: one may be the network, two are the mailbox.
const readFailures = 2

func (s *Service) readState(account string) inboxState {
	var state inboxState
	if data, err := os.ReadFile(s.inboxStatePath(account)); err == nil {
		_ = json.Unmarshal(data, &state)
	}
	return state
}

func (s *Service) inboxStatePath(account string) string {
	return filepath.Join(s.dir, "imap", account+".json")
}

// headerFields are what a message's header is read for before deciding
// whether its body is downloaded.
var headerFields = []string{"From", "Subject", "Message-Id", "In-Reply-To", "References", "Date"}

// Read opens the member's inbox read-only (EXAMINE), takes the headers of
// the messages after from.LastUID (or since since, when the inbox is new to
// A-NAS or its UIDVALIDITY changed), and downloads with BODY.PEEK only those
// wanted says to. Nothing in the mailbox changes: no flag is set, nothing
// moves. visit gets each downloaded message in UID order and returns false
// to stop there; the returned state is how far it got. A message larger than
// limit is not downloaded: visit gets its header fields and size. A server
// that stops answering ends the read after readRounds timeouts in all; the
// next poll goes on from the state returned.
func (t Transport) Read(ctx context.Context, m *Mailbox, from inboxState, since time.Time, limit int64,
	wanted func(header []byte) bool, visit func(fetched) bool) (inboxState, error) {
	ctx, cancel := context.WithTimeout(ctx, readRounds*t.timeout())
	defer cancel()
	client, done, err := t.imapLogin(ctx, m)
	if err != nil {
		return from, err
	}
	defer done()
	selected, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return from, err
	}
	state := from
	criteria := &imap.SearchCriteria{}
	if state.UIDValidity != selected.UIDValidity || state.LastUID == 0 {
		state = inboxState{UIDValidity: selected.UIDValidity}
		criteria.Since = since
	} else {
		var set imap.UIDSet
		set.AddRange(imap.UID(state.LastUID+1), 0)
		criteria.UID = []imap.UIDSet{set}
	}
	found, err := client.UIDSearch(criteria, nil).Wait()
	if err != nil {
		return from, err
	}
	var uids []imap.UID
	for _, uid := range found.AllUIDs() {
		// "n:*" includes the last message even when it is older than n.
		if uint32(uid) > state.LastUID {
			uids = append(uids, uid)
		}
	}
	if len(uids) == 0 {
		return state, client.Logout().Wait()
	}
	headerSection := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: headerFields, Peek: true}
	headers, err := client.Fetch(imap.UIDSetNum(uids...), &imap.FetchOptions{UID: true, RFC822Size: true,
		BodySection: []*imap.FetchItemBodySection{headerSection}}).Collect()
	if err != nil {
		return from, err
	}
	byUID := map[imap.UID][]byte{}
	sizes := map[imap.UID]int64{}
	for _, msg := range headers {
		byUID[msg.UID] = msg.FindBodySection(headerSection)
		sizes[msg.UID] = msg.RFC822Size
	}
	whole := &imap.FetchItemBodySection{Peek: true}
	for _, uid := range uids {
		if ctx.Err() != nil {
			return state, ctx.Err()
		}
		if !wanted(byUID[uid]) {
			state.LastUID = uint32(uid)
			continue
		}
		if limit > 0 && sizes[uid] > limit {
			if !visit(fetched{UID: uint32(uid), Header: byUID[uid], Size: sizes[uid]}) {
				return state, client.Logout().Wait()
			}
			state.LastUID = uint32(uid)
			continue
		}
		msgs, err := client.Fetch(imap.UIDSetNum(uid), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{whole}}).Collect()
		if err != nil {
			return state, err
		}
		if len(msgs) == 0 {
			state.LastUID = uint32(uid)
			continue
		}
		if !visit(fetched{UID: uint32(uid), Raw: msgs[0].FindBodySection(whole)}) {
			return state, client.Logout().Wait()
		}
		state.LastUID = uint32(uid)
	}
	return state, client.Logout().Wait()
}
