package httpapi_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/assistantkeyapi"
	"github.com/zhongwater123/A-NAS/internal/cloakapi"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/modules"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/scoringapi"
	"github.com/zhongwater123/A-NAS/internal/systemupdateapi"
	"github.com/zhongwater123/A-NAS/internal/websearch"
	"github.com/zhongwater123/A-NAS/internal/websearchapi"
)

// routedProduct is a product with every API mounted, behind stand-ins that
// the guard never lets a request reach, and an administrator's session.
func routedProduct(t *testing.T) (http.Handler, *http.Cookie) {
	t.Helper()
	product, owner, _ := routedSessions(t)
	return product, &http.Cookie{Name: "anas_session", Value: owner.Token}
}

// routedSessions is routedProduct with the sessions of an administrator and
// of a member.
func routedSessions(t *testing.T) (http.Handler, accounts.Session, accounts.Session) {
	t.Helper()
	product, _, owner, member := routedAccounts(t)
	return product, owner, member
}

// routedAccounts is routedSessions with the account service behind them.
func routedAccounts(t *testing.T) (http.Handler, *accounts.Service, accounts.Session, accounts.Session) {
	t.Helper()
	ctx := context.Background()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	if _, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	owner, err := service.Authenticate(signedInDirectly(ctx), "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.CreateMember(ctx, owner.User, "member", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	member, err := service.Authenticate(signedInDirectly(ctx), "member", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	unreached := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("%s %s passed the guard", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusTeapot)
	})
	product := httpapi.NewProduct(httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: service,
		Terminal: unreached, Containers: unreached, Apps: unreached, AppShortcuts: unreached, Photos: unreached,
		Shares: unreached, Family: unreached, Montage: unreached, Workspace: unreached, Media: unreached, Feedback: unreached, Transfers: unreached, Assistant: unreached,
		Modules:      []modules.Module{{ID: scoringapi.ID, Mounts: scoringapi.Mounts(), Handler: unreached}},
		WebSearch:    websearchapi.New(nil, websearch.Release{}, nil),
		SystemUpdate: systemupdateapi.New(nil, nil, nil, nil),
		AssistantKey: assistantkeyapi.New(nil, nil),
		Cloak:        cloakapi.New(nil, nil),
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	return product, service, owner, member
}

var pathParameter = regexp.MustCompile(`\{[^}]+\}`)

// routeKey names an operation or route by its method and its path with
// every parameter left anonymous.
func routeKey(method, path string) string {
	return method + " " + pathParameter.ReplaceAllString(path, "{}")
}

// Every operation in the specification has a route, also beneath the
// prefix of a mounted API (#273), and the guard answers for its posture
// before any handler runs: 401 without a session cookie, and 403 without the
// CSRF token for anything but a read (#192).
func TestEveryOperationIsRoutedBehindItsPosture(t *testing.T) {
	product, cookie := routedProduct(t)
	document := openapitest.Document(t)
	routed := map[string]bool{}
	for _, route := range httpapi.Routes(product) {
		routed[routeKey(route.Method, route.Pattern)] = true
	}
	operations := 0
	for path, item := range document.Paths.Map() {
		target := "http://127.0.0.1:8080" + pathParameter.ReplaceAllString(path, "x")
		for method, operation := range item.Operations() {
			operations++
			name := method + " " + path
			if pattern := httpapi.RoutePattern(product, httptest.NewRequest(method, target, nil)); pattern == "/" || !routed[routeKey(method, path)] {
				t.Errorf("%s has no route", name)
				continue
			}
			if operation.Security != nil && len(*operation.Security) == 0 {
				continue
			}
			recorder := httptest.NewRecorder()
			product.ServeHTTP(recorder, httptest.NewRequest(method, target, nil))
			if recorder.Code != http.StatusUnauthorized || answerCode(recorder) != "authentication_required" {
				t.Errorf("%s without a session = %d %s, want 401 authentication_required", name, recorder.Code, recorder.Body.String())
			}
			if marker := operation.Extensions["x-anas-posture"]; marker == "agent" || marker == "device" {
				// An agent route takes no session at all: the cookie alone
				// is refused as no token (ADR 0040).
				request := httptest.NewRequest(method, target, strings.NewReader("{}"))
				request.AddCookie(cookie)
				recorder = httptest.NewRecorder()
				product.ServeHTTP(recorder, request)
				if recorder.Code != http.StatusUnauthorized || answerCode(recorder) != "authentication_required" {
					t.Errorf("%s with a session cookie = %d %s, want 401 authentication_required", name, recorder.Code, recorder.Body.String())
				}
				continue
			}
			if apiroute.Safe(method) {
				continue
			}
			request := httptest.NewRequest(method, target, strings.NewReader("{}"))
			request.Header.Set("Content-Type", "application/json")
			request.AddCookie(cookie)
			recorder = httptest.NewRecorder()
			product.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusForbidden || answerCode(recorder) != "csrf_failed" {
				t.Errorf("%s without the CSRF token = %d %s, want 403 csrf_failed", name, recorder.Code, recorder.Body.String())
			}
		}
	}
	if operations < 200 {
		t.Fatalf("walked only %d operations", operations)
	}
}

// Every route the product registers is in the specification, also each
// operation a mounted API serves (#273); the routes that need no session are
// exactly the operations without security, and the administrator's routes
// exactly those marked x-anas-posture: admin (#270).
func TestEveryRouteIsSpecifiedWithItsPosture(t *testing.T) {
	product, _ := routedProduct(t)
	document := openapitest.Document(t)
	specified := map[string]*openapi3.Operation{}
	for path, item := range document.Paths.Map() {
		for method, operation := range item.Operations() {
			specified[routeKey(method, path)] = operation
		}
	}
	routes := httpapi.Routes(product)
	if len(routes) < 200 {
		t.Fatalf("expanded only %d routes", len(routes))
	}
	for _, route := range routes {
		operation, ok := specified[routeKey(route.Method, route.Pattern)]
		if !ok {
			t.Errorf("route %s %s is not in the specification", route.Method, route.Pattern)
			continue
		}
		public := operation.Security != nil && len(*operation.Security) == 0
		if public != (route.Posture == apiroute.Public) {
			t.Errorf("route %s %s is %s, but the specification says public = %v", route.Method, route.Pattern, route.Posture, public)
		}
		marker := operation.Extensions["x-anas-posture"]
		if marker != nil && marker != "admin" && marker != "agent" && marker != "device" {
			t.Errorf("operation %s %s has x-anas-posture %v; the values are admin, agent and device", route.Method, route.Pattern, marker)
		}
		if (marker == "admin") != (route.Posture == apiroute.Admin) {
			t.Errorf("route %s %s is %s, but the specification says x-anas-posture %v", route.Method, route.Pattern, route.Posture, marker)
		}
		bearer := operation.Security != nil && len(*operation.Security) == 1 && (*operation.Security)[0]["bearerAuth"] != nil
		if (marker == "agent") != (route.Posture == apiroute.Agent) || (marker == "agent") != bearer {
			t.Errorf("route %s %s is %s, but the specification says x-anas-posture %v with bearerAuth = %v", route.Method, route.Pattern, route.Posture, marker, bearer)
		}
		device := operation.Security != nil && len(*operation.Security) == 1 && (*operation.Security)[0]["deviceAuth"] != nil
		if (marker == "device") != (route.Posture == apiroute.Device) || (marker == "device") != device {
			t.Errorf("route %s %s is %s, but the specification says x-anas-posture %v with deviceAuth = %v", route.Method, route.Pattern, route.Posture, marker, device)
		}
	}
}

// A member is refused every administrator route before its handler runs,
// even with a valid CSRF token: one posture changed by mistake fails here,
// whatever the service behind it checks (#270).
func TestMembersAreRefusedEveryAdministratorRoute(t *testing.T) {
	product, _, member := routedSessions(t)
	checked := 0
	for _, route := range httpapi.Routes(product) {
		if route.Posture != apiroute.Admin {
			continue
		}
		checked++
		request := httptest.NewRequest(route.Method, "http://127.0.0.1:8080"+pathParameter.ReplaceAllString(route.Pattern, "x"), strings.NewReader("{}"))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-CSRF-Token", member.CSRFToken)
		request.AddCookie(&http.Cookie{Name: "anas_session", Value: member.Token})
		recorder := httptest.NewRecorder()
		product.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusForbidden || answerCode(recorder) != "forbidden" {
			t.Errorf("member %s %s = %d %s, want 403 forbidden", route.Method, route.Pattern, recorder.Code, recorder.Body.String())
		}
	}
	if checked < 20 {
		t.Fatalf("checked only %d administrator routes", checked)
	}
}

// Someone whose password an administrator chose can do nothing but choose
// their own: every operation that takes a session refuses theirs, reads and
// writes alike, except the ones listed here, which are what choosing a
// password and reading the notice about it need.
func TestAPasswordAnAdministratorChoseOpensNothingButItsChange(t *testing.T) {
	allowed := map[string]bool{
		"GET /api/v1/session":                                     true,
		"DELETE /api/v1/session":                                  true,
		"POST /api/v1/session/password":                           true,
		"GET /api/v1/notifications":                               true,
		"POST /api/v1/notifications/{notificationId}/acknowledge": true,
	}
	product, service, owner, member := routedAccounts(t)
	ctx := context.Background()
	if err := service.ResetCredential(ctx, owner.User, member.User.ID, "chosen by the administrator"); err != nil {
		t.Fatal(err)
	}
	session, err := service.Authenticate(signedInDirectly(ctx), "member", "chosen by the administrator")
	if err != nil {
		t.Fatal(err)
	}
	if !session.User.MustChangePassword {
		t.Fatal("the member need not change the password, so the walk below shows nothing")
	}
	refused := 0
	for path, item := range openapitest.Document(t).Paths.Map() {
		target := "http://127.0.0.1:8080" + pathParameter.ReplaceAllString(path, "x")
		for method, operation := range item.Operations() {
			name := method + " " + path
			marker := operation.Extensions["x-anas-posture"]
			public := operation.Security != nil && len(*operation.Security) == 0
			if public || marker == "agent" || marker == "device" {
				continue
			}
			if allowed[name] {
				delete(allowed, name)
				continue
			}
			refused++
			request := httptest.NewRequest(method, target, strings.NewReader("{}"))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("X-CSRF-Token", session.CSRFToken)
			request.AddCookie(&http.Cookie{Name: "anas_session", Value: session.Token})
			recorder := httptest.NewRecorder()
			product.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusForbidden || answerCode(recorder) != "password_change_required" {
				t.Errorf("%s = %d %s, want 403 password_change_required", name, recorder.Code, recorder.Body.String())
			}
		}
	}
	if refused < 200 {
		t.Fatalf("walked only %d operations", refused)
	}
	for name := range allowed {
		t.Errorf("%s is allowed here but is no operation of the contract", name)
	}
}
