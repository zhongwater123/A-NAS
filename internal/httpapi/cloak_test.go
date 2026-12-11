package httpapi_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
// without its password, and gone when deleted.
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
	fields := `{"address":"owner@mail.test","displayName":"Owner Sample","username":"owner@mail.test","password":"app-password",` +
		`"smtpHost":"smtp.mail.test","smtpPort":465,"smtpSecurity":"tls","imapHost":"imap.mail.test","imapPort":993,"trustedAuthServId":"mx.mail.test"}`
	set := client.do(http.MethodPut, cloakapi.MailboxPath, fields, nil, http.StatusOK)
	if strings.Contains(set.Body.String(), "app-password") {
		t.Fatalf("the password came back: %s", set.Body.String())
	}
	// Changing the server keeps the password.
	client.do(http.MethodPut, cloakapi.MailboxPath, strings.Replace(fields, `"password":"app-password",`, "", 1), nil, http.StatusOK)
	got := client.do(http.MethodGet, cloakapi.MailboxPath, "", nil, http.StatusOK)
	var view cloak.MailboxView
	if err := json.Unmarshal(got.Body.Bytes(), &view); err != nil || view.Address != "owner@mail.test" || view.SMTPPort != 465 {
		t.Fatalf("mailbox = %s", got.Body.String())
	}
	if strings.Contains(got.Body.String(), "password") {
		t.Fatalf("the mailbox shows a password: %s", got.Body.String())
	}
	client.do(http.MethodPut, cloakapi.MailboxPath, strings.Replace(fields, `"owner@mail.test","displayName"`, `"not an address","displayName"`, 1), nil, http.StatusUnprocessableEntity)
	client.do(http.MethodDelete, cloakapi.MailboxPath, "", nil, http.StatusNoContent)
	client.do(http.MethodDelete, cloakapi.MailboxPath, "", nil, http.StatusNotFound)
}
