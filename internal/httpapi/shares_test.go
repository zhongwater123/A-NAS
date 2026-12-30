package httpapi_test

import (
	"net/http"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// The share API confirms the session itself, so every request beneath
// /shares brings the caller and their session token.
func TestTheShareAPIReceivesTheCallersOwnSession(t *testing.T) {
	p := newContentProduct(t, files.Options{}, nil)
	var reached []string
	probe := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = append(reached, r.URL.Path)
		actor, ok := accounts.UserFrom(r.Context())
		if session, err := p.accounts.ResolveSession(r.Context(), accounts.SessionToken(r.Context())); !ok || actor.ID != p.aliceUser.ID || err != nil || session.User.ID != p.aliceUser.ID {
			t.Errorf("%s came from %+v with the session of %+v, %v; want alice's", r.URL.Path, actor, session.User, err)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	// The probe stands in for the share API, so the answers are not the
	// specified ones.
	alice := signIn(t, httpapi.NewProduct(httpapi.ProductDependencies{Accounts: p.accounts, Shares: probe}), "alice", contentPassword)
	paths := []string{"/api/v1/shares", "/api/v1/shares/id/messages", "/api/v1/shares/id/save", "/api/v1/shares/id/revoke"}
	for _, path := range paths {
		if answer := alice.call(t, http.MethodPost, path, ""); answer.Code != http.StatusNoContent {
			t.Errorf("POST %s = %d %s", path, answer.Code, answer.Body)
		}
	}
	if len(reached) != len(paths) {
		t.Errorf("the share API was asked for %v, want %v", reached, paths)
	}
}
