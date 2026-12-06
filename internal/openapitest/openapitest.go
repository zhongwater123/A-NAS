// Package openapitest gives contract tests the product API contract. They
// load the bundle that the Web client's types come from (api.Bundle), so a
// server that passes them answers what the Web client compiles against. The
// split source would need kin-openapi to resolve references across files the
// way Redocly CLI does; the bundle has none, and `make check` keeps it equal
// to the source.
package openapitest

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	legacyrouter "github.com/getkin/kin-openapi/routers/legacy"

	"github.com/zhongwater123/A-NAS/api"
)

// The contract is parsed and validated once per test binary: tests only read
// it, and kin-openapi keeps its compiled patterns in a sync.Map.
var (
	contract = sync.OnceValues(func() (*openapi3.T, error) {
		document, err := openapi3.NewLoader().LoadFromData(api.Bundle)
		if err != nil {
			return nil, err
		}
		return document, document.Validate(context.Background())
	})
	router = sync.OnceValues(func() (routers.Router, error) {
		document, err := contract()
		if err != nil {
			return nil, err
		}
		return legacyrouter.NewRouter(document)
	})
)

// Document returns the contract, validated.
func Document(t testing.TB) *openapi3.T {
	t.Helper()
	document, err := contract()
	if err != nil {
		t.Fatalf("load OpenAPI document: %v", err)
	}
	return document
}

// Router returns a router that finds the contract's operation for a request.
func Router(t testing.TB) routers.Router {
	t.Helper()
	found, err := router()
	if err != nil {
		t.Fatalf("create OpenAPI router: %v", err)
	}
	return found
}

// Check fails the test unless request and the response it got keep to the
// contract. Serving consumes a request's body, so request is a second one
// made the same way.
func Check(t testing.TB, request *http.Request, recorder *httptest.ResponseRecorder) {
	t.Helper()
	route, params, err := Router(t).FindRoute(request)
	if err != nil {
		t.Fatalf("find OpenAPI route for %s %s: %v", request.Method, request.URL.Path, err)
	}
	input := &openapi3filter.RequestValidationInput{Request: request, PathParams: params, Route: route, Options: &openapi3filter.Options{
		AuthenticationFunc: func(context.Context, *openapi3filter.AuthenticationInput) error { return nil },
	}}
	if err := openapi3filter.ValidateRequest(context.Background(), input); err != nil {
		t.Fatalf("validate %s %s request: %v", request.Method, request.URL.Path, err)
	}
	if err := Response(input, recorder.Code, recorder.Header(), recorder.Body.Bytes()); err != nil {
		t.Fatalf("validate %s %s response: %v", request.Method, request.URL.Path, err)
	}
}

// ErrUndeclaredStatus is how an answer leaves the contract when the contract
// declares no such status for the operation (Response).
var ErrUndeclaredStatus = errors.New("the contract declares no such status for the operation")

// Response is the one check of an answer against the contract, whoever made
// the request: a test of this repository (Check) or a tool (Find). It fails
// unless the contract declares the status for input's operation, with
// ErrUndeclaredStatus, and unless the body and headers are what the contract
// says of that status. An answer that keeps to it is recorded for
// WithoutSuccess.
func Response(input *openapi3filter.RequestValidationInput, status int, header http.Header, body []byte) error {
	response := &openapi3filter.ResponseValidationInput{RequestValidationInput: input, Status: status, Header: header,
		Options: &openapi3filter.Options{IncludeResponseStatus: true}}
	response.SetBodyBytes(body)
	if err := openapi3filter.ValidateResponse(context.Background(), response); err != nil {
		if responses := input.Route.Operation.Responses; responses.Status(status) == nil && responses.Default() == nil {
			return fmt.Errorf("%w: %w", ErrUndeclaredStatus, err)
		}
		return err
	}
	Record(input.Route, status)
	return nil
}

// Find returns the contract's operation that a request for target (a path
// and its query) asks, named as WithoutSuccess names it, and the input
// Response checks the answer with. It is for a request a tool made from the
// contract (internal/httpapi runs one over every operation): the request is
// not checked, since how the server takes what the contract allows is what
// the tool asks.
func Find(method, target string) (string, *openapi3filter.RequestValidationInput, error) {
	document, err := contract()
	if err != nil {
		return "", nil, err
	}
	// The router matches a request against the address of the contract's
	// server, wherever the Product Service that answered listens.
	if len(document.Servers) > 0 {
		target = strings.TrimSuffix(document.Servers[0].URL, "/") + target
	}
	request, err := http.NewRequest(method, target, nil)
	if err != nil {
		return "", nil, err
	}
	found, err := router()
	if err != nil {
		return "", nil, err
	}
	route, params, err := found.FindRoute(request)
	if err != nil {
		return "", nil, err
	}
	return name(route.Method, route.Path), &openapi3filter.RequestValidationInput{Request: request, PathParams: params, Route: route}, nil
}

// Operations lists every operation of the contract, as WithoutSuccess names
// them.
func Operations() ([]string, error) {
	document, err := contract()
	if err != nil {
		return nil, err
	}
	var operations []string
	for path, item := range document.Paths.Map() {
		for method := range item.Operations() {
			operations = append(operations, name(method, path))
		}
	}
	slices.Sort(operations)
	return operations, nil
}

// name is how this package names an operation: "METHOD /path".
func name(method, path string) string {
	return method + " " + path
}

// declaresSuccess tells whether the contract has a 2xx answer for the
// operation. An upgrade to a WebSocket (101) has none, nor has an endpoint
// whose successful answers a protocol of its own describes: there is no
// success to check against the contract.
func declaresSuccess(operation *openapi3.Operation) bool {
	for status := range operation.Responses.Map() {
		if strings.HasPrefix(status, "2") {
			return true
		}
	}
	return false
}

// checked holds, per operation, the statuses of the exchanges checked
// against the contract in this test binary.
var checked = struct {
	sync.Mutex
	statuses map[string]map[int]bool
}{statuses: map[string]map[int]bool{}}

// Record notes that an exchange on route answered status and kept to the
// contract.
func Record(route *routers.Route, status int) {
	operation := name(route.Method, route.Path)
	checked.Lock()
	defer checked.Unlock()
	if checked.statuses[operation] == nil {
		checked.statuses[operation] = map[int]bool{}
	}
	checked.statuses[operation][status] = true
}

// WithoutSuccess lists, sorted by path, the contract's operations that no
// checked exchange answered with a 2xx status (#273), of those the contract
// declares one for.
func WithoutSuccess() ([]string, error) {
	document, err := contract()
	if err != nil {
		return nil, err
	}
	checked.Lock()
	defer checked.Unlock()
	var missing []string
	for path, item := range document.Paths.Map() {
		for method, declared := range item.Operations() {
			operation := name(method, path)
			if !declaresSuccess(declared) {
				continue
			}
			if !slices.ContainsFunc(slices.Collect(maps.Keys(checked.statuses[operation])), func(status int) bool { return status >= 200 && status < 300 }) {
				missing = append(missing, operation)
			}
		}
	}
	slices.SortFunc(missing, func(a, b string) int {
		return strings.Compare(a[strings.IndexByte(a, ' '):], b[strings.IndexByte(b, ' '):])
	})
	return missing, nil
}
