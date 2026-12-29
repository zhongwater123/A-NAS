package httpapi_test

import (
	"net/http"
	"testing"
)

// The sign-in page on the device's own screen reads when it sleeps before
// anyone signs in; only an administrator chooses it.
func TestOnlyAdministratorsChooseWhenTheLocalScreenSleeps(t *testing.T) {
	h := openHousehold(t, personalizedProduct(t))
	const path = "/api/v1/local-display"
	sleepsAfter := func(want int) {
		t.Helper()
		var display struct{ SleepAfterMinutes int }
		if h.visitor.read(path, &display); display.SleepAfterMinutes != want {
			t.Fatalf("the screen sleeps after %d minutes, want %d", display.SleepAfterMinutes, want)
		}
	}
	sleepsAfter(30)
	h.owner.do(http.MethodPut, path, `{"sleepAfterMinutes":10}`, nil, http.StatusOK)
	sleepsAfter(10)
	h.alice.refused(http.MethodPut, path, `{"sleepAfterMinutes":0}`, http.StatusForbidden, "forbidden")
	for body, status := range map[string]int{
		`{"sleepAfterMinutes":15}`: http.StatusUnprocessableEntity,
		`{"sleepAfterMinutes":-1}`: http.StatusUnprocessableEntity,
		`{}`:                       http.StatusBadRequest,
		`{"sleepAfter":30}`:        http.StatusBadRequest,
	} {
		code := "invalid_request"
		if status == http.StatusUnprocessableEntity {
			code = "validation_failed"
		}
		h.owner.refused(http.MethodPut, path, body, status, code)
	}
	sleepsAfter(10)
}
