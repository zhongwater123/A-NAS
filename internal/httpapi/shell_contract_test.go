package httpapi_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/accountsapi"
)

// TestShellResponsesKeepToTheContract drives what the desktop shell reads
// before any window opens, and the administrator's settings of accounts. The
// Web client refuses these responses at run time when they break the
// contract (web/src/api/client.ts), so each is validated here, with lists
// that hold something.
func TestShellResponsesKeepToTheContract(t *testing.T) {
	h := openHousehold(t, personalizedProduct(t))
	h.visitor.do(http.MethodGet, "/api/v1/setup/status", "", nil, http.StatusOK)
	var bob accounts.User
	decode(t, h.owner.do(http.MethodPost, "/api/v1/users", `{"username":"bob","password":"`+alicePassword+`"}`, nil, http.StatusCreated).Body, &bob)
	var users struct{ Items []accounts.User }
	h.owner.read("/api/v1/users", &users)
	if len(users.Items) != 3 || !slices.ContainsFunc(users.Items, func(user accounts.User) bool { return user.ID == bob.ID && user.Username == "bob" }) {
		t.Fatalf("users = %+v, want bob among the three", users.Items)
	}

	// Resetting bob's password leaves him a notification, and that is all he
	// reads until he chooses his own.
	h.owner.do(http.MethodPatch, "/api/v1/users/"+bob.ID+"/credential", `{"password":"a new password for bob"}`, nil, http.StatusNoContent)
	asBob := h.visitor.signIn("bob", "a new password for bob", "192.0.2.30")
	var session struct{ User accounts.User }
	asBob.read("/api/v1/session", &session)
	var notifications struct{ Items []struct{ ID string } }
	asBob.read("/api/v1/notifications", &notifications)
	if session.User.ID != bob.ID || !session.User.MustChangePassword || len(notifications.Items) != 1 {
		t.Fatalf("after the reset bob is %+v with notifications %+v", session.User, notifications.Items)
	}
	asBob.do(http.MethodPost, "/api/v1/session/password", `{"currentPassword":"a new password for bob","newPassword":"bob chose this one himself"}`, nil, http.StatusNoContent)
	for _, path := range []string{"/api/v1/profiles", "/api/v1/wallpaper", "/api/v1/local-display"} {
		asBob.do(http.MethodGet, path, "", nil, http.StatusOK)
	}

	// Disabling an account ends its sessions.
	h.owner.do(http.MethodPost, "/api/v1/users/"+bob.ID+"/disable", "", nil, http.StatusNoContent)
	asBob.refused(http.MethodGet, "/api/v1/session", "", http.StatusUnauthorized, "authentication_required")
}

// The desktop words these refusals by their code (web/src/auth/
// accountRules.ts); internal/accounts tests when each is given, and
// viewing_test.go gets the others from the operations.
func TestAccountRefusalsKeepTheirCodes(t *testing.T) {
	for err, want := range map[error]struct {
		status int
		code   string
	}{
		accounts.ErrNicknameUnavailable: {http.StatusConflict, "nickname_unavailable"},
		accounts.ErrInvalidNickname:     {http.StatusUnprocessableEntity, "invalid_nickname"},
		accounts.ErrInvalidCredentials:  {http.StatusForbidden, "reauthentication_failed"},
		accounts.ErrVolumeUnavailable:   {http.StatusLocked, "volume_unavailable"},
		accounts.ErrSMBDisablePending:   {http.StatusServiceUnavailable, "smb_disable_pending"},
		accounts.ErrHostEnablePending:   {http.StatusServiceUnavailable, "host_enable_pending"},
		accounts.ErrDeletionPending:     {http.StatusConflict, "deletion_pending"},
		accounts.ErrDeletionStarted:     {http.StatusConflict, "deletion_started"},
		accounts.ErrNotDisabled:         {http.StatusConflict, "account_not_disabled"},
		accounts.ErrNoDeletion:          {http.StatusNotFound, "not_found"},
		accounts.ErrUserNotFound:        {http.StatusNotFound, "not_found"},
	} {
		recorder := httptest.NewRecorder()
		accountsapi.WriteError(recorder, httptest.NewRequest(http.MethodPost, "/", nil), slog.New(slog.DiscardHandler), err)
		if recorder.Code != want.status || answerCode(recorder) != want.code {
			t.Errorf("%v = %d %s, want %d %s", err, recorder.Code, recorder.Body.String(), want.status, want.code)
		}
	}
}
