package httpapi_test

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/webentry"
)

// place is where a browser reaches the product from. Caddy forwards the
// browser's address and scheme (ADR 0012); a request without an address comes
// straight over loopback, as the device's own screen and an SSH tunnel do.
type place struct {
	t               *testing.T
	handler         http.Handler
	host            string
	address, scheme string
	// remote is who connects to the product: Caddy or a process on the
	// device, unless set.
	remote string
}

// places are the three a session can belong to: the device's own screen, a
// browser of the home network, and one of the internet entry, which has a
// listener of its own (ADR 0032). The product has no accounts yet.
func places(t *testing.T, options accounts.Options) (console, laptop, phone place) {
	t.Helper()
	service, _ := householdAccounts(t, options)
	product := checkedProduct(t, householdDependencies(service, httpapi.ProductDependencies{}))
	const local, domain = "127.0.0.1:8080", "nas.example.com"
	return place{t: t, handler: product, host: local}, place{t: t, handler: product, host: local, address: "192.0.2.10"},
		place{t: t, handler: webentry.InternetHandler(domain, product), host: domain, address: "198.51.100.7"}
}

func (p place) send(method, path, body, csrf string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.RemoteAddr, request.Host = cmp.Or(p.remote, "127.0.0.1:41234"), p.host
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	if p.address != "" {
		request.Header.Set("X-Forwarded-For", p.address)
	}
	if p.scheme != "" {
		request.Header.Set("X-Forwarded-Proto", p.scheme)
	}
	request.Header.Set("X-CSRF-Token", csrf)
	for _, cookie := range cookies {
		request.AddCookie(cookie)
	}
	response := httptest.NewRecorder()
	p.handler.ServeHTTP(response, request)
	return response
}

// Every sign-in asks for the local console's session, as only the device's
// own screen does and gets.
const ownerSignsIn = `{"username":"owner","password":"` + ownerPassword + `","localConsole":true}`

type openedSession struct {
	cookie    *http.Cookie
	CSRFToken string
	ExpiresAt string
}

// signIn opens a session at path, which also makes the first account when it
// is /api/v1/setup/admin.
func (p place) signIn(path string) openedSession {
	p.t.Helper()
	return p.opened(p.send(http.MethodPost, path, ownerSignsIn, ""))
}

func (p place) opened(response *httptest.ResponseRecorder) openedSession {
	p.t.Helper()
	var session openedSession
	decode(p.t, response.Body, &session)
	cookies := response.Result().Cookies()
	if response.Code >= http.StatusMultipleChoices || len(cookies) != 1 || session.CSRFToken == "" || response.Header().Get("Cache-Control") != "no-store" {
		p.t.Fatalf("session = %d %s with %v", response.Code, response.Body.String(), response.Header())
	}
	session.cookie = cookies[0]
	return session
}

// status is what reading the session with cookies is answered from here.
func (p place) status(cookies ...*http.Cookie) int {
	return p.send(http.MethodGet, "/api/v1/session", "", "", cookies...).Code
}

const neverExpires = "9999-12-31T23:59:59Z"

// The device's own screen stays signed in until it signs out: a kiosk whose
// session ran out overnight looked disconnected. The passwords are hashed at
// the production cost here.
func TestProductAPIKeepsLocalConsoleSessionsUntilSignOut(t *testing.T) {
	now := time.Date(2026, 10, 8, 18, 15, 0, 0, time.UTC)
	console, laptop, _ := places(t, accounts.Options{Now: func() time.Time { return now }})
	kiosk := console.signIn("/api/v1/setup/admin")
	if kiosk.ExpiresAt != neverExpires || time.Until(kiosk.cookie.Expires) < 300*24*time.Hour {
		t.Fatalf("local console session expires %s with its cookie at %s, want no expiry", kiosk.ExpiresAt, kiosk.cookie.Expires)
	}
	remote := laptop.signIn("/api/v1/session")
	if want := now.Add(12 * time.Hour).Format(time.RFC3339); remote.ExpiresAt != want {
		t.Fatalf("a home network session expires %s, want %s", remote.ExpiresAt, want)
	}

	now = now.Add(30 * 24 * time.Hour)
	if got := laptop.status(remote.cookie); got != http.StatusUnauthorized {
		t.Fatalf("home network session after 30 days = %d, want 401", got)
	}
	renewed := console.opened(console.send(http.MethodGet, "/api/v1/session", "", "", kiosk.cookie))
	if renewed.cookie.Value != kiosk.cookie.Value || time.Until(renewed.cookie.Expires) < 399*24*time.Hour {
		t.Fatalf("reading the session renewed the cookie to %v, want the same token for another 400 days", renewed.cookie)
	}
	if got := console.send(http.MethodDelete, "/api/v1/session", "", renewed.CSRFToken, kiosk.cookie); got.Code != http.StatusNoContent {
		t.Fatalf("sign out = %d %s", got.Code, got.Body.String())
	}
	if got := console.status(kiosk.cookie); got != http.StatusUnauthorized {
		t.Fatalf("local console session after signing out = %d, want 401", got)
	}
}

// The browser also sends the session cookie to installed apps on other ports
// of the device's address, so the cookie alone must not be enough (issue
// #161): a session works only from the client that signed in.
func TestProductAPIAcceptsSessionsOnlyFromTheClientThatSignedIn(t *testing.T) {
	console, laptop, _ := places(t, accounts.Options{PasswordCost: fixturePasswordCost})
	kiosk := console.signIn("/api/v1/setup/admin")
	session := laptop.signIn("/api/v1/session")
	container, another, throughCaddy, pretending := laptop, laptop, laptop, laptop
	container.address, another.address, throughCaddy.address = "172.18.0.2", "192.0.2.77", "127.0.0.1"
	pretending.address = laptop.address + ", " + another.address
	forged := &http.Cookie{Name: "anas_session", Value: "forged"}
	for _, test := range []struct {
		name    string
		from    place
		cookies []*http.Cookie
		want    int
	}{
		{"its own browser", laptop, []*http.Cookie{session.cookie}, http.StatusOK},
		{"replayed by an app's container through Caddy", container, []*http.Cookie{session.cookie}, http.StatusUnauthorized},
		{"another client of the home network", another, []*http.Cookie{session.cookie}, http.StatusUnauthorized},
		{"another client that names itself the laptop", pretending, []*http.Cookie{session.cookie}, http.StatusUnauthorized},
		{"direct loopback", console, []*http.Cookie{session.cookie}, http.StatusUnauthorized},
		{"the local console's on the device", console, []*http.Cookie{kiosk.cookie}, http.StatusOK},
		{"the local console's through Caddy", throughCaddy, []*http.Cookie{kiosk.cookie}, http.StatusUnauthorized},
		{"the local console's from the home network", laptop, []*http.Cookie{kiosk.cookie}, http.StatusUnauthorized},
		// An app's page can add a cookie of the same name for a longer path,
		// which the browser sends first.
		{"its own after foreign ones", laptop, []*http.Cookie{kiosk.cookie, forged, session.cookie}, http.StatusOK},
	} {
		if got := test.from.status(test.cookies...); got != test.want {
			t.Errorf("%s = %d, want %d", test.name, got, test.want)
		}
	}

	// Signing out ends the client's own session, not the foreign one.
	if got := laptop.send(http.MethodDelete, "/api/v1/session", "", session.CSRFToken, kiosk.cookie, session.cookie); got.Code != http.StatusNoContent {
		t.Fatalf("sign out = %d %s", got.Code, got.Body.String())
	}
	if own, foreign := laptop.status(session.cookie), console.status(kiosk.cookie); own != http.StatusUnauthorized || foreign != http.StatusOK {
		t.Errorf("after the laptop signed out its session = %d, the local console's = %d; want 401 and 200", own, foreign)
	}
}

// Sessions of the internet entry work from any address there and nowhere
// else, and the entry neither sets the device up nor grants the local
// console's session, not even to a process on the device itself.
func TestProductAPIBindsInternetSessionsToTheInternetEntry(t *testing.T) {
	console, laptop, phone := places(t, accounts.Options{PasswordCost: fixturePasswordCost})
	onTheDevice, elsewhere, overLAN := phone, phone, laptop
	onTheDevice.address, elsewhere.address, overLAN.address = "", "203.0.113.40", phone.address
	for _, from := range []place{phone, onTheDevice} {
		if got := from.send(http.MethodPost, "/api/v1/setup/admin", ownerSignsIn, ""); got.Code != http.StatusForbidden || answerCode(got) != "setup_local_only" {
			t.Fatalf("setup through the internet entry from %q = %d %s, want 403", from.address, got.Code, got.Body.String())
		}
	}
	kiosk := console.signIn("/api/v1/setup/admin")
	home := laptop.signIn("/api/v1/session")
	session := phone.signIn("/api/v1/session")
	if direct := onTheDevice.signIn("/api/v1/session"); session.ExpiresAt == neverExpires || direct.ExpiresAt == neverExpires {
		t.Fatal("the internet entry granted a local console session")
	}
	for _, test := range []struct {
		name   string
		from   place
		cookie *http.Cookie
		want   int
	}{
		{"after the phone changed networks", elsewhere, session.cookie, http.StatusOK},
		{"through the home network's entry", overLAN, session.cookie, http.StatusUnauthorized},
		{"over direct loopback", console, session.cookie, http.StatusUnauthorized},
		{"a home network session through the internet entry", phone, home.cookie, http.StatusUnauthorized},
		{"the local console's through the internet entry", onTheDevice, kiosk.cookie, http.StatusUnauthorized},
	} {
		if got := test.from.status(test.cookie); got != test.want {
			t.Errorf("%s = %d, want %d", test.name, got, test.want)
		}
	}

	// A cookie of an entry behind TLS never travels in the clear: the
	// internet's, and the phone hotspot's, whose TLS ends in Caddy too.
	hotspot, pretended, pastCaddy := laptop, laptop, laptop
	hotspot.scheme, pretended.scheme, pastCaddy.scheme = "https", "https", "https"
	pretended.address, pastCaddy.remote = "", "192.0.2.10:41234"
	for _, test := range []struct {
		name   string
		from   place
		secure bool
	}{
		{"internet", phone, true}, {"hotspot", hotspot, true}, {"home network", laptop, false}, {"a scheme nobody forwarded", pretended, false},
		{"a scheme the client itself names", pastCaddy, false},
	} {
		if cookie := test.from.signIn("/api/v1/session").cookie; cookie.Secure != test.secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode {
			t.Errorf("%s: cookie %v, want Secure = %v", test.name, cookie, test.secure)
		}
	}
	signOut := elsewhere.send(http.MethodDelete, "/api/v1/session", "", session.CSRFToken, session.cookie)
	if cleared := signOut.Result().Cookies(); signOut.Code != http.StatusNoContent || len(cleared) != 1 || !cleared[0].Secure || cleared[0].MaxAge >= 0 {
		t.Fatalf("sign out = %d with cookies %v, want 204 clearing a Secure cookie", signOut.Code, cleared)
	}
}

func TestProductAPIMakesAClientThatKeepsFailingToSignInWait(t *testing.T) {
	console, laptop, _ := places(t, accounts.Options{PasswordCost: fixturePasswordCost})
	console.signIn("/api/v1/setup/admin")
	for range 5 {
		if got := laptop.send(http.MethodPost, "/api/v1/session", `{"username":"owner","password":"not the password"}`, ""); got.Code != http.StatusUnauthorized || answerCode(got) != "invalid_credentials" {
			t.Fatalf("wrong password = %d %s, want 401", got.Code, got.Body.String())
		}
	}
	waiting := laptop.send(http.MethodPost, "/api/v1/session", ownerSignsIn, "")
	if waiting.Code != http.StatusTooManyRequests || waiting.Header().Get("Retry-After") != "30" || answerCode(waiting) != "too_many_attempts" {
		t.Fatalf("sign-in while waiting = %d %q %s", waiting.Code, waiting.Header().Get("Retry-After"), waiting.Body.String())
	}
	laptop.address = "192.0.2.11"
	laptop.signIn("/api/v1/session")
}

// fromLocalConsole makes request a direct loopback connection, the only kind
// that may set up the device.
func fromLocalConsole(request *http.Request) {
	request.RemoteAddr, request.Host = "127.0.0.1:41234", "127.0.0.1:8080"
}

// apiCredentials stands in for the Host Agent's provisioning of SMB
// passwords; it fails with err when that is set.
type apiCredentials struct{ err error }

func (c apiCredentials) SetCredential(context.Context, accounts.CredentialRequest) error {
	return c.err
}
func (apiCredentials) DisableCredential(context.Context, string) error             { return nil }
func (apiCredentials) GrantViewing(context.Context, accounts.ViewingRequest) error { return nil }
func (apiCredentials) RevokeViewing(context.Context, string) error                 { return nil }

// An account the host could not make is an error with a code of its own: the
// page then says what to repair instead of that the account exists.
func TestProductAPIReportsCredentialProvisioningFailure(t *testing.T) {
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, apiCredentials{errors.New("the host refused useradd")}, accounts.Options{PasswordCost: fixturePasswordCost})
	console := place{t: t, host: "127.0.0.1:8080", handler: checkedProduct(t, householdDependencies(service, httpapi.ProductDependencies{}))}
	if got := console.send(http.MethodPost, "/api/v1/setup/admin", ownerSignsIn, ""); got.Code != http.StatusServiceUnavailable || answerCode(got) != "credential_provision_failed" {
		t.Fatalf("setup = %d %s, want 503 credential_provision_failed", got.Code, got.Body.String())
	}
}

// What a family does with its files through the product: the rules are
// internal/files's, the operations, headers and refusals are kept here.
func TestAMemberKeepsFilesInTheirSpaces(t *testing.T) {
	store, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	h := openHousehold(t, httpapi.ProductDependencies{})
	h = h.with(t, httpapi.ProductDependencies{Files: files.NewLocalService(store, filepath.Join(t.TempDir(), "volume"), h.accounts,
		files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})})
	var spaces struct{ Items []accounts.Space }
	h.alice.read("/api/v1/spaces", &spaces)
	private := ""
	for _, space := range spaces.Items {
		if space.Kind == accounts.SpaceKindPrivate && space.OwnerUserID == h.member.ID {
			private = "/api/v1/spaces/" + space.ID
		}
	}
	if len(spaces.Items) != 2 || private == "" {
		t.Fatalf("alice sees %+v, want the shared space and her own", spaces.Items)
	}

	var directory, uploaded, restored files.Entry
	decode(t, h.alice.do(http.MethodPost, private+"/directories", `{"parentId":"","name":"Docs"}`, nil, http.StatusCreated).Body, &directory)
	content := "\x89PNG\r\n\x1a\npreview"
	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	_ = writer.WriteField("parentId", directory.ID)
	part, _ := writer.CreateFormFile("file", "preview.png")
	_, _ = part.Write([]byte(content))
	_ = writer.Close()
	decode(t, h.alice.do(http.MethodPost, private+"/uploads", form.String(), map[string]string{"Content-Type": writer.FormDataContentType()}, http.StatusCreated).Body, &uploaded)
	entries := func() string {
		t.Helper()
		var listed struct{ Items []files.Entry }
		h.alice.read(private+"/entries?parentId="+directory.ID, &listed)
		var names []string
		for _, entry := range listed.Items {
			names = append(names, entry.Name)
		}
		return strings.Join(names, ",")
	}
	if got := entries(); got != "preview.png" {
		t.Fatalf("after the upload the directory holds %q", got)
	}
	for query, disposition := range map[string]string{"": "attachment", "?disposition=inline": "inline"} {
		got := h.alice.do(http.MethodGet, "/api/v1/files/"+uploaded.ID+"/content"+query, "", nil, http.StatusOK)
		if got.Body.String() != content || got.Header().Get("Content-Disposition") != disposition+`; filename=preview.png` || got.Header().Get("Content-Type") != "image/png" {
			t.Fatalf("content%s = %q with %v", query, got.Body.String(), got.Header())
		}
	}
	h.owner.refused(http.MethodGet, "/api/v1/files/"+uploaded.ID+"/content", "", http.StatusForbidden, "forbidden")

	var binned files.TrashItem
	decode(t, h.alice.do(http.MethodDelete, "/api/v1/files/"+uploaded.ID, "", nil, http.StatusOK).Body, &binned)
	restore := "/api/v1/trash/" + binned.ID + "/restore"
	h.alice.refused(http.MethodPost, restore, `{"name":"restored.txt","conflict":"overwrite"}`, http.StatusBadRequest, "invalid_request")
	if got := entries(); got != "" {
		t.Fatalf("a refused restore left %q", got)
	}
	decode(t, h.alice.do(http.MethodPost, restore, `{"parentId":"`+directory.ID+`","name":"restored.txt","conflict":"rename"}`, nil, http.StatusOK).Body, &restored)
	if got := entries(); restored.Name != "restored.txt" || got != "restored.txt" {
		t.Fatalf("restored %+v, the directory holds %q", restored, got)
	}
	h.alice.do(http.MethodPost, private+"/snapshots", `{"name":"manual-1"}`, nil, http.StatusCreated)
	if got := h.alice.activity("?category=file").actions(); !strings.Contains(strings.Join(got, ","), "file.uploaded") {
		t.Fatalf("alice's file activity = %v", got)
	}
}

// The terminal is a root shell to be: a request reaches it only from an
// administrator.
func TestOnlyAnAdministratorReachesTheTerminal(t *testing.T) {
	calls := 0
	h := openHousehold(t, httpapi.ProductDependencies{Terminal: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"enabled":true}`))
	})})
	h.visitor.refused(http.MethodGet, "/api/v1/terminal", "", http.StatusUnauthorized, "authentication_required")
	h.alice.refused(http.MethodGet, "/api/v1/terminal", "", http.StatusForbidden, "forbidden")
	if calls != 0 {
		t.Fatalf("%d refused requests reached the terminal", calls)
	}
	h.owner.do(http.MethodGet, "/api/v1/terminal", "", nil, http.StatusOK)
	if calls != 1 {
		t.Fatalf("the terminal was called %d times, want once", calls)
	}
}

// A service that did not start answers 503 with its own code, by which the
// desktop tells what is missing; the rest of the product goes on.
func TestAMissingServiceIsNamed(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{})
	// The contract leaves this 503 out of the operations' answers.
	owner := h.owner.at(httpapi.NewProduct(householdDependencies(h.accounts, httpapi.ProductDependencies{})))
	for path, code := range map[string]string{
		"/api/v1/terminal":           "terminal_unavailable",
		"/api/v1/volumes":            "storage_unavailable",
		"/api/v1/spaces/any/entries": "files_unavailable",
		"/api/v1/wallpaper":          "personalization_unavailable",
		"/api/v1/system-logs":        "logs_unavailable",
	} {
		owner.refused(http.MethodGet, path, "", http.StatusServiceUnavailable, code)
	}
	owner.do(http.MethodGet, "/api/v1/host-state", "", nil, http.StatusOK)
}
