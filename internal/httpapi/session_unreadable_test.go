package httpapi_test

import (
	"context"
	"database/sql"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// The web client signs out on any 401. A session the account service cannot
// read for a moment gets a 503 instead, and works again once it can.
func TestAnUnreadableSessionIsNotSignedOut(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "accounts.db")
	store, err := accounts.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	handler := checkedProduct(t, httpapi.ProductDependencies{Accounts: service, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if _, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	owner := signIn(t, handler, "owner", "correct horse battery staple")
	other, err := sql.Open("sqlite3", path+"?_busy_timeout=5000")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Close() })

	if _, err := other.Exec("ALTER TABLE sessions RENAME TO sessions_away"); err != nil {
		t.Fatal(err)
	}
	got := owner.call(t, http.MethodGet, "/api/v1/session/agent-tokens", "")
	if got.Code != http.StatusServiceUnavailable || answerCode(got) != "accounts_unavailable" {
		t.Fatalf("a request while sessions cannot be read = %d %s, want 503 accounts_unavailable", got.Code, got.Body.String())
	}
	if _, err := other.Exec("ALTER TABLE sessions_away RENAME TO sessions"); err != nil {
		t.Fatal(err)
	}
	if got := owner.call(t, http.MethodGet, "/api/v1/session/agent-tokens", ""); got.Code != http.StatusOK {
		t.Fatalf("the same session afterwards = %d %s, want 200", got.Code, got.Body.String())
	}
}
