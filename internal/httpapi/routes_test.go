package httpapi_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"

	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/assistantkeyapi"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/modules"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/scoringapi"
	"github.com/zhongwater123/A-NAS/internal/systemupdateapi"
	"github.com/zhongwater123/A-NAS/internal/websearch"
	"github.com/zhongwater123/A-NAS/internal/websearchapi"
)

// routedHousehold is a household at a product with every API mounted, behind
// stand-ins that the guard never lets a request reach.
func routedHousehold(t *testing.T) household {
	t.Helper()
	unreached := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("%s %s passed the guard", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusTeapot)
	})
	h := openHousehold(t, httpapi.ProductDependencies{})
	return h.at(httpapi.NewProduct(httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: h.accounts,
		Terminal: unreached, Containers: unreached, Apps: unreached, AppShortcuts: unreached, Photos: unreached,
		Shares: unreached, Family: unreached, Montage: unreached, Workspace: unreached, Media: unreached, Feedback: unreached, Transfers: unreached, Assistant: unreached,
		Modules:      []modules.Module{{ID: scoringapi.ID, Mounts: scoringapi.Mounts(), Handler: unreached}},
		WebSearch:    websearchapi.New(nil, websearch.Release{}, nil),
		SystemUpdate: systemupdateapi.New(nil, nil, nil, nil),
		AssistantKey: assistantkeyapi.New(nil, nil),
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
	}))
}

var pathParameter = regexp.MustCompile(`\{[^}]+\}`)

// routeKey names an operation or route by its method and its path with
// every parameter left anonymous.
func routeKey(method, path string) string {
	return method + " " + pathParameter.ReplaceAllString(path, "{}")
}

// specifiedPosture is the posture the specification gives an operation: by
// its security, and by x-anas-posture for what security cannot say. Unset
// means that the two contradict each other. Session also stands for Mutation,
// which a route's method already tells.
func specifiedPosture(operation *openapi3.Operation) apiroute.Posture {
	scheme := "session"
	if operation.Security != nil {
		switch security := *operation.Security; {
		case len(security) == 0:
			scheme = "none"
		case len(security) == 1 && security[0]["bearerAuth"] != nil:
			scheme = "bearer"
		case len(security) == 1 && security[0]["deviceAuth"] != nil:
			scheme = "device"
		}
	}
	marker, _ := operation.Extensions["x-anas-posture"].(string)
	return map[[2]string]apiroute.Posture{
		{"none", ""}: apiroute.Public, {"session", ""}: apiroute.Session, {"session", "admin"}: apiroute.Admin,
		{"bearer", "agent"}: apiroute.Agent, {"device", "device"}: apiroute.Device,
	}[[2]string{scheme, marker}]
}

// Someone whose password an administrator chose can do nothing but choose
// their own; these operations are what that and reading the notice about it
// need.
var openDuringPasswordChange = map[string]bool{
	"GET /api/v1/session":                                     true,
	"DELETE /api/v1/session":                                  true,
	"POST /api/v1/session/password":                           true,
	"GET /api/v1/notifications":                               true,
	"POST /api/v1/notifications/{notificationId}/acknowledge": true,
}

// Every operation in the specification has a route, also beneath the prefix
// of a mounted API (#273), and the guard answers for its posture before any
// handler runs: 401 without a session, 403 without its CSRF token for
// anything but a read (#192), for a member on an administrator's operation
// (#270), whatever the service behind it checks, and for someone who must
// first choose a password.
func TestEveryOperationIsRoutedBehindItsPosture(t *testing.T) {
	h := routedHousehold(t)
	bob, err := h.accounts.CreateMember(t.Context(), h.admin, "bob", alicePassword)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.accounts.ResetCredential(t.Context(), h.admin, bob.ID, "chosen by the administrator"); err != nil {
		t.Fatal(err)
	}
	newcomer := h.visitor.signIn("bob", "chosen by the administrator", "192.0.2.30")
	forged := h.owner.at(h.handler)
	routed := map[string]bool{}
	for _, route := range httpapi.Routes(h.handler) {
		routed[routeKey(route.Method, route.Pattern)] = true
	}
	walked := map[apiroute.Posture]int{}
	for path, item := range openapitest.Document(t).Paths.Map() {
		target := pathParameter.ReplaceAllString(path, "x")
		for method, operation := range item.Operations() {
			name, posture := method+" "+path, specifiedPosture(operation)
			walked[posture]++
			if httpapi.RoutePattern(h.handler, httptest.NewRequest(method, target, nil)) == "/" || !routed[routeKey(method, path)] {
				t.Errorf("%s has no route", name)
				continue
			}
			if posture == apiroute.Public {
				continue
			}
			h.visitor.refused(method, target, "{}", http.StatusUnauthorized, "authentication_required")
			if posture == apiroute.Agent || posture == apiroute.Device {
				// Neither takes a session: the cookie alone is no token
				// (ADR 0040).
				h.owner.refused(method, target, "{}", http.StatusUnauthorized, "authentication_required")
				continue
			}
			if !apiroute.Safe(method) {
				for _, token := range []string{"", "not-the-token"} {
					forged.csrf = token
					forged.refused(method, target, "{}", http.StatusForbidden, "csrf_failed")
				}
			}
			if posture == apiroute.Admin {
				h.alice.refused(method, target, "{}", http.StatusForbidden, "forbidden")
			}
			if !openDuringPasswordChange[name] {
				newcomer.refused(method, target, "{}", http.StatusForbidden, "password_change_required")
			}
		}
	}
	if walked[apiroute.Session] < 180 || walked[apiroute.Admin] < 20 || walked[apiroute.Agent] == 0 || walked[apiroute.Device] == 0 {
		t.Fatalf("walked only %v operations", walked)
	}
	newcomer.do(http.MethodGet, "/api/v1/notifications", "", nil, http.StatusOK)
	newcomer.do(http.MethodPost, "/api/v1/session/password", `{"currentPassword":"chosen by the administrator","newPassword":"chosen by bob himself"}`, nil, http.StatusNoContent)
}

// Every route the product registers is in the specification, also each
// operation a mounted API serves (#273), with the posture that the
// specification's security and x-anas-posture give it (#270).
func TestEveryRouteIsSpecifiedWithItsPosture(t *testing.T) {
	specified := map[string]*openapi3.Operation{}
	for path, item := range openapitest.Document(t).Paths.Map() {
		for method, operation := range item.Operations() {
			specified[routeKey(method, path)] = operation
		}
	}
	routes := httpapi.Routes(routedHousehold(t).handler)
	if len(routes) < 200 {
		t.Fatalf("expanded only %d routes", len(routes))
	}
	for _, route := range routes {
		operation, ok := specified[routeKey(route.Method, route.Pattern)]
		if !ok {
			t.Errorf("route %s %s is not in the specification", route.Method, route.Pattern)
			continue
		}
		posture := route.Posture
		if posture == apiroute.Mutation {
			posture = apiroute.Session
		}
		if want := specifiedPosture(operation); posture != want {
			t.Errorf("route %s %s is %s, but the specification's security and x-anas-posture say %s", route.Method, route.Pattern, route.Posture, want)
		}
	}
}
