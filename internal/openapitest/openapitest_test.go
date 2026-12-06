package openapitest_test

import (
	"errors"
	"net/http"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/openapitest"
)

// Response tells an undeclared status from a body that is not what the
// contract says, and only an answer that keeps to the contract counts as a
// checked success.
func TestResponseTellsHowAnAnswerLeavesTheContract(t *testing.T) {
	operation, input, err := openapitest.Find(http.MethodGet, "/api/v1/setup/status?ignored=1")
	if err != nil || operation != "GET /api/v1/setup/status" {
		t.Fatalf("Find() = %q, %v", operation, err)
	}
	if _, _, err := openapitest.Find(http.MethodGet, "/api/v1/no-such-thing"); err == nil {
		t.Fatal("Find() of a path the contract lacks did not fail")
	}
	asJSON := http.Header{"Content-Type": {"application/json"}}
	if err := openapitest.Response(input, http.StatusTeapot, asJSON, []byte(`{}`)); !errors.Is(err, openapitest.ErrUndeclaredStatus) {
		t.Errorf("an undeclared status = %v, want ErrUndeclaredStatus", err)
	}
	if err := openapitest.Response(input, http.StatusOK, asJSON, []byte(`{"setupRequired":true}`)); err == nil || errors.Is(err, openapitest.ErrUndeclaredStatus) {
		t.Errorf("a body without a required field = %v, want another error", err)
	}
	if missing := mustWithoutSuccess(t); !slices.Contains(missing, operation) {
		t.Fatalf("%s counts as checked before an answer kept to the contract", operation)
	}
	if err := openapitest.Response(input, http.StatusOK, asJSON, []byte(`{"setupRequired":true,"setupAllowed":false}`)); err != nil {
		t.Fatalf("an answer that keeps to the contract = %v", err)
	}
	if slices.Contains(mustWithoutSuccess(t), operation) {
		t.Fatalf("%s does not count as checked after an answer kept to the contract", operation)
	}
}

func mustWithoutSuccess(t *testing.T) []string {
	t.Helper()
	missing, err := openapitest.WithoutSuccess()
	if err != nil {
		t.Fatal(err)
	}
	return missing
}
