package accounts_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// hostDouble stands in for the Host Agent: it remembers the last credential
// it was given and the viewing grants in force, and fails when told to.
type hostDouble struct {
	last       accounts.CredentialRequest
	disableErr error
	grants     map[string]bool
}

func (h *hostDouble) SetCredential(_ context.Context, request accounts.CredentialRequest) error {
	h.last = request
	return nil
}

func (h *hostDouble) DisableCredential(context.Context, string) error { return h.disableErr }

func (h *hostDouble) GrantViewing(_ context.Context, request accounts.ViewingRequest) error {
	h.grants[request.ID] = true
	return nil
}

func (h *hostDouble) RevokeViewing(_ context.Context, grantID string) error {
	delete(h.grants, grantID)
	return nil
}

type faultFixture struct {
	service      *accounts.Service
	db           *sql.DB
	host         *hostDouble
	admin, alice accounts.User
}

// newFaultFixture opens a second connection to the account database, through
// which a test injects failures with triggers.
func newFaultFixture(t *testing.T) faultFixture {
	t.Helper()
	path := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	host := &hostDouble{grants: map[string]bool{}}
	service := accounts.NewService(store, host, accounts.Options{PasswordCost: cheapPasswords})
	admin, err := service.SetupAdministrator(context.Background(), "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	alice, err := service.CreateMember(context.Background(), admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", path+"?_busy_timeout=5000")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return faultFixture{service: service, db: db, host: host, admin: admin, alice: alice}
}

func (f faultFixture) exec(t *testing.T, statement string) {
	t.Helper()
	if _, err := f.db.Exec(statement); err != nil {
		t.Fatal(err)
	}
}

func (f faultFixture) count(t *testing.T, query string) int {
	t.Helper()
	var count int
	if err := f.db.QueryRow(query).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestDisablingEndsWebAccessEvenWhenTheHostAgentFails(t *testing.T) {
	ctx := context.Background()
	f := newFaultFixture(t)
	session, err := f.service.Authenticate(ctx, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	f.host.disableErr = errors.New("injected Host Agent failure")
	if err := f.service.DisableUser(ctx, f.admin, f.alice.ID); !errors.Is(err, accounts.ErrSMBDisablePending) {
		t.Fatalf("DisableUser() error = %v, want ErrSMBDisablePending", err)
	}
	if _, err := f.service.ResolveSession(ctx, session.Token); !errors.Is(err, accounts.ErrSessionNotFound) {
		t.Fatalf("existing session error = %v, want ErrSessionNotFound", err)
	}
	if _, err := f.service.Authenticate(ctx, "alice", "alice password for testing"); !errors.Is(err, accounts.ErrInvalidCredentials) {
		t.Fatalf("new sign-in error = %v, want ErrInvalidCredentials", err)
	}
	// Disabling again retries only the SMB credential.
	f.host.disableErr = nil
	if err := f.service.DisableUser(ctx, f.admin, f.alice.ID); err != nil {
		t.Fatalf("retried DisableUser() error = %v", err)
	}
	if got := f.count(t, "SELECT count(*) FROM audit_events WHERE action = 'user.disabled'"); got != 1 {
		t.Fatalf("user.disabled audit events = %d, want 1", got)
	}
}

func TestAFailedPasswordChangePutsSMBBackOnTheCurrentPassword(t *testing.T) {
	ctx := context.Background()
	f := newFaultFixture(t)
	f.exec(t, `CREATE TRIGGER fault BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
	if err := f.service.ChangePassword(ctx, f.alice, "alice password for testing", "alice new password"); err == nil {
		t.Fatal("ChangePassword() succeeded despite the failed write")
	}
	if f.host.last.Password != "alice password for testing" || !f.host.last.Enabled {
		t.Fatalf("SMB credential after the failure = %q enabled=%v, want the current password enabled", f.host.last.Password, f.host.last.Enabled)
	}
	if _, err := f.service.Authenticate(ctx, "alice", "alice password for testing"); err != nil {
		t.Fatalf("current password no longer signs in: %v", err)
	}
	if got := f.count(t, "SELECT count(*) FROM audit_events WHERE action = 'user.password_changed'"); got != 0 {
		t.Fatalf("password_changed audit events = %d, want 0", got)
	}

	// After a reset, SMB stays disabled until the change succeeds.
	f.exec(t, "DROP TRIGGER fault")
	if err := f.service.ResetCredential(ctx, f.admin, f.alice.ID, "temporary password 1"); err != nil {
		t.Fatal(err)
	}
	f.exec(t, `CREATE TRIGGER fault BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
	if err := f.service.ChangePassword(ctx, f.alice, "temporary password 1", "alice new password"); err == nil {
		t.Fatal("ChangePassword() after reset succeeded despite the failed write")
	}
	if f.host.last.Password != "temporary password 1" || f.host.last.Enabled {
		t.Fatalf("SMB credential after the failure = %q enabled=%v, want the temporary password disabled", f.host.last.Password, f.host.last.Enabled)
	}
}

func TestAViewingNobodyWasToldAboutIsWithdrawn(t *testing.T) {
	ctx := context.Background()
	f := newFaultFixture(t)
	spaces, err := f.service.ListSpaces(ctx, f.alice)
	if err != nil {
		t.Fatal(err)
	}
	var private string
	for _, space := range spaces {
		if space.Kind == accounts.SpaceKindPrivate {
			private = space.ID
		}
	}
	f.exec(t, `CREATE TRIGGER fault BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
	if _, err := f.service.StartViewing(ctx, f.admin, f.alice.ID, "correct horse battery staple", "find a lost file"); err == nil {
		t.Fatal("StartViewing() succeeded without notifying the owner")
	}
	if readable, err := f.service.CanAccessSpace(ctx, f.admin, private, false); err != nil || readable {
		t.Fatalf("private space readable after the failure = %v, %v", readable, err)
	}
	if len(f.host.grants) != 0 {
		t.Fatalf("Host Agent grants after the failure = %v, want none", f.host.grants)
	}
	if _, err := f.service.StartLibraryViewing(ctx, f.admin, f.alice.ID, "correct horse battery staple", "find a lost photo"); err == nil {
		t.Fatal("StartLibraryViewing() succeeded without notifying the owner")
	}
	if viewings, err := f.service.LibraryViewings(ctx, f.admin); err != nil || len(viewings) != 0 {
		t.Fatalf("library viewings after the failure = %#v, %v", viewings, err)
	}
	if got := f.count(t, "SELECT count(*) FROM audit_events WHERE action LIKE '%viewing_started'"); got != 0 {
		t.Fatalf("viewing_started audit events = %d, want 0", got)
	}
}

func TestAResetLeavesItsTraceOrDoesNotHappen(t *testing.T) {
	ctx := context.Background()
	f := newFaultFixture(t)
	f.exec(t, `CREATE TRIGGER fault BEFORE INSERT ON audit_events WHEN NEW.action = 'user.credential_reset' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
	if err := f.service.ResetCredential(ctx, f.admin, f.alice.ID, "temporary password 1"); err == nil {
		t.Fatal("ResetCredential() succeeded without its audit event")
	}
	if _, err := f.service.Authenticate(ctx, "alice", "alice password for testing"); err != nil {
		t.Fatalf("the password changed without a trace: %v", err)
	}
	if got := f.count(t, "SELECT count(*) FROM notifications"); got != 0 {
		t.Fatalf("notifications = %d, want 0", got)
	}
	if reset, err := f.service.LastCredentialReset(ctx, f.alice); err != nil || reset != nil {
		t.Fatalf("LastCredentialReset() = %#v, %v; want none", reset, err)
	}

	f.exec(t, "DROP TRIGGER fault")
	if err := f.service.ResetCredential(ctx, f.admin, f.alice.ID, "temporary password 1"); err != nil {
		t.Fatal(err)
	}
	if reset, err := f.service.LastCredentialReset(ctx, f.alice); err != nil || reset == nil || reset.ActorUsername != "owner" || reset.At.IsZero() {
		t.Fatalf("LastCredentialReset() = %#v, %v", reset, err)
	}
	if reset, err := f.service.LastCredentialReset(ctx, f.admin); err != nil || reset != nil {
		t.Fatalf("the administrator's own LastCredentialReset() = %#v, %v; want none", reset, err)
	}
}

// leavingHost stands in for the Host Agent while the page that asked for an
// account change goes away: the request ends as the host starts to work, and
// the host's client gives up with it.
type leavingHost struct {
	hostDouble
	leave context.CancelFunc
}

func (h *leavingHost) work(ctx context.Context) error {
	if h.leave != nil {
		h.leave()
	}
	return ctx.Err()
}

func (h *leavingHost) SetCredential(ctx context.Context, request accounts.CredentialRequest) error {
	if err := h.work(ctx); err != nil {
		return err
	}
	return h.hostDouble.SetCredential(ctx, request)
}

func (h *leavingHost) DisableCredential(ctx context.Context, _ string) error { return h.work(ctx) }

func (h *leavingHost) EnableCredential(ctx context.Context, _ accounts.EnableRequest) error {
	return h.work(ctx)
}

func (h *leavingHost) GrantViewing(ctx context.Context, request accounts.ViewingRequest) error {
	if err := h.work(ctx); err != nil {
		return err
	}
	return h.hostDouble.GrantViewing(ctx, request)
}

func (h *leavingHost) RevokeViewing(ctx context.Context, grantID string) error {
	if err := h.work(ctx); err != nil {
		return err
	}
	return h.hostDouble.RevokeViewing(ctx, grantID)
}

func TestAnAccountChangeIsFinishedThoughThePageGoesAway(t *testing.T) {
	ctx := context.Background()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	host := &leavingHost{hostDouble: hostDouble{grants: map[string]bool{}}}
	service := accounts.NewService(store, host, accounts.Options{PasswordCost: cheapPasswords})
	// change runs one change whose page goes away during the host's part.
	change := func(name string, run func(context.Context) error) {
		t.Helper()
		request, leave := context.WithCancel(ctx)
		defer leave()
		host.leave = leave
		if err := run(request); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if request.Err() == nil {
			t.Fatalf("%s did not reach the host", name)
		}
		host.leave = nil
	}
	signsIn := func(password string) accounts.Session {
		t.Helper()
		session, err := service.Authenticate(ctx, "alice", password)
		if err != nil {
			t.Fatalf("sign in with %q: %v", password, err)
		}
		return session
	}

	var admin, alice accounts.User
	change("setup", func(ctx context.Context) (err error) {
		admin, err = service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
		return err
	})
	change("create", func(ctx context.Context) (err error) {
		alice, err = service.CreateMember(ctx, admin, "alice", "alice password for testing")
		return err
	})
	old := signsIn("alice password for testing")

	// The reset ends what the old password opened.
	change("reset", func(ctx context.Context) error {
		return service.ResetCredential(ctx, admin, alice.ID, "temporary password 1")
	})
	if _, err := service.ResolveSession(ctx, old.Token); err == nil {
		t.Fatal("a sign-in from before the reset still works")
	}
	if _, err := service.Authenticate(ctx, "alice", "alice password for testing"); err == nil {
		t.Fatal("the password from before the reset still signs in")
	}
	alice = signsIn("temporary password 1").User
	change("password change", func(ctx context.Context) error {
		return service.ChangePassword(ctx, alice, "temporary password 1", "alice new password")
	})
	signsIn("alice new password")

	var grant accounts.ViewingGrant
	change("viewing", func(ctx context.Context) (err error) {
		grant, err = service.StartViewing(ctx, admin, alice.ID, "correct horse battery staple", "find a lost file")
		return err
	})
	change("end of viewing", func(ctx context.Context) error { return service.EndViewing(ctx, admin, grant.ID) })
	if len(host.grants) != 0 {
		t.Fatalf("Host Agent grants = %v, want none", host.grants)
	}
	// An ended grant leaves room for the next one.
	if _, err := service.StartViewing(ctx, admin, alice.ID, "correct horse battery staple", "find another file"); err != nil {
		t.Fatalf("viewing again: %v", err)
	}

	change("disable", func(ctx context.Context) error { return service.DisableUser(ctx, admin, alice.ID) })
	if _, err := service.Authenticate(ctx, "alice", "alice new password"); err == nil {
		t.Fatal("a disabled account signs in")
	}
	change("enable", func(ctx context.Context) error { return service.EnableUser(ctx, admin, alice.ID) })
	signsIn("alice new password")
}
