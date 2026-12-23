package accounts_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// A browser drops an expired session cookie instead of sending it, so
// nothing asks about that session again. Signing in forgets the account's
// expired sessions and keeps its live ones and everyone else's.
func TestSigningInForgetsTheAccountsExpiredSessions(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	now := time.Date(2026, time.December, 22, 8, 0, 0, 0, time.UTC)
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords, Now: func() time.Time { return now }})
	admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	alice, err := service.CreateMember(ctx, admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	signIn := func(username, password string) accounts.Session {
		t.Helper()
		session, err := service.Authenticate(ctx, username, password)
		if err != nil {
			t.Fatal(err)
		}
		return session
	}
	signIn("owner", "correct horse battery staple")
	signIn("alice", "alice password for testing")
	now = now.Add(2 * time.Hour)
	live := signIn("alice", "alice password for testing")
	// The first two sessions have expired; Alice's second has not.
	now = live.ExpiresAt.Add(-time.Hour)
	latest := signIn("alice", "alice password for testing")

	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	count := func(userID string) int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sessions WHERE user_id = ?", userID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := count(alice.ID); n != 2 {
		t.Fatalf("Alice has %d sessions, want her two live ones", n)
	}
	if n := count(admin.ID); n != 1 {
		t.Fatalf("the owner has %d sessions, want theirs left until they sign in", n)
	}
	for _, session := range []accounts.Session{live, latest} {
		if _, err := service.ResolveSession(ctx, session.Token); err != nil {
			t.Fatalf("a live session no longer resolves: %v", err)
		}
	}
}
