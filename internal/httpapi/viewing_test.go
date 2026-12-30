package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

type signedIn struct {
	handler http.Handler
	cookie  *http.Cookie
	csrf    string
}

func signIn(t *testing.T, handler http.Handler, username, password string) signedIn {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/session", bytes.NewBufferString(`{"username":"`+username+`","password":"`+password+`"}`))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("sign in %s = %d %s", username, response.Code, response.Body.String())
	}
	var session struct {
		CSRFToken string `json:"csrfToken"`
	}
	_ = json.Unmarshal(response.Body.Bytes(), &session)
	return signedIn{handler: handler, cookie: response.Result().Cookies()[0], csrf: session.CSRFToken}
}

func (s signedIn) call(t *testing.T, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = bytes.NewBufferString(body)
	}
	request := httptest.NewRequest(method, path, reader)
	request.AddCookie(s.cookie)
	request.Header.Set("X-CSRF-Token", s.csrf)
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	response := httptest.NewRecorder()
	s.handler.ServeHTTP(response, request)
	return response
}

func TestAMemberLearnsOfAResetAndOfBeingViewed(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		// These passwords are set at the cost the product sets them at.
		to.Accounts = accounts.NewService(p.users, apiCredentials{}, accounts.Options{})
	})
	const sessionPath, noticesPath = "/api/v1/session", "/api/v1/notifications"
	if session := p.alice.do(http.MethodGet, sessionPath, "", nil, http.StatusOK); strings.Contains(session.Body.String(), "credentialReset") {
		t.Fatalf("an account that was never reset = %s", session.Body)
	}
	p.owner.do(http.MethodPatch, "/api/v1/users/"+p.aliceUser.ID+"/credential", `{"password":"temporary password 1"}`, nil, http.StatusNoContent)
	alice := p.browser(t, "alice", "temporary password 1")
	entries := spacePath(p.alicePrivate.ID) + "/entries"
	alice.refused(http.MethodGet, entries, "", http.StatusForbidden, "password_change_required")
	alice.do(http.MethodPost, sessionPath+"/password", `{"currentPassword":"temporary password 1","newPassword":"alice chosen password"}`, nil, http.StatusNoContent)
	alice.do(http.MethodGet, entries, "", nil, http.StatusOK)

	// acknowledge finds the one notice of a kind and puts it away.
	acknowledge := func(kind accounts.NotificationKind) (notice accounts.Notification) {
		t.Helper()
		var list struct{ Items []accounts.Notification }
		decode(t, alice.do(http.MethodGet, noticesPath, "", nil, http.StatusOK).Body, &list)
		if len(list.Items) != 1 || list.Items[0].Kind != kind {
			t.Fatalf("notifications = %+v, want one %s", list.Items, kind)
		}
		alice.do(http.MethodPost, noticesPath+"/"+list.Items[0].ID+"/acknowledge", "{}", nil, http.StatusNoContent)
		return list.Items[0]
	}
	// Whoever signs in with the temporary password chooses the next one and
	// may put the notice away; the session still names the reset.
	acknowledge(accounts.NotificationCredentialReset)
	var session struct {
		CredentialReset struct {
			ActorUsername string `json:"actorUsername"`
			At            string `json:"at"`
		} `json:"credentialReset"`
	}
	decode(t, alice.do(http.MethodGet, sessionPath, "", nil, http.StatusOK).Body, &session)
	if session.CredentialReset.ActorUsername != "owner" || session.CredentialReset.At == "" {
		t.Fatalf("session after the reset = %+v", session)
	}

	// An administrator looks into the member's space, with their password
	// and a reason the member reads, and changes nothing there.
	directories := spacePath(p.alicePrivate.ID) + "/directories"
	alice.do(http.MethodPost, directories, `{"name":"docs"}`, nil, http.StatusCreated)
	viewing := "/api/v1/users/" + p.aliceUser.ID + "/viewing"
	p.owner.refused(http.MethodPost, viewing, `{"password":"wrong password here","reason":"help"}`, http.StatusForbidden, "reauthentication_failed")
	p.owner.refused(http.MethodGet, entries, "", http.StatusForbidden, "forbidden")
	var grant accounts.ViewingGrant
	decode(t, p.owner.do(http.MethodPost, viewing, `{"password":"`+contentPassword+`","reason":"Alice asked for help"}`, nil, http.StatusCreated).Body, &grant)
	if viewed := p.owner.do(http.MethodGet, entries, "", nil, http.StatusOK); !strings.Contains(viewed.Body.String(), `"docs"`) {
		t.Fatalf("viewed entries = %s", viewed.Body)
	}
	p.owner.refused(http.MethodPost, directories, `{"name":"admin"}`, http.StatusForbidden, "forbidden")
	p.owner.do(http.MethodDelete, "/api/v1/viewing/"+grant.ID, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodGet, entries, "", http.StatusForbidden, "forbidden")
	if notice := acknowledge(accounts.NotificationAdminViewing); notice.Reason != "Alice asked for help" {
		t.Fatalf("notice of the viewing = %+v", notice)
	}
}

func TestAccountErrorsNameTheRuleThatFailed(t *testing.T) {
	p := newContentProduct(t, files.Options{}, nil)
	const users = "/api/v1/users"
	for _, test := range []struct {
		method, path, body string
		status             int
		code               string
	}{
		{http.MethodPost, users, `{"username":"小明","password":"member password for testing"}`, http.StatusUnprocessableEntity, "invalid_username"},
		{http.MethodPost, users, `{"username":"Alice","password":"member password for testing"}`, http.StatusConflict, "username_unavailable"},
		{http.MethodPost, users, `{"username":"bob","password":"too short"}`, http.StatusUnprocessableEntity, "invalid_password"},
		{http.MethodPatch, users + "/" + p.ownerUser.ID + "/credential", `{"password":"administrator new password"}`, http.StatusForbidden, "forbidden"},
		{http.MethodPost, "/api/v1/session/password", `{"currentPassword":"` + contentPassword + `","newPassword":"` + contentPassword + `"}`, http.StatusUnprocessableEntity, "password_unchanged"},
	} {
		p.owner.refused(test.method, test.path, test.body, test.status, test.code)
	}
	if accounts, err := p.accounts.ListUsers(t.Context(), p.ownerUser); err != nil || len(accounts) != 2 {
		t.Errorf("accounts after what was refused = %+v, %v", accounts, err)
	}
	p.browser(t, "owner", contentPassword)
}

func TestOnlyTheLocalConsoleSetsUpTheDeviceOnce(t *testing.T) {
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	handler := checkedProduct(t, httpapi.ProductDependencies{Accounts: users, Logger: slog.New(slog.DiscardHandler)})
	local := contentClient{&contractClient{t: t, handler: handler}}
	send := func(forwardedFor, method, path, username string) *httptest.ResponseRecorder {
		var body string
		if username != "" {
			body = `{"username":"` + username + `","password":"` + contentPassword + `"}`
		}
		request := local.request(method, path, body, nil)
		fromLocalConsole(request)
		if forwardedFor != "" { // as Caddy forwards a LAN browser (ADR 0012)
			request.Header.Set("X-Forwarded-For", forwardedFor)
		}
		answer := httptest.NewRecorder()
		handler.ServeHTTP(answer, request)
		return answer
	}
	const lan, statusPath, setupPath = "192.0.2.20", "/api/v1/setup/status", "/api/v1/setup/admin"
	for from, allowed := range map[string]bool{lan: false, "": true} {
		var status struct{ SetupRequired, SetupAllowed bool }
		decode(t, send(from, http.MethodGet, statusPath, "").Body, &status)
		if !status.SetupRequired || status.SetupAllowed != allowed {
			t.Errorf("setup status from %q = %+v, want setup allowed %t", from, status, allowed)
		}
	}
	if got := send(lan, http.MethodPost, setupPath, "owner"); got.Code != http.StatusForbidden || answerCode(got) != "setup_local_only" {
		t.Errorf("setup from the LAN = %d %s", got.Code, got.Body)
	}
	if required, err := users.SetupRequired(context.Background()); err != nil || !required {
		t.Fatalf("setup is required after it was refused = %t, %v", required, err)
	}
	if got := send("", http.MethodPost, setupPath, "owner"); got.Code != http.StatusCreated {
		t.Fatalf("setup at the device = %d %s", got.Code, got.Body)
	}
	if got := send("", http.MethodPost, setupPath, "second"); got.Code != http.StatusConflict || answerCode(got) != "setup_complete" {
		t.Errorf("second setup = %d %s", got.Code, got.Body)
	}
}
