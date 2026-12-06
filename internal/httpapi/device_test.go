package httpapi

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/webentry"
)

// deviceGuard guards a device route whose handler, like the family service,
// accepts only the token "right", with the clock at *now.
func deviceGuard(t *testing.T, now *time.Time, served *bool) http.Handler {
	t.Helper()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, nil, accounts.Options{Now: func() time.Time { return *now }})
	route := apiroute.Route{Method: http.MethodGet, Pattern: "/api/v1/eink/next", Posture: apiroute.Device,
		Handler: func(w http.ResponseWriter, r *http.Request, _ accounts.Session) {
			if r.Header.Get("Authorization") != "Bearer right" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			*served = true
		}}
	return (&productHandler{Accounts: service}).guardDevice(route)
}

func askAsScreen(handler http.Handler, address, token string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodGet, "http://nas.example.com/api/v1/eink/next", nil)
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("X-Forwarded-For", address)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

// A screen hangs in the home: a device route reached through the internet
// entry is refused before the token is looked at (ADR 0042).
func TestDeviceRoutesRefuseTheInternetEntry(t *testing.T) {
	now := time.Date(2026, 11, 27, 10, 0, 0, 0, time.UTC)
	served := false
	guard := deviceGuard(t, &now, &served)
	for _, entry := range []struct {
		name    string
		handler http.Handler
		want    int
	}{
		{"internet", webentry.InternetHandler("nas.example.com", guard), http.StatusForbidden},
		{"home network", guard, http.StatusOK},
	} {
		served = false
		if got := askAsScreen(entry.handler, "172.18.45.60", "right").Code; got != entry.want || served != (entry.want == http.StatusOK) {
			t.Errorf("%s: %d, served %v; want %d", entry.name, got, served, entry.want)
		}
	}
}

// A client that keeps presenting refused tokens waits as one that keeps
// failing to sign in does; other clients do not, and the wait ends.
func TestRefusedDeviceTokensMakeTheClientWait(t *testing.T) {
	now := time.Date(2026, 11, 27, 10, 0, 0, 0, time.UTC)
	served := false
	guard := deviceGuard(t, &now, &served)
	refused := 0
	for askAsScreen(guard, "172.18.45.60", "wrong").Code == http.StatusUnauthorized {
		if refused++; refused > 20 {
			t.Fatal("a client presenting wrong tokens never waits")
		}
	}
	held := askAsScreen(guard, "172.18.45.60", "right")
	if held.Code != http.StatusTooManyRequests || held.Header().Get("Retry-After") == "" || served {
		t.Fatalf("a held client got %d, Retry-After %q, served %v", held.Code, held.Header().Get("Retry-After"), served)
	}
	if askAsScreen(guard, "172.18.45.61", "right").Code != http.StatusOK {
		t.Fatal("another client waits too")
	}
	now = now.Add(time.Hour)
	if askAsScreen(guard, "172.18.45.60", "right").Code != http.StatusOK {
		t.Fatal("the client still waits after an hour")
	}
}
