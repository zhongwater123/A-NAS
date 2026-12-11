package httpapi

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/webentry"
)

// The family service hears that the NAS needs an administrator from the
// Product Service only: when the host's health says so, never because a
// screen or a browser sent the header itself.
func TestDeviceRoutesTellWhenTheNASNeedsAnAdministrator(t *testing.T) {
	for _, test := range []struct {
		name   string
		reader hoststate.Observer
		want   string
	}{
		{"healthy", fake.NewHealthy(), ""},
		{"a disk warns", fake.NewWarning(), "1"},
		{"unreadable", fake.NewUnavailable(), ""},
	} {
		var heard string
		family := serviceproxy.Local(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			heard = r.Header.Get(serviceproxy.HostAttentionHeader)
		}))
		state := newStateHandler(test.reader, DataSourceSimulated, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
		route := apiroute.Route{Method: http.MethodGet, Pattern: "/api/v1/eink/next", Posture: apiroute.Device,
			Handler: func(w http.ResponseWriter, r *http.Request, _ accounts.Session) { family.ServeHTTP(w, r) }}
		guard := (&productHandler{Accounts: testAccounts(t, nil), attention: recently(0, time.Now, state.needsAdministrator, quiet)}).guardDevice(route)
		request := httptest.NewRequest(http.MethodGet, "http://nas.local/api/v1/eink/next", nil)
		request.Header.Set("Authorization", "Bearer some-device-token")
		request.Header.Set(serviceproxy.HostAttentionHeader, "1")
		guard.ServeHTTP(httptest.NewRecorder(), request)
		if heard != test.want {
			t.Errorf("%s: the family service heard %q, want %q", test.name, heard, test.want)
		}
		// The bar says nothing of the NAS: its fetch never reads the health.
		route.Pattern = "/api/v1/eink/screen-bar.bin"
		guard = (&productHandler{Accounts: testAccounts(t, nil), attention: func(context.Context) bool { t.Error("the bar read the health"); return true }}).guardDevice(route)
		heard = "unset"
		bar := httptest.NewRequest(http.MethodGet, "http://nas.local/api/v1/eink/screen-bar.bin", nil)
		bar.Header.Set("Authorization", "Bearer some-device-token")
		guard.ServeHTTP(httptest.NewRecorder(), bar)
		if heard != "" {
			t.Errorf("%s: the bar's fetch carried %q", test.name, heard)
		}
	}
}

// quiet takes the warnings of a test's failed reads.
var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// One read of the host answers the screens' questions for a while.
func TestHealthIsReadAtMostOnceInAWhile(t *testing.T) {
	now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	reads := 0
	ask := recently(30*time.Second, func() time.Time { return now }, func(context.Context) (bool, error) { reads++; return reads == 1, nil }, quiet)
	first, second := ask(context.Background()), ask(context.Background())
	if !first || !second || reads != 1 {
		t.Fatalf("within the while: %d reads", reads)
	}
	now = now.Add(30 * time.Second)
	if ask(context.Background()) || reads != 2 {
		t.Fatalf("after the while: %d reads", reads)
	}
}

// A read that fails keeps what the last one said: a NAS that needs an
// administrator still does, and the screens are not redrawn without the line
// only to be redrawn with it again. Until a read succeeds, the answer is no.
func TestAFailedHealthReadKeepsTheLastAnswer(t *testing.T) {
	now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	answers := []struct {
		needs bool
		err   error
	}{{false, errors.New("read timed out")}, {true, nil}, {false, errors.New("read timed out")}, {false, nil}}
	reads := 0
	ask := recently(30*time.Second, func() time.Time { return now }, func(context.Context) (bool, error) {
		answer := answers[reads]
		reads++
		return answer.needs, answer.err
	}, quiet)
	for i, want := range []bool{false, true, true, false} {
		if got := ask(context.Background()); got != want {
			t.Fatalf("read %d: needs an administrator = %v, want %v", i+1, got, want)
		}
		now = now.Add(30 * time.Second)
	}
}

// The screen whose question started the read going away does not end the
// read the other screens share.
func TestTheHealthReadOutlivesTheScreenThatAsked(t *testing.T) {
	state := newStateHandler(fake.NewWarning(), DataSourceSimulated, "test", quiet)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	needs, err := state.needsAdministrator(ctx)
	if err != nil || !needs {
		t.Fatalf("needsAdministrator(canceled) = %v, %v; want true, nil", needs, err)
	}
}

// testAccounts is an account service whose clock is at *now, or the real
// time for nil.
func testAccounts(t *testing.T, now *time.Time) *accounts.Service {
	t.Helper()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	clock := time.Now
	if now != nil {
		clock = func() time.Time { return *now }
	}
	return accounts.NewService(store, nil, accounts.Options{Now: clock})
}

// deviceGuard guards a device route whose handler, like the family service,
// accepts only the token "right", with the clock at *now.
func deviceGuard(t *testing.T, now *time.Time, served *bool) http.Handler {
	t.Helper()
	route := apiroute.Route{Method: http.MethodGet, Pattern: "/api/v1/eink/next", Posture: apiroute.Device,
		Handler: func(w http.ResponseWriter, r *http.Request, _ accounts.Session) {
			if r.Header.Get("Authorization") != "Bearer right" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			*served = true
		}}
	return (&productHandler{Accounts: testAccounts(t, now)}).guardDevice(route)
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
