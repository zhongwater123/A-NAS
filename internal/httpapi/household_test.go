package httpapi_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/personalization"
)

const (
	ownerPassword = "correct horse battery staple"
	alicePassword = "alice password for testing"
)

// household is the product as a family has it: owner, its administrator, and
// alice, a member, each signed in from a browser of the home network, and
// visitor, who is not signed in.
type household struct {
	accounts              *accounts.Service
	database              string
	handler               http.Handler
	admin, member         accounts.User
	owner, alice, visitor resident
}

// openHousehold serves the product with these dependencies and its accounts.
// Every exchange is checked against the contract.
func openHousehold(t *testing.T, dependencies httpapi.ProductDependencies) household {
	t.Helper()
	var h household
	var err error
	h.accounts, h.database = householdAccounts(t, accounts.Options{PasswordCost: fixturePasswordCost})
	if h.admin, err = h.accounts.SetupAdministrator(t.Context(), "owner", ownerPassword); err != nil {
		t.Fatal(err)
	}
	if h.member, err = h.accounts.CreateMember(t.Context(), h.admin, "alice", alicePassword); err != nil {
		t.Fatal(err)
	}
	h.handler = checkedProduct(t, householdDependencies(h.accounts, dependencies))
	h.visitor = resident{&contractClient{t: t, handler: h.handler}}
	h.owner = h.visitor.signIn("owner", ownerPassword, "192.0.2.10")
	h.alice = h.visitor.signIn("alice", alicePassword, "192.0.2.20")
	return h
}

// with is the household at a product with other dependencies, for services
// that need its accounts.
func (h household) with(t *testing.T, dependencies httpapi.ProductDependencies) household {
	t.Helper()
	return h.at(checkedProduct(t, householdDependencies(h.accounts, dependencies)))
}

// at is the household at another product with the same accounts, whose
// sessions go on.
func (h household) at(handler http.Handler) household {
	h.handler, h.owner, h.alice, h.visitor = handler, h.owner.at(handler), h.alice.at(handler), h.visitor.at(handler)
	return h
}

// householdAccounts is an account service without accounts, and its database.
func householdAccounts(t *testing.T, options accounts.Options) (*accounts.Service, string) {
	t.Helper()
	database := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(database)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return accounts.NewService(store, apiCredentials{}, options), database
}

// householdDependencies fills in what a test does not name: a healthy
// simulated host and a logger nobody reads.
func householdDependencies(service *accounts.Service, dependencies httpapi.ProductDependencies) httpapi.ProductDependencies {
	dependencies.Accounts = service
	if dependencies.Reader == nil {
		dependencies.Reader = fake.NewHealthy()
	}
	if dependencies.DataSource == "" {
		dependencies.DataSource = httpapi.DataSourceSimulated
	}
	if dependencies.ProductVersion == "" {
		dependencies.ProductVersion = "test-version"
	}
	dependencies.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	return dependencies
}

// personalizedProduct is a product with the household's settings: wallpaper,
// screen and what else each member chose.
func personalizedProduct(t *testing.T) httpapi.ProductDependencies {
	t.Helper()
	settings, err := personalization.Open(filepath.Join(t.TempDir(), "personalization.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = settings.Close() })
	return httpapi.ProductDependencies{Personalization: settings}
}

// resident is one browser of a household.
type resident struct{ *contractClient }

func (r resident) signIn(username, password, address string) resident {
	r.t.Helper()
	client := contractClient{t: r.t, handler: r.handler, forwardedFor: address}
	answer := client.do(http.MethodPost, "/api/v1/session", `{"username":"`+username+`","password":"`+password+`"}`, nil, http.StatusOK)
	var session struct{ CSRFToken string }
	decode(r.t, answer.Body, &session)
	client.cookie, client.csrf = answer.Result().Cookies()[0], session.CSRFToken
	return resident{&client}
}

// at is the same browser at another product with the same accounts.
func (r resident) at(handler http.Handler) resident {
	client := *r.contractClient
	client.handler = handler
	return resident{&client}
}

// read gets path and decodes the answer into target.
func (r resident) read(path string, target any) *httptest.ResponseRecorder {
	r.t.Helper()
	answer := r.do(http.MethodGet, path, "", nil, http.StatusOK)
	decode(r.t, answer.Body, target)
	return answer
}

// refused sends a request, also one the contract itself rules out, and checks
// the status and the code of the refusal.
func (r resident) refused(method, path, body string, status int, code string) *httptest.ResponseRecorder {
	r.t.Helper()
	recorder := httptest.NewRecorder()
	r.handler.ServeHTTP(recorder, r.request(method, path, body, nil))
	if recorder.Code != status || answerCode(recorder) != code {
		r.t.Errorf("%s %s %.200s = %d %s, want %d %s", method, path, body, recorder.Code, recorder.Body.String(), status, code)
	}
	return recorder
}
