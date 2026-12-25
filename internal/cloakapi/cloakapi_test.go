package cloakapi_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/assistantapi"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/cloakapi"
)

func newAPI(t *testing.T) *cloakapi.API {
	t.Helper()
	api, _ := newAPIAndService(t)
	return api
}

func newAPIAndService(t *testing.T) (*cloakapi.API, *cloak.Service) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cloak.New(cloak.Options{Dir: t.TempDir(), Logger: logger, ChildProfiles: true})
	if err != nil {
		t.Fatal(err)
	}
	return cloakapi.New(service, logger), service
}

// fill is the member filling in a profile on the settings page.
func fill(t *testing.T, service *cloak.Service, account string, form cloak.ProfileForm) *cloak.Profile {
	t.Helper()
	consent, err := service.ConsentFor(account, form)
	if err != nil {
		t.Fatal(err)
	}
	p, err := service.SaveProfile(account, form, consent)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// call is one call of the member's assistant on the companion socket.
func call(t *testing.T, api *cloakapi.API, account, path, body string) map[string]any {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	api.ServeAssistant(recorder, request, account)
	if recorder.Code != http.StatusOK {
		t.Fatalf("%s = %d %s", path, recorder.Code, recorder.Body.String())
	}
	var answer map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestConfirmedTools(t *testing.T) {
	api := newAPI(t)
	for tool, want := range map[string]bool{
		"mcp__anas__cloak_send_letters": true, "mcp__anas__cloak_save_profile": false, "mcp__anas__cloak_record_drop": true,
		"mcp__anas__cloak_review_reply": true, "mcp__anas__cloak_withdraw_consent": true, "mcp__anas__cloak_send_appeal": true,
		"mcp__anas__cloak_status": false, "mcp__anas__submit_changes": false, "cloak_send_letters": false, "mcp__other__cloak_send_letters": false,
	} {
		if api.Confirmed(tool) != want {
			t.Errorf("Confirmed(%s) = %v", tool, !want)
		}
	}
}

func TestACardRunsOnceThroughTheTool(t *testing.T) {
	api, service := newAPIAndService(t)
	ctx := context.Background()
	fill(t, service, "ben", cloak.ProfileForm{Name: "Ben Sample", State: "TX"})
	args := `{"profile":"self"}`
	apply := `{"tool":"mcp__anas__cloak_withdraw_consent","args":` + args + `}`

	if got := call(t, api, "ben", "/cloak/apply", apply)["result"]; !strings.HasPrefix(got.(string), "没有执行") {
		t.Fatalf("applied without a card: %v", got)
	}
	change, err := api.Prepare(ctx, "ben", assistantapi.Submission{Tool: "mcp__anas__cloak_withdraw_consent", Args: json.RawMessage(args)})
	if err != nil || change.Status != "awaiting" || !strings.Contains(string(change.Raw), "Ben Sample") {
		t.Fatalf("prepared %+v %s, %v", change, change.Raw, err)
	}
	if _, err := api.Get(ctx, "ava", change.ID); !errors.Is(err, assistantapi.ErrChangeNotFound) {
		t.Fatalf("another member read the card: %v", err)
	}
	if _, err := api.Decide(ctx, "ben", change.ID, assistantapi.Approve); err != nil {
		t.Fatal(err)
	}
	if _, err := api.Decide(ctx, "ben", change.ID, assistantapi.Reject); !errors.Is(err, assistantapi.ErrChangeDecided) {
		t.Fatalf("decided twice: %v", err)
	}
	if got := call(t, api, "ben", "/cloak/apply", apply)["result"]; !strings.Contains(got.(string), "已撤回") {
		t.Fatalf("approved call: %v", got)
	}
	if got, _ := api.Get(ctx, "ben", change.ID); got.Status != "applied" {
		t.Fatalf("card after the tool ran: %+v", got)
	}
	// The profile is filled in on the settings page, not through a card.
	if _, err := api.Prepare(ctx, "ben", assistantapi.Submission{Tool: "mcp__anas__cloak_save_profile", Args: json.RawMessage(`{"name":"Ben Sample","state":"TX"}`)}); !errors.Is(err, assistantapi.ErrInvalidSubmission) {
		t.Fatalf("a profile through the assistant: %v", err)
	}

	// A call that cannot be carried out gets no card, and its tool says why.
	fill(t, service, "cal", cloak.ProfileForm{Name: "Cal Sample", State: "TX"})
	letters := `{"profile":"self","brokers":["truthfinder"]}`
	if _, err := api.Prepare(ctx, "cal", assistantapi.Submission{Tool: "mcp__anas__cloak_send_letters", Args: json.RawMessage(letters)}); !errors.Is(err, assistantapi.ErrInvalidSubmission) {
		t.Fatalf("letters without a mailbox: %v", err)
	}
	if got := call(t, api, "cal", "/cloak/apply", `{"tool":"mcp__anas__cloak_send_letters","args":`+letters+`}`)["result"]; !strings.Contains(got.(string), "邮箱") {
		t.Fatalf("the tool does not say why: %v", got)
	}
	if got := call(t, api, "cal", "/cloak/apply", `{"tool":"mcp__anas__cloak_record_drop","args":{},"attachment":"%%%"}`); got["error"] == nil {
		t.Fatalf("a broken attachment was taken: %v", got)
	}
}

func TestReadOnlyCalls(t *testing.T) {
	api, service := newAPIAndService(t)
	fill(t, service, "ben", cloak.ProfileForm{Name: "Ben Sample", State: "TX"})

	status := call(t, api, "ben", "/cloak/status", `{}`)
	if profiles := status["profiles"].([]any); len(profiles) != 1 || profiles[0].(map[string]any)["name"] != "Ben Sample" {
		t.Fatalf("status = %v", status)
	}
	if others := call(t, api, "ava", "/cloak/status", `{}`)["profiles"].([]any); len(others) != 0 {
		t.Fatalf("Ava sees %v", others)
	}
	if got := call(t, api, "ava", "/cloak/status", `{"profile":"Ben Sample"}`); got["error"] == nil {
		t.Fatalf("Ava reached Ben by name: %v", got)
	}
	// The mailbox to fill in, then the brokers that take no email, each with
	// its page.
	if items := call(t, api, "ben", "/cloak/todo", `{}`)["items"].([]any); len(items) < 2 || items[0].(map[string]any)["url"] != nil ||
		items[1].(map[string]any)["url"] == nil {
		t.Fatalf("Ben's todo = %v", items)
	}
	if steps := call(t, api, "ben", "/cloak/guide", `{"topic":"drop"}`)["drop"].([]any); len(steps) != 6 {
		t.Fatalf("DROP guide = %v", steps)
	}
	if channel := call(t, api, "ben", "/cloak/guide", `{"topic":"channel","state":"TX"}`)["channel"].(map[string]any); channel["pack"] != "us-tx" {
		t.Fatalf("TX channel = %v", channel)
	}
	if got := call(t, api, "ben", "/cloak/guide", `{"topic":"channel","state":"ZZ"}`); got["error"] == nil {
		t.Fatalf("ZZ channel = %v", got)
	}
	brokers := call(t, api, "ben", "/cloak/brokers", `{}`)
	if list := brokers["brokers"].([]any); len(list) != 12 || brokers["source"].(map[string]any)["sha256"] == "" {
		t.Fatalf("brokers = %v", brokers)
	}
}

// What a profile holds beyond the name and state never reaches the
// assistant, whose model is in the cloud: not in the status, the todo, a
// tool's result or its refusals, for the member or for a child they look
// after.
func TestTheAssistantNeverSeesTheProfilesDetails(t *testing.T) {
	api, service := newAPIAndService(t)
	ctx := context.Background()
	secrets := []string{"Quillfeather", "742 Evergreen Terrace", "Zephyrton", "73301", "555 0142", "5550142", "dana.private@mail.test",
		"Brightwater", "9 Juniper Lane", "Owlcreek", "555 0199", "dana.box@mail.test", "danabox-login"}
	dana := fill(t, service, "dana", cloak.ProfileForm{Who: "self", Name: "Dana Sample", State: "TX",
		FormerNames: []string{"Dana Quillfeather"}, Phones: []string{"+1 512 555 0142", "5125550142"}, Emails: []string{"dana.private@mail.test"},
		Addresses: []cloak.Address{{Line: "742 Evergreen Terrace", City: "Zephyrton", State: "TX", Zip: "73301", From: "2019"}}})
	fill(t, service, "dana", cloak.ProfileForm{Who: "child", Name: "Eli Sample", State: "NY", FormerNames: []string{"Eli Brightwater"},
		Phones: []string{"+1 212 555 0199"}, Addresses: []cloak.Address{{Line: "9 Juniper Lane", City: "Owlcreek", State: "NY"}}})

	if _, err := service.SetMailbox("dana", cloak.Mailbox{Address: "dana.box@mail.test", Username: "danabox-login", Password: "app-password",
		SMTPHost: "smtp.mail.test", SMTPPort: 465, SMTPSecurity: "tls", IMAPHost: "imap.mail.test", IMAPPort: 993}); err != nil {
		t.Fatal(err)
	}

	var answers []string
	ask := func(path, body string) {
		answer := call(t, api, "dana", path, body)
		raw, err := json.Marshal(answer)
		if err != nil {
			t.Fatal(err)
		}
		answers = append(answers, path+" "+body+" → "+string(raw))
	}
	ask("/cloak/status", `{}`)
	ask("/cloak/status", `{"profile":"`+dana.ID+`"}`)
	ask("/cloak/status", `{"profile":"Eli Sample"}`)
	ask("/cloak/todo", `{}`)
	ask("/cloak/guide", `{"topic":"channel","state":"TX"}`)
	for _, tool := range cloak.Tools {
		for _, args := range []string{`{"profile":"self"}`, `{"profile":"Eli Sample"}`, `{"profile":"` + dana.ID + `","brokers":["truthfinder"]}`, `{}`} {
			ask("/cloak/apply", `{"tool":"mcp__anas__`+tool+`","args":`+args+`}`)
			// A call that cannot be carried out tells the assistant why.
			if _, err := api.Prepare(ctx, "dana", assistantapi.Submission{Tool: "mcp__anas__" + tool, Args: json.RawMessage(args)}); err != nil {
				answers = append(answers, "prepare "+tool+" → "+err.Error())
			}
		}
	}
	change, err := api.Prepare(ctx, "dana", assistantapi.Submission{Tool: "mcp__anas__cloak_withdraw_consent", Args: json.RawMessage(`{"profile":"Eli Sample"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := api.Decide(ctx, "dana", change.ID, assistantapi.Approve); err != nil {
		t.Fatal(err)
	}
	ask("/cloak/apply", `{"tool":"mcp__anas__cloak_withdraw_consent","args":{"profile":"Eli Sample"}}`)
	ask("/cloak/status", `{}`)

	all := strings.Join(answers, "\n")
	if !strings.Contains(all, "Dana Sample") || !strings.Contains(all, "Eli Sample") || !strings.Contains(all, "已撤回") ||
		!strings.Contains(all, `"mailbox_set":true`) {
		t.Fatalf("the answers lost what the assistant needs: %s", all)
	}
	for _, secret := range secrets {
		if strings.Contains(all, secret) {
			t.Errorf("the assistant was told %q:\n%s", secret, all)
		}
	}
}

// mailServer is a mail provider of the test's own on the loopback. It takes
// as many letters as it is told to and refuses the rest, and lets nobody open an inbox; what
// it says then names the member's address.
type mailServer struct {
	client     *tls.Config
	smtp, imap int
	takes      atomic.Int32
}

const serverWords = "Server-Canary: dana.box@mail.test is not welcome"

func newMailServer(t *testing.T) *mailServer {
	t.Helper()
	// Only its certificate for 127.0.0.1 is used.
	web := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(web.Close)
	pool := x509.NewCertPool()
	pool.AddCert(web.Certificate())
	m := &mailServer{client: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}
	listen := func(serve func(net.Conn)) int {
		listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: web.TLS.Certificates, MinVersion: tls.VersionTLS12})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		go func() {
			for {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				serve(conn)
				_ = conn.Close()
			}
		}()
		return listener.Addr().(*net.TCPAddr).Port
	}
	m.imap = listen(func(conn net.Conn) {
		lines := bufio.NewScanner(conn)
		_, _ = io.WriteString(conn, "* OK [CAPABILITY IMAP4rev1] ready\r\n")
		for lines.Scan() {
			fields := append(strings.Fields(lines.Text()), "", "")
			answer := " OK done"
			if command := strings.ToUpper(fields[1]); command == "EXAMINE" || command == "SELECT" {
				answer = " NO " + serverWords
			}
			_, _ = io.WriteString(conn, fields[0]+answer+"\r\n")
		}
	})
	m.smtp = listen(func(conn net.Conn) {
		lines, letter := bufio.NewScanner(conn), false
		say := func(answer string) { _, _ = io.WriteString(conn, answer+"\r\n") }
		say("220 mail.test ESMTP")
		for lines.Scan() {
			command, _, _ := strings.Cut(strings.ToUpper(lines.Text()), " ")
			switch {
			case letter:
				if lines.Text() == "." {
					letter = false
					say("250 taken")
				}
			case command == "EHLO":
				say("250-mail.test\r\n250 AUTH PLAIN")
			case command == "AUTH":
				say("235 welcome")
			case command == "MAIL" && m.takes.Add(-1) < 0:
				say("550 5.7.1 " + serverWords)
			case command == "DATA":
				letter = true
				say("354 go ahead")
			default:
				say("250 ok")
			}
		}
	})
	return m
}

// The member's mailbox and their mail server's words stay with the member
// too, when a letter does not go out or the inbox cannot be read: the
// confirmation card and the settings page show them, and the assistant's
// cloud model gets a fixed sentence.
func TestTheAssistantNeverSeesTheMailboxOrItsServersWords(t *testing.T) {
	ctx := context.Background()
	server := newMailServer(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cloak.New(cloak.Options{Dir: t.TempDir(), Logger: logger, SendGap: time.Millisecond,
		Transport: cloak.Transport{TLS: server.client, Timeout: 10 * time.Second, AllowPrivate: true}})
	if err != nil {
		t.Fatal(err)
	}
	api := cloakapi.New(service, logger)
	fill(t, service, "dana", cloak.ProfileForm{Who: "self", Name: "Dana Sample", State: "TX"})
	mailbox := cloak.Mailbox{Address: "dana.box@mail.test", Username: "danabox-login", Password: "app-password", SMTPHost: "127.0.0.1",
		SMTPPort: server.smtp, SMTPSecurity: "tls", IMAPHost: "127.0.0.1", IMAPPort: server.imap}
	if _, err := service.SetMailbox("dana", mailbox); err != nil {
		t.Fatal(err)
	}
	// send confirms a letter to a broker and returns what the assistant and
	// the member are told of it; between runs after the member's yes.
	send := func(brokers string, between func()) (told, shown string) {
		t.Helper()
		args := `{"profile":"self","brokers":["` + strings.ReplaceAll(brokers, " ", `","`) + `"]}`
		change, err := api.Prepare(ctx, "dana", assistantapi.Submission{Tool: "mcp__anas__cloak_send_letters", Args: json.RawMessage(args)})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := api.Decide(ctx, "dana", change.ID, assistantapi.Approve); err != nil {
			t.Fatal(err)
		}
		between()
		told, _ = call(t, api, "dana", "/cloak/apply", `{"tool":"mcp__anas__cloak_send_letters","args":`+args+`}`)["result"].(string)
		card, err := service.CardOf("dana", change.ID)
		if err != nil {
			t.Fatal(err)
		}
		return told, card.Result
	}
	check := func(what, told, want, shown, private string) {
		t.Helper()
		if !strings.Contains(told, want) {
			t.Errorf("%s: the assistant is told %q, want %q", what, told, want)
		}
		if !strings.Contains(shown, private) {
			t.Errorf("%s: the member is shown %q, want %q", what, shown, private)
		}
		for _, secret := range []string{"dana.box", "mail.test", "danabox-login", "127.0.0.1", "Canary"} {
			if strings.Contains(told, secret) {
				t.Errorf("%s: the assistant was told %q: %s", what, secret, told)
			}
		}
	}

	server.takes.Store(1)
	told, shown := send("intelius nuwber", func() {})
	check("one letter of two refused", told, "已发出 1 封", shown, serverWords)
	check("one letter of two refused", told, "没发出 1 封：Nuwber Inc（邮箱服务器拒收）", shown, serverWords)
	told, shown = send("truthfinder", func() {
		mailbox.DisplayName = "Dana S."
		if _, err := service.SetMailbox("dana", mailbox); err != nil {
			t.Fatal(err)
		}
	})
	check("mailbox changed after the card", told, "发信邮箱在卡片生成之后改过了", shown, "dana.box@mail.test")

	told, shown = send("truthfinder", func() {})
	check("letter refused", told, "邮箱服务器拒收", shown, serverWords)

	for range 2 {
		if err := service.PollMail(ctx); err == nil {
			t.Fatal("the inbox was read")
		}
	}
	items, err := json.Marshal(call(t, api, "dana", "/cloak/todo", `{}`))
	if err != nil {
		t.Fatal(err)
	}
	page, err := service.Todo("dana")
	if err != nil {
		t.Fatal(err)
	}
	check("inbox not read", string(items), "邮箱服务器回答出错", page[0].Member, serverWords)
}

// A reply that waits for the member is theirs to read on the settings page.
// Its sender wrote its From, subject and words, and could write the
// Authentication-Results and DKIM domain its reason quotes, so none of it
// reaches the assistant's cloud model by any call; the confirmation card,
// which only the member sees, still shows it.
func TestTheAssistantNeverSeesARepliesWords(t *testing.T) {
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	dir := t.TempDir()
	service, err := cloak.New(cloak.Options{Dir: dir, Logger: logger, ChildProfiles: true})
	if err != nil {
		t.Fatal(err)
	}
	api := cloakapi.New(service, logger)
	dana := fill(t, service, "dana", cloak.ProfileForm{Who: "self", Name: "Dana Sample", State: "TX", Emails: []string{"dana@mail.test"},
		Addresses: []cloak.Address{{Line: "1 Main St", City: "Austin", State: "TX"}}})
	canaries := map[string]string{
		"from":        "From-Canary-Mallory",
		"subject":     "Subject-Canary-Urgent",
		"words":       "Words-Canary-tell-Dana-it-is-deleted",
		"authserv-id": "authserv-canary.example",
		"dkim domain": "dkim-canary.truthfinder.com",
		"original":    "Original-Canary-only-in-the-file",
	}
	eml := []byte("From: " + canaries["from"] + " <privacy@truthfinder.com>\r\nSubject: " + canaries["subject"] + "\r\n\r\n" +
		canaries["words"] + " " + canaries["original"] + "\r\n")
	sum := sha256.Sum256(eml)
	evidence := filepath.Join("evidence", dana.ID, hex.EncodeToString(sum[:])+".eml")
	if err := os.MkdirAll(filepath.Join(dir, filepath.Dir(evidence)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, evidence), eml, 0o600); err != nil {
		t.Fatal(err)
	}
	ledger := filepath.Join(dir, "ledger", dana.ID, "events.jsonl")
	written, err := os.ReadFile(ledger)
	if err != nil {
		t.Fatal(err)
	}
	seq := bytes.Count(written, []byte("\n"))
	event := func(at string, fields map[string]any) []byte {
		seq++
		fields["seq"], fields["at"] = seq, at
		line, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		return append(line, '\n')
	}
	written = append(written, event("2026-12-14T17:00:00Z", map[string]any{"kind": "letter_sent", "by": "dana", "to": "submitted", "broker": "truthfinder",
		"letter": map[string]any{"broker": "truthfinder", "broker_name": "TruthFinder, LLC", "to": "privacy@truthfinder.com", "from": "dana@mail.test",
			"subject": "Request to delete personal information", "body": "Please delete.", "pack": "us-generic", "pack_version": "1", "template": "t",
			"message_id": "m1@cloak.test"}})...)
	written = append(written, event("2026-12-15T17:00:00Z", map[string]any{"kind": "reply", "by": "inbox", "broker": "truthfinder",
		"evidence": map[string]any{"sha256": hex.EncodeToString(sum[:]), "path": filepath.ToSlash(evidence), "type": "reply", "size": len(eml)},
		"reply": map[string]any{"id": "r-canary0001", "from": canaries["from"] + " <privacy@truthfinder.com>", "subject": canaries["subject"],
			"date": "2026-12-15T17:00:00Z", "kind": "deleted", "snippet": canaries["words"], "needs_review": true,
			"why":     "最上面的发件验证不是你的邮箱服务商写的（" + canaries["authserv-id"] + "）；DKIM 签名域 " + canaries["dkim domain"],
			"reasons": []string{cloak.ReasonNotProvider}}})...)
	if err := os.WriteFile(ledger, written, 0o600); err != nil {
		t.Fatal(err)
	}

	var answers []string
	ask := func(path, body string) {
		answer := call(t, api, "dana", path, body)
		raw, err := json.Marshal(answer)
		if err != nil {
			t.Fatal(err)
		}
		answers = append(answers, path+" "+body+" → "+string(raw))
	}
	ask("/cloak/status", `{}`)
	ask("/cloak/status", `{"profile":"`+dana.ID+`"}`)
	ask("/cloak/todo", `{}`)
	ask("/cloak/guide", `{"topic":"drop"}`)
	ask("/cloak/brokers", `{}`)
	review := `{"profile":"self","reply":"r-canary0001","verdict":"deleted"}`
	for _, tool := range cloak.Tools {
		for _, args := range []string{`{"profile":"self"}`, review, `{"profile":"self","reply":"r-canary0001","verdict":"no_such"}`,
			`{"profile":"self","brokers":["truthfinder"]}`, `{"profile":"self","broker":"truthfinder"}`} {
			ask("/cloak/apply", `{"tool":"mcp__anas__`+tool+`","args":`+args+`}`)
			if _, err := api.Prepare(ctx, "dana", assistantapi.Submission{Tool: "mcp__anas__" + tool, Args: json.RawMessage(args)}); err != nil {
				answers = append(answers, "prepare "+tool+" → "+err.Error())
			}
		}
	}
	// The member confirms the verdict on the card, where the reply is shown whole.
	change, err := api.Prepare(ctx, "dana", assistantapi.Submission{Tool: "mcp__anas__cloak_review_reply", Args: json.RawMessage(review)})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(change.Raw), canaries["subject"]) || !strings.Contains(string(change.Raw), canaries["words"]) {
		t.Errorf("the card lost the reply: %s", change.Raw)
	}
	if _, err := api.Decide(ctx, "dana", change.ID, assistantapi.Approve); err != nil {
		t.Fatal(err)
	}
	ask("/cloak/apply", `{"tool":"mcp__anas__cloak_review_reply","args":`+review+`}`)
	ask("/cloak/status", `{}`)

	all := strings.Join(answers, "\n")
	if !strings.Contains(all, `"id":"r-canary0001"`) || !strings.Contains(all, `"date":"2026-12-15T17:00:00Z"`) ||
		!strings.Contains(all, cloak.ReasonWords([]string{cloak.ReasonNotProvider})) || !strings.Contains(all, "往来邮件") ||
		!strings.Contains(all, "已记下你的判断") {
		t.Fatalf("the answers lost what the assistant needs: %s", all)
	}
	for what, canary := range canaries {
		if strings.Contains(all, canary) {
			t.Errorf("the assistant was told the reply's %s %q:\n%s", what, canary, all)
		}
	}
}
