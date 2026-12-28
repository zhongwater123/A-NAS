package httpapi_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/cloakapi"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// The cloak's mailbox is the member's own: set on the web, shown back
// without its password, checked without sending anything, and gone when
// deleted. The status page shows the member's profiles without what they
// hold beyond the name and state, and the desktop tells what waits once.
func TestCloakMailboxIsTheMembersOwn(t *testing.T) {
	dir := t.TempDir()
	store, err := accounts.OpenSQLite(filepath.Join(dir, "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	accountService := accounts.NewService(store, apiCredentials{}, accounts.Options{})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cloak.New(cloak.Options{Dir: filepath.Join(dir, "cloak"), Logger: logger})
	if err != nil {
		t.Fatal(err)
	}
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: accountService,
		Cloak: cloakapi.New(service, logger), Logger: logger,
	})
	setup := httptest.NewRequest(http.MethodPost, "/api/v1/setup/admin", bytes.NewBufferString(`{"username":"owner","password":"correct horse battery staple"}`))
	setup.Header.Set("Content-Type", "application/json")
	fromLocalConsole(setup)
	created := httptest.NewRecorder()
	handler.ServeHTTP(created, setup)
	var session struct {
		CSRFToken string `json:"csrfToken"`
	}
	if err := json.Unmarshal(created.Body.Bytes(), &session); err != nil || created.Code != http.StatusCreated {
		t.Fatalf("setup = %d %s", created.Code, created.Body.String())
	}
	client := &contractClient{t: t, handler: handler, cookie: created.Result().Cookies()[0], csrf: session.CSRFToken}

	client.do(http.MethodGet, cloakapi.MailboxPath, "", nil, http.StatusNotFound)
	client.do(http.MethodPost, cloakapi.MailboxCheckPath, "", nil, http.StatusNotFound)
	empty := client.do(http.MethodGet, cloakapi.StatusPath, "", nil, http.StatusOK)
	if !strings.Contains(empty.Body.String(), `"profiles":[]`) {
		t.Fatalf("status with nothing = %s", empty.Body.String())
	}
	// Port 1 on this machine: nothing listens, so the check fails at once.
	fields := `{"address":"owner@mail.test","displayName":"Owner Sample","username":"owner@mail.test","password":"app-password",` +
		`"smtpHost":"127.0.0.1","smtpPort":1,"smtpSecurity":"tls","imapHost":"127.0.0.1","imapPort":1,"trustedAuthServId":"mx.mail.test"}`
	set := client.do(http.MethodPut, cloakapi.MailboxPath, fields, nil, http.StatusOK)
	if strings.Contains(set.Body.String(), "app-password") {
		t.Fatalf("the password came back: %s", set.Body.String())
	}
	// Changing the server keeps the password.
	client.do(http.MethodPut, cloakapi.MailboxPath, strings.Replace(fields, `"password":"app-password",`, "", 1), nil, http.StatusOK)
	got := client.do(http.MethodGet, cloakapi.MailboxPath, "", nil, http.StatusOK)
	var view cloak.MailboxView
	if err := json.Unmarshal(got.Body.Bytes(), &view); err != nil || view.Address != "owner@mail.test" || view.SMTPPort != 1 {
		t.Fatalf("mailbox = %s", got.Body.String())
	}
	if strings.Contains(got.Body.String(), "password") {
		t.Fatalf("the mailbox shows a password: %s", got.Body.String())
	}
	checked := client.do(http.MethodPost, cloakapi.MailboxCheckPath, "", nil, http.StatusOK)
	var check cloak.MailboxCheck
	if err := json.Unmarshal(checked.Body.Bytes(), &check); err != nil || check.SMTP.OK || !strings.Contains(check.SMTP.Problem, "只连公网") {
		t.Fatalf("check = %s", checked.Body.String())
	}

	// The member fills in their profile here, reads the consent for it and
	// ticks it; a consent for other details is not theirs.
	profile := `{"who":"self","name":"Owner Sample","state":"TX","phones":["+1 512 555 0100",""],"addresses":[{"city":"Austin","state":"TX"}]`
	consentBody := client.do(http.MethodPost, cloakapi.ProfileConsentPath, profile+"}", nil, http.StatusOK)
	var consent struct{ Text string }
	if err := json.Unmarshal(consentBody.Body.Bytes(), &consent); err != nil || !strings.Contains(consent.Text, "Texas") {
		t.Fatalf("consent = %s", consentBody.Body.String())
	}
	quoted, _ := json.Marshal(consent.Text)
	client.do(http.MethodPut, cloakapi.ProfilePath, profile+`,"consent":"I agree"}`, nil, http.StatusUnprocessableEntity)
	client.do(http.MethodPut, cloakapi.ProfilePath, strings.Replace(profile, `"TX","phones"`, `"NY","phones"`, 1)+`,"consent":`+string(quoted)+`}`, nil, http.StatusUnprocessableEntity)
	saved := client.do(http.MethodPut, cloakapi.ProfilePath, profile+`,"consent":`+string(quoted)+`}`, nil, http.StatusOK)
	var edit struct {
		ID     string
		Phones []string
	}
	if err := json.Unmarshal(saved.Body.Bytes(), &edit); err != nil || len(edit.Phones) != 1 {
		t.Fatalf("saved = %s", saved.Body.String())
	}
	if got := client.do(http.MethodGet, strings.Replace(cloakapi.ProfileItemPath, "{profileID}", edit.ID, 1), "", nil, http.StatusOK).Body.String(); !strings.Contains(got, "Austin") {
		t.Fatalf("the member's own profile to edit = %s", got)
	}
	client.do(http.MethodGet, strings.Replace(cloakapi.ProfileItemPath, "{profileID}", "p-00000000", 1), "", nil, http.StatusNotFound)
	if events, err := service.Events("owner", edit.ID); err != nil || len(events) != 2 || events[1].Note != consent.Text {
		t.Fatalf("ledger = %+v, %v", events, err)
	}
	status := client.do(http.MethodGet, cloakapi.StatusPath, "", nil, http.StatusOK).Body.String()
	if !strings.Contains(status, `"name":"Owner Sample"`) || !strings.Contains(status, `"stateName":"Texas"`) || !strings.Contains(status, `"unsentBrokers":7`) {
		t.Fatalf("status = %s", status)
	}
	// Brokers that take no email are links to their own page, in the ledger
	// and in what waits.
	if strings.Count(status, `"url":"https://legal.epsilon.com/dsr/"`) != 2 || !strings.Contains(status, `"channel":"form"`) {
		t.Fatalf("the status page lost the brokers to visit: %s", status)
	}
	if strings.Contains(status, "555") || strings.Contains(status, "Austin") {
		t.Fatalf("the status page carries the profile's details: %s", status)
	}
	// The member says they filed Epsilon's form: it leaves what waits.
	done := strings.Replace(cloakapi.DonePath, "{profileID}", edit.ID, 1)
	client.do(http.MethodPost, done, `{"broker":"epsilon","what":"not_doing"}`, nil, http.StatusUnprocessableEntity)
	client.do(http.MethodPost, strings.Replace(cloakapi.DonePath, "{profileID}", "p-00000000", 1), `{"broker":"epsilon","what":"submitted_form"}`, nil, http.StatusNotFound)
	if got := client.do(http.MethodPost, done, `{"broker":"epsilon","what":"submitted_form"}`, nil, http.StatusOK).Body.String(); !strings.Contains(got, `"outcome":"form_submitted"`) {
		t.Fatalf("marked done = %s", got)
	}
	if status := client.do(http.MethodGet, cloakapi.StatusPath, "", nil, http.StatusOK).Body.String(); strings.Count(status, `"url":"https://legal.epsilon.com/dsr/"`) != 0 {
		t.Fatalf("a filed form still waits: %s", status)
	}
	// No letter has gone yet; the ledger is the member's to take away.
	path := func(pattern string) string { return strings.Replace(pattern, "{profileID}", edit.ID, 1) }
	if got := client.do(http.MethodGet, path(cloakapi.MailPath), "", nil, http.StatusOK).Body.String(); !strings.Contains(got, `"mail":[]`) {
		t.Fatalf("mail = %s", got)
	}
	client.do(http.MethodGet, strings.Replace(path(cloakapi.MailItemPath), "{mailID}", "m1", 1), "", nil, http.StatusNotFound)
	client.do(http.MethodGet, strings.Replace(cloakapi.MailPath, "{profileID}", "p-00000000", 1), "", nil, http.StatusNotFound)
	export := client.do(http.MethodGet, path(cloakapi.ExportPath), "", nil, http.StatusOK)
	if export.Header().Get("Content-Type") != "application/zip" || !strings.Contains(export.Header().Get("Content-Disposition"), "attachment") ||
		!bytes.Contains(export.Body.Bytes(), []byte("events.jsonl")) {
		t.Fatalf("export = %v", export.Header())
	}

	// A letter sent earlier, as the ledger keeps it, is read back whole.
	ledger := filepath.Join(dir, "cloak", "ledger", edit.ID, "events.jsonl")
	written, err := os.ReadFile(ledger)
	if err != nil {
		t.Fatal(err)
	}
	seq := bytes.Count(written, []byte("\n")) + 1
	letter := fmt.Sprintf(`{"seq":%d,"at":"2026-12-14T17:00:00Z","kind":"letter_sent","by":"owner","to":"submitted","broker":"truthfinder",`+
		`"letter":{"broker":"truthfinder","broker_name":"TruthFinder, LLC","to":"privacy@truthfinder.com","from":"owner@mail.test",`+
		`"subject":"Request to delete personal information","body":"Please delete the personal information of Owner Sample.",`+
		`"pack":"us-generic","pack_version":"1","template":"t","message_id":"m1@cloak.test"}}`+"\n", seq)
	if err := os.WriteFile(ledger, append(written, letter...), 0o600); err != nil {
		t.Fatal(err)
	}
	read := strings.Replace(path(cloakapi.MailItemPath), "{mailID}", fmt.Sprintf("m%d", seq), 1)
	if got := client.do(http.MethodGet, read, "", nil, http.StatusOK).Body.String(); !strings.Contains(got, "Please delete the personal information of Owner Sample.") ||
		!strings.Contains(got, `"kind":"letter"`) {
		t.Fatalf("the letter = %s", got)
	}

	client.do(http.MethodPut, cloakapi.MailboxPath, strings.Replace(fields, `"owner@mail.test","displayName"`, `"not an address","displayName"`, 1), nil, http.StatusUnprocessableEntity)
	client.do(http.MethodDelete, cloakapi.MailboxPath, "", nil, http.StatusNoContent)
	client.do(http.MethodDelete, cloakapi.MailboxPath, "", nil, http.StatusNotFound)
	// What waits is said in the member's words, not the assistant's.
	status = client.do(http.MethodGet, cloakapi.StatusPath, "", nil, http.StatusOK).Body.String()
	if !strings.Contains(status, "“发信邮箱”里填") || strings.Contains(status, "不经过对话") || strings.Contains(status, "cloak_") {
		t.Fatalf("the settings page's todo = %s", status)
	}

	// Without a mailbox, the desktop tells the member once, as it does each
	// broker that takes no email.
	var notices struct {
		Items []cloak.Notice `json:"items"`
	}
	told := client.do(http.MethodGet, cloakapi.NoticesPath, "", nil, http.StatusOK)
	if err := json.Unmarshal(told.Body.Bytes(), &notices); err != nil || len(notices.Items) < 2 || notices.Items[0].Kind != cloak.TodoMailbox ||
		notices.Items[1].Kind != cloak.TodoBrokerTask {
		t.Fatalf("notices = %s", told.Body.String())
	}
	keys := make([]string, len(notices.Items))
	for i, n := range notices.Items {
		keys[i] = `"` + n.Key + `"`
	}
	client.do(http.MethodPost, cloakapi.NoticesSeenPath, `{"keys":[`+strings.Join(keys, ",")+`]}`, nil, http.StatusNoContent)
	if left := client.do(http.MethodGet, cloakapi.NoticesPath, "", nil, http.StatusOK).Body.String(); !strings.Contains(left, `"items":[]`) {
		t.Fatalf("notices once told = %s", left)
	}
}
