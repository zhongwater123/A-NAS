package accounts_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func TestSessionDirectoryResolvesOnlyLiveSessions(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	now := time.Now().UTC()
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
	if _, err := service.CreateMember(ctx, admin, "alice", "alice password for testing"); err != nil {
		t.Fatal(err)
	}
	ownerSession, err := service.Authenticate(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	aliceSession, err := service.Authenticate(ctx, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}

	directory := accounts.NewSessionDirectory(path)
	t.Cleanup(func() { _ = directory.Close() })
	identity, err := directory.ResolveSessionIdentity(ctx, ownerSession.Token)
	if err != nil {
		t.Fatalf("ResolveSessionIdentity(owner) error = %v", err)
	}
	if identity != (accounts.Identity{Username: "owner", UID: 20100, Role: accounts.RoleAdmin, Enabled: true}) {
		t.Fatalf("owner identity = %#v", identity)
	}
	for name, token := range map[string]string{"empty": "", "forged": "not-a-session-token"} {
		if _, err := directory.ResolveSessionIdentity(ctx, token); !errors.Is(err, accounts.ErrSessionNotFound) {
			t.Errorf("%s token error = %v, want ErrSessionNotFound", name, err)
		}
	}
	alice, err := service.UserIDForUsername(ctx, "alice")
	if err != nil {
		t.Fatal(err)
	}
	user, err := directory.ResolveSessionUser(ctx, ownerSession.Token)
	if err != nil || !reflect.DeepEqual(user, accounts.SessionUser{UserID: admin.ID, Username: "owner", Role: accounts.RoleAdmin}) {
		t.Fatalf("ResolveSessionUser(owner) = %#v, %v", user, err)
	}
	grant, err := service.StartLibraryViewing(ctx, admin, alice, "correct horse battery staple", "family album request")
	if err != nil {
		t.Fatalf("StartLibraryViewing() error = %v", err)
	}
	user, err = directory.ResolveSessionUser(ctx, ownerSession.Token)
	if err != nil || len(user.Viewing) != 1 || user.Viewing[0].GrantID != grant.ID || user.Viewing[0].OwnerUserID != alice {
		t.Fatalf("ResolveSessionUser(owner).Viewing = %#v, %v; want the library grant", user.Viewing, err)
	}
	if _, err := directory.ResolveSessionUser(ctx, "not-a-session-token"); !errors.Is(err, accounts.ErrSessionNotFound) {
		t.Fatalf("ResolveSessionUser(forged) error = %v, want ErrSessionNotFound", err)
	}
	profiles, err := directory.ActiveProfiles(ctx)
	if err != nil || len(profiles) != 2 {
		t.Fatalf("active profiles before disable = %v, %v", profiles, err)
	}
	if err := service.DisableUser(ctx, admin, alice); err != nil {
		t.Fatal(err)
	}
	if _, err := directory.ResolveSessionIdentity(ctx, aliceSession.Token); !errors.Is(err, accounts.ErrSessionNotFound) {
		t.Fatalf("disabled account's session error = %v, want ErrSessionNotFound", err)
	}
	if _, err := directory.ResolveSessionUser(ctx, aliceSession.Token); !errors.Is(err, accounts.ErrSessionNotFound) {
		t.Fatalf("disabled account's session user error = %v, want ErrSessionNotFound", err)
	}

	profiles, err = directory.ActiveProfiles(ctx)
	if err != nil || len(profiles) != 1 || profiles[0].ID != admin.ID {
		t.Fatalf("active profiles after disable = %v, %v", profiles, err)
	}
	remembered := service.RememberedSessions(ctx)
	if len(remembered) != 1 || remembered[0].User.Username != "owner" || remembered[0].Token != ownerSession.Token {
		t.Fatalf("remembered sessions = %#v, want only the owner's live session", remembered)
	}
	now = ownerSession.ExpiresAt.Add(time.Second)
	if _, err := directory.ResolveSessionIdentity(ctx, ownerSession.Token); err != nil {
		t.Fatalf("directory clock is independent of the service clock: %v", err)
	}
	if remembered := service.RememberedSessions(ctx); len(remembered) != 0 {
		t.Fatalf("expired sessions are still remembered: %#v", remembered)
	}
}

// The services that run as root ask the directory who a session belongs to,
// and it checks for itself: the row of a session that ended can still be in
// the database, since the Product Service removes it only when it next meets
// it, and may have failed to.
func TestSessionDirectoryRefusesASessionWhoseRowIsStillThere(t *testing.T) {
	ctx := context.Background()
	newFixture := func(t *testing.T, now func() time.Time) (token, path string) {
		t.Helper()
		path = filepath.Join(t.TempDir(), "control.db")
		store, err := accounts.OpenSQLite(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords, Now: now})
		admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.CreateMember(ctx, admin, "alice", "alice password for testing"); err != nil {
			t.Fatal(err)
		}
		session, err := service.Authenticate(ctx, "alice", "alice password for testing")
		if err != nil {
			t.Fatal(err)
		}
		return session.Token, path
	}
	resolve := func(t *testing.T, token, path string) (identity, user error) {
		t.Helper()
		db, err := sql.Open("sqlite3", path)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = db.Close() }()
		var rows int
		if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions WHERE token_hash = ?", accountid.TokenHash(token)).Scan(&rows); err != nil || rows != 1 {
			t.Fatalf("the session has %d rows, %v; want the one this test is about", rows, err)
		}
		directory := accounts.NewSessionDirectory(path)
		defer func() { _ = directory.Close() }()
		_, identity = directory.ResolveSessionIdentity(ctx, token)
		_, user = directory.ResolveSessionUser(ctx, token)
		return identity, user
	}

	t.Run("live", func(t *testing.T) {
		token, path := newFixture(t, time.Now)
		if identity, user := resolve(t, token, path); identity != nil || user != nil {
			t.Fatalf("a live session resolves to %v and %v", identity, user)
		}
	})
	t.Run("expired", func(t *testing.T) {
		// Signed in a year before the directory's clock.
		token, path := newFixture(t, func() time.Time { return time.Now().UTC().AddDate(-1, 0, 0) })
		identity, user := resolve(t, token, path)
		if !errors.Is(identity, accounts.ErrSessionNotFound) {
			t.Errorf("ResolveSessionIdentity() = %v, want ErrSessionNotFound", identity)
		}
		if !errors.Is(user, accounts.ErrSessionNotFound) {
			t.Errorf("ResolveSessionUser() = %v, want ErrSessionNotFound", user)
		}
	})
	t.Run("of a disabled account", func(t *testing.T) {
		token, path := newFixture(t, time.Now)
		db, err := sql.Open("sqlite3", path+"?_busy_timeout=5000")
		if err != nil {
			t.Fatal(err)
		}
		// DisableUser also deletes the account's sessions, so only the
		// account is disabled here.
		_, err = db.ExecContext(ctx, "UPDATE users SET status = ? WHERE username = 'alice'", accounts.UserStatusDisabled)
		if err := errors.Join(err, db.Close()); err != nil {
			t.Fatal(err)
		}
		identity, user := resolve(t, token, path)
		if !errors.Is(identity, accounts.ErrSessionNotFound) {
			t.Errorf("ResolveSessionIdentity() = %v, want ErrSessionNotFound", identity)
		}
		if !errors.Is(user, accounts.ErrSessionNotFound) {
			t.Errorf("ResolveSessionUser() = %v, want ErrSessionNotFound", user)
		}
	})
}

func TestSessionDirectoryResolvesActiveAccountsByUID(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords})
	admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.CreateMember(ctx, admin, "alice", "alice password for testing"); err != nil {
		t.Fatal(err)
	}
	alice, err := service.UserIDForUsername(ctx, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.StartLibraryViewing(ctx, admin, alice, "correct horse battery staple", "family album request"); err != nil {
		t.Fatal(err)
	}
	aliceSession, err := service.Authenticate(ctx, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	directory := accounts.NewSessionDirectory(path)
	t.Cleanup(func() { _ = directory.Close() })
	aliceIdentity, err := directory.ResolveSessionIdentity(ctx, aliceSession.Token)
	if err != nil {
		t.Fatal(err)
	}

	// The administrator's grant does not travel with a lookup by UID.
	user, err := directory.ResolveAccountUID(ctx, 20100)
	if err != nil || !reflect.DeepEqual(user, accounts.SessionUser{UserID: admin.ID, Username: "owner", Role: accounts.RoleAdmin}) {
		t.Fatalf("ResolveAccountUID(owner) = %#v, %v", user, err)
	}
	user, err = directory.ResolveAccountUID(ctx, aliceIdentity.UID)
	if err != nil || !reflect.DeepEqual(user, accounts.SessionUser{UserID: alice, Username: "alice", Role: accounts.RoleMember}) {
		t.Fatalf("ResolveAccountUID(alice) = %#v, %v", user, err)
	}
	if _, err := directory.ResolveAccountUID(ctx, 29999); !errors.Is(err, accounts.ErrUserNotFound) {
		t.Fatalf("unallocated UID error = %v, want ErrUserNotFound", err)
	}
	if err := service.DisableUser(ctx, admin, alice); err != nil {
		t.Fatal(err)
	}
	if _, err := directory.ResolveAccountUID(ctx, aliceIdentity.UID); !errors.Is(err, accounts.ErrUserNotFound) {
		t.Fatalf("disabled account error = %v, want ErrUserNotFound", err)
	}
}

func TestSessionThatMustChangeItsPasswordActsOnNoFiles(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords})
	admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	alice, err := service.CreateMember(ctx, admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	if err := service.ResetCredential(ctx, admin, alice.ID, "temporary password 1"); err != nil {
		t.Fatal(err)
	}
	session, err := service.Authenticate(ctx, "alice", "temporary password 1")
	if err != nil {
		t.Fatal(err)
	}
	directory := accounts.NewSessionDirectory(path)
	t.Cleanup(func() { _ = directory.Close() })
	if _, err := directory.ResolveSessionIdentity(ctx, session.Token); !errors.Is(err, accounts.ErrSessionNotFound) {
		t.Fatalf("ResolveSessionIdentity(must change password) error = %v, want ErrSessionNotFound", err)
	}
	if user, err := directory.ResolveSessionUser(ctx, session.Token); err != nil || !user.MustChangePassword {
		t.Fatalf("ResolveSessionUser(must change password) = %#v, %v; want the restriction for the photo service", user, err)
	}
	if remembered := service.RememberedSessions(ctx); len(remembered) != 0 {
		t.Fatalf("background work may use a session that must change its password: %#v", remembered)
	}

	if err := service.ChangePassword(ctx, session.User, "temporary password 1", "alice chosen password"); err != nil {
		t.Fatal(err)
	}
	if identity, err := directory.ResolveSessionIdentity(ctx, session.Token); err != nil || identity.Username != "alice" {
		t.Fatalf("ResolveSessionIdentity(after change) = %#v, %v", identity, err)
	}
	if remembered := service.RememberedSessions(ctx); len(remembered) != 1 || remembered[0].Token != session.Token {
		t.Fatalf("remembered sessions after change = %#v", remembered)
	}
}

// A lookup that fails, here because its caller gave up, must not take the
// lookups of everyone else sharing the directory down with it (#166): the
// File Broker, terminals, assistants and the photo service all read through
// one handle.
func TestOneFailedSessionLookupLeavesTheOthersWorking(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &identityRecorder{}, accounts.Options{PasswordCost: cheapPasswords})
	if _, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	session, err := service.Authenticate(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	directory := accounts.NewSessionDirectory(path)
	t.Cleanup(func() { _ = directory.Close() })
	abandoned, cancel := context.WithCancel(ctx)
	cancel()
	failures := make(chan error, 1)
	var lookups sync.WaitGroup
	for range 8 {
		lookups.Go(func() {
			for range 200 {
				if _, err := directory.ResolveSessionIdentity(ctx, session.Token); err != nil {
					select {
					case failures <- err:
					default:
					}
					return
				}
			}
		})
	}
	for range 200 {
		if _, err := directory.ResolveSessionIdentity(abandoned, session.Token); err == nil || errors.Is(err, accounts.ErrSessionNotFound) {
			t.Fatalf("abandoned lookup error = %v, want the context's error", err)
		}
	}
	lookups.Wait()
	select {
	case err := <-failures:
		t.Fatalf("a live session's lookup failed beside an abandoned one: %v", err)
	default:
	}
}

func TestSessionTokenTravelsInTheContext(t *testing.T) {
	ctx := accounts.WithSessionToken(context.Background(), "token")
	if got := accounts.SessionToken(ctx); got != "token" {
		t.Fatalf("SessionToken() = %q", got)
	}
	if got := accounts.SessionToken(context.Background()); got != "" {
		t.Fatalf("SessionToken() without a token = %q", got)
	}
}
