package accounts_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// unreadable opens a second connection to the accounts database at path, so a
// test can take a table away and give it back: reads of it then fail as they
// would on a failing disk, with an error that is not sql.ErrNoRows.
func unreadable(t *testing.T, path string) (hide, restore func(table string)) {
	t.Helper()
	db, err := sql.Open("sqlite3", path+"?_busy_timeout=5000")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	rename := func(from, to string) {
		t.Helper()
		if _, err := db.Exec("ALTER TABLE " + from + " RENAME TO " + to); err != nil {
			t.Fatal(err)
		}
	}
	return func(table string) { rename(table, table+"_away") }, func(table string) { rename(table+"_away", table) }
}

// A session, a password or an account the database cannot read now is not a
// sign-out, a wrong password or a finished setup: the caller hears that the
// read failed, and a remembered session survives it.
func TestADatabaseErrorIsNotAnAnswer(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords})
	const password = "correct horse battery staple"
	admin, err := service.SetupAdministrator(ctx, "owner", password)
	if err != nil {
		t.Fatal(err)
	}
	if admin.Status != accounts.UserStatusActive {
		t.Fatalf("the administrator is %q, want active", admin.Status)
	}
	session, err := service.Authenticate(ctx, "owner", password)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ResolveSession(ctx, session.Token); err != nil {
		t.Fatal(err)
	}
	if got := service.RememberedSessions(ctx); len(got) != 1 {
		t.Fatalf("RememberedSessions() = %d sessions, want the owner's", len(got))
	}
	hide, restore := unreadable(t, path)

	hide("sessions")
	if _, err := service.ResolveSession(ctx, session.Token); err == nil || errors.Is(err, accounts.ErrSessionNotFound) {
		t.Errorf("ResolveSession() while sessions cannot be read = %v, want a read error", err)
	}
	if got := service.RememberedSessions(ctx); len(got) != 0 {
		t.Errorf("RememberedSessions() while sessions cannot be read = %d sessions", len(got))
	}
	restore("sessions")
	if got := service.RememberedSessions(ctx); len(got) != 1 {
		t.Errorf("RememberedSessions() after one failed read = %d sessions, want the owner's still", len(got))
	}

	hide("users")
	if _, err := service.Authenticate(ctx, "owner", password); err == nil || errors.Is(err, accounts.ErrInvalidCredentials) {
		t.Errorf("Authenticate() while accounts cannot be read = %v, want a read error", err)
	}
	restore("users")

	hide("spaces")
	if err := service.ChangePassword(ctx, admin, password, "another long password"); err == nil || errors.Is(err, accounts.ErrInvalidCredentials) {
		t.Errorf("ChangePassword() while spaces cannot be read = %v, want a read error", err)
	}
	if _, err := service.SetupAdministrator(ctx, "owner", password); err == nil || errors.Is(err, accounts.ErrSetupComplete) {
		t.Errorf("SetupAdministrator() while spaces cannot be read = %v, want a read error", err)
	}
	restore("spaces")
	if _, err := service.SetupAdministrator(ctx, "owner", password); !errors.Is(err, accounts.ErrSetupComplete) {
		t.Errorf("SetupAdministrator() after setup = %v, want ErrSetupComplete", err)
	}
}
