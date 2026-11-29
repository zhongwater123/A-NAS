package accountsapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// noCredentials stands in for the Host Agent while these tests only read and
// rename device tokens; no Linux identity is provisioned.
type noCredentials struct{}

func (noCredentials) SetCredential(context.Context, accounts.CredentialRequest) error { return nil }
func (noCredentials) DisableCredential(context.Context, string) error                 { return nil }

type fakeDeviceStates map[string]DeviceState

func (f fakeDeviceStates) DeviceState(_ context.Context, tokenID string) (DeviceState, bool, error) {
	state, ok := f[tokenID]
	return state, ok, nil
}

type deviceTokenFixture struct {
	service *accounts.Service
	admin   accounts.User
	member  accounts.User
}

func newDeviceTokenAPIFixture(t *testing.T) deviceTokenFixture {
	t.Helper()
	ctx := context.Background()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, noCredentials{}, accounts.Options{
		PasswordCost: accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1},
	})
	admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	member, err := service.CreateMember(ctx, admin, "alice", "another long passphrase")
	if err != nil {
		t.Fatal(err)
	}
	return deviceTokenFixture{service: service, admin: admin, member: member}
}

func TestDeviceTokenListCarriesWhatEachScreenReported(t *testing.T) {
	ctx := context.Background()
	f := newDeviceTokenAPIFixture(t)
	reported, _, err := f.service.CreateDeviceToken(ctx, f.admin, "客厅", 60)
	if err != nil {
		t.Fatal(err)
	}
	unheard, _, err := f.service.CreateDeviceToken(ctx, f.admin, "书房", 60)
	if err != nil {
		t.Fatal(err)
	}
	states := fakeDeviceStates{reported.ID: {
		Battery: 87, Millivolts: 4012, Charging: true, USB: false, RSSI: -52,
		Firmware: "0.2.5-s3", LastSeenAt: "2026-11-29T10:00:00Z", NextAt: "2026-11-29T10:15:00Z",
	}}
	api := NewDeviceTokens(f.service, states, slog.New(slog.NewTextHandler(io.Discard, nil)))
	recorder := httptest.NewRecorder()
	api.list(recorder, httptest.NewRequest(http.MethodGet, DeviceTokensPath, nil), accounts.Session{User: f.admin})
	if recorder.Code != http.StatusOK {
		t.Fatalf("list status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	type listedDeviceToken struct {
		ID    string       `json:"id"`
		Name  string       `json:"name"`
		State *DeviceState `json:"state"`
	}
	var answer struct {
		Items []listedDeviceToken `json:"items"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if len(answer.Items) != 2 {
		t.Fatalf("list = %+v", answer.Items)
	}
	byID := map[string]listedDeviceToken{}
	for _, item := range answer.Items {
		byID[item.ID] = item
	}
	if got := byID[reported.ID]; got.Name != "客厅" || got.State == nil ||
		got.State.Battery != 87 || !got.State.Charging || got.State.Firmware != "0.2.5-s3" ||
		got.State.LastSeenAt != "2026-11-29T10:00:00Z" || got.State.NextAt != "2026-11-29T10:15:00Z" {
		t.Fatalf("reported screen = %+v", got)
	}
	if got := byID[unheard.ID]; got.State != nil {
		t.Fatalf("screen that never called has state = %+v", got.State)
	}
}

func TestDeviceTokenRenameAnswersWithTheUpdatedScreen(t *testing.T) {
	ctx := context.Background()
	f := newDeviceTokenAPIFixture(t)
	token, _, err := f.service.CreateDeviceToken(ctx, f.admin, "客厅", 900)
	if err != nil {
		t.Fatal(err)
	}
	api := NewDeviceTokens(f.service, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	rename := func(actor accounts.User, body string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodPatch, DeviceTokensPath+"/"+token.ID, strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.SetPathValue("tokenID", token.ID)
		recorder := httptest.NewRecorder()
		api.rename(recorder, request, accounts.Session{User: actor})
		return recorder
	}

	recorder := rename(f.admin, `{"name":"  书房 "}`)
	if recorder.Code != http.StatusOK {
		t.Fatalf("rename status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	var answer struct {
		DeviceToken accounts.DeviceToken `json:"deviceToken"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if answer.DeviceToken.Name != "书房" || answer.DeviceToken.ID != token.ID || answer.DeviceToken.PollSeconds != 900 {
		t.Fatalf("renamed token = %+v", answer.DeviceToken)
	}

	if recorder := rename(f.member, `{"name":"书房"}`); recorder.Code != http.StatusForbidden {
		t.Fatalf("a member renames: status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if recorder := rename(f.admin, `{"name":"   "}`); recorder.Code != http.StatusUnprocessableEntity {
		t.Fatalf("an empty name: status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	unknown := httptest.NewRequest(http.MethodPatch, DeviceTokensPath+"/device_missing", strings.NewReader(`{"name":"书房"}`))
	unknown.Header.Set("Content-Type", "application/json")
	unknown.SetPathValue("tokenID", "device_missing")
	recorder = httptest.NewRecorder()
	api.rename(recorder, unknown, accounts.Session{User: f.admin})
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("an unknown token: status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
}
