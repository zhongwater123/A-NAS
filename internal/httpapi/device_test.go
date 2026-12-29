package httpapi_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/familyapi"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/webentry"
)

// screenFamily stands in for the family service, which accepts the device
// token "right", and remembers what the product told it.
type screenFamily struct {
	asked     int
	attention string
}

func (f *screenFamily) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.asked++
	f.attention = r.Header.Get(serviceproxy.HostAttentionHeader)
	if r.Header.Get(serviceproxy.DeviceTokenHeader) != "right" {
		w.WriteHeader(http.StatusUnauthorized)
	}
}

const nextPicture = "/api/v1/eink/next"

// askAsScreen asks as an e-ink screen that also claims, as only the Product
// Service may, that the NAS needs an administrator.
func askAsScreen(ctx context.Context, handler http.Handler, path, address, token string) *httptest.ResponseRecorder {
	request := httptest.NewRequestWithContext(ctx, http.MethodGet, "http://nas.example.com"+path, nil)
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("X-Forwarded-For", address)
	request.Header.Set(serviceproxy.HostAttentionHeader, "1")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

// screenProduct is a product whose screens ask family.
func screenProduct(t *testing.T, reader hoststate.Observer, family http.Handler) http.Handler {
	t.Helper()
	service, _ := householdAccounts(t, accounts.Options{PasswordCost: fixturePasswordCost})
	return httpapi.NewProduct(householdDependencies(service, httpapi.ProductDependencies{Reader: reader, Family: serviceproxy.Local(family)}))
}

// scriptedHost answers each read of the host in turn, then as the last.
type scriptedHost struct {
	*fake.Reader
	reads  int
	script []func(context.Context) (hoststate.State, error)
}

func (h *scriptedHost) Read(ctx context.Context) (hoststate.State, error) {
	h.reads++
	return h.script[min(h.reads, len(h.script))-1](ctx)
}

// One read of the host answers the screens' questions for half a minute and
// outlives the screen that asked. One that fails or takes too long keeps what
// the last one said, so a screen is not redrawn without the line about the
// NAS only to be redrawn with it again; until a read succeeds there is none.
func TestScreensHearOfTheNASFromOneReadInAWhile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		host := &scriptedHost{Reader: fake.NewHealthy(), script: []func(context.Context) (hoststate.State, error){
			func(context.Context) (hoststate.State, error) { return hoststate.State{}, errors.New("no answer") },
			fake.NewWarning().Read,
			func(ctx context.Context) (hoststate.State, error) { <-ctx.Done(); return hoststate.State{}, ctx.Err() },
			fake.NewHealthy().Read,
		}}
		family := &screenFamily{}
		product := screenProduct(t, host, family)
		gone, leave := context.WithCancel(t.Context())
		leave()
		for read, want := range []string{"", "1", "1", ""} {
			for _, screen := range []string{"192.0.2.12", "192.0.2.13"} {
				askAsScreen(gone, product, nextPicture, screen, "right")
				if family.attention != want || host.reads != read+1 {
					t.Fatalf("after %d reads %s heard %q, want %q after %d", host.reads, screen, family.attention, want, read+1)
				}
			}
			time.Sleep(30 * time.Second)
		}
		// The bar says nothing of the NAS: its fetch never reads the health.
		if askAsScreen(t.Context(), product, familyapi.BarPath, "192.0.2.12", "right"); family.attention != "" || host.reads != 4 {
			t.Fatalf("the bar's fetch heard %q after %d reads", family.attention, host.reads)
		}
	})
}

// A screen hangs in the home: a device route reached through the internet
// entry is refused before the token is looked at (ADR 0042).
func TestDeviceRoutesRefuseTheInternetEntry(t *testing.T) {
	family := &screenFamily{}
	product := screenProduct(t, fake.NewHealthy(), family)
	got := askAsScreen(t.Context(), webentry.InternetHandler("nas.example.com", product), nextPicture, "172.18.45.60", "right")
	if got.Code != http.StatusForbidden || family.asked != 0 {
		t.Errorf("through the internet entry = %d %s, the family service was asked %d times", got.Code, got.Body.String(), family.asked)
	}
}

// A client that keeps presenting refused tokens waits as one that keeps
// failing to sign in does; other clients do not, and the wait ends.
func TestRefusedDeviceTokensMakeTheClientWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		family := &screenFamily{}
		product := screenProduct(t, fake.NewHealthy(), family)
		ask := func(address, token string) *httptest.ResponseRecorder {
			return askAsScreen(t.Context(), product, nextPicture, address, token)
		}
		for range 5 {
			if got := ask("172.18.45.60", "wrong"); got.Code != http.StatusUnauthorized {
				t.Fatalf("a refused token = %d %s", got.Code, got.Body.String())
			}
		}
		held := ask("172.18.45.60", "right")
		if held.Code != http.StatusTooManyRequests || held.Header().Get("Retry-After") != "30" || answerCode(held) != "too_many_attempts" || family.asked != 5 {
			t.Fatalf("a held client got %d %s, Retry-After %q", held.Code, held.Body.String(), held.Header().Get("Retry-After"))
		}
		if got := ask("172.18.45.61", "right"); got.Code != http.StatusOK {
			t.Fatalf("another client = %d", got.Code)
		}
		time.Sleep(30 * time.Second)
		if got := ask("172.18.45.60", "right"); got.Code != http.StatusOK {
			t.Fatalf("after the wait = %d", got.Code)
		}
	})
}
