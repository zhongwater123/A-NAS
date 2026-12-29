package httpapi

import (
	"net/http"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/apiroute"
)

// A route whose posture is missing or contradicts what it serves stops the
// service at its start.
func TestAPostureMustFitItsRoute(t *testing.T) {
	const get, post, mounted = http.MethodGet, http.MethodPost, ""
	beneath := []apiroute.Endpoint{{Method: post, Pattern: "/test/x"}}
	for _, test := range []struct {
		name      string
		method    string
		posture   apiroute.Posture
		endpoints []apiroute.Endpoint
		fits      bool
	}{
		{"no posture", get, apiroute.Unset, nil, false},
		{"a mount without a posture", mounted, apiroute.Unset, beneath, false},
		{"an unknown posture", get, apiroute.Device + 1, nil, false},
		{"a read behind a session", get, apiroute.Session, nil, true},
		{"a write that only needs a session", post, apiroute.Session, nil, false},
		{"a write", post, apiroute.Mutation, nil, true},
		{"a read that is a mutation", get, apiroute.Mutation, nil, false},
		{"a mount behind a session", mounted, apiroute.Session, beneath, true},
		{"a public mount", mounted, apiroute.Public, beneath, false},
		{"a mount that is a mutation", mounted, apiroute.Mutation, beneath, false},
		{"a mount that lists nothing", mounted, apiroute.Admin, nil, false},
		{"a mount that lists what it does not reach", mounted, apiroute.Admin, []apiroute.Endpoint{{Method: get, Pattern: "/elsewhere"}}, false},
		// A mount would let every method of the prefix skip the session and
		// the CSRF token.
		{"an agent's write", post, apiroute.Agent, nil, true},
		{"a mount for agents", mounted, apiroute.Agent, beneath, false},
		// A screen's token must never change anything.
		{"a screen's read", get, apiroute.Device, nil, true},
		{"a screen's write", post, apiroute.Device, nil, false},
		{"a mount for screens", mounted, apiroute.Device, beneath, false},
	} {
		err := checkPosture(apiroute.Route{Method: test.method, Pattern: "/test/", Posture: test.posture, Endpoints: test.endpoints})
		if (err == nil) != test.fits {
			t.Errorf("%s: %v, want fits = %v", test.name, err, test.fits)
		}
	}
}
