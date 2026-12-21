//go:build linux

package protocol

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
)

type trialCredentials struct{}

func (trialCredentials) SetCredential(context.Context, accounts.CredentialRequest) error { return nil }
func (trialCredentials) DisableCredential(context.Context, string) error                 { return nil }

type trialKey struct {
	assistantkey.Memory
	accepted bool
}

func (k *trialKey) AssistantKey(ctx context.Context) (assistantkey.State, error) {
	state, err := k.Memory.AssistantKey(ctx)
	if state.Configured && k.accepted {
		state.Check = assistantkey.Accepted
	}
	return state, err
}
func (k *trialKey) SetAssistantKey(ctx context.Context, value string) (assistantkey.State, error) {
	if value == "refused" {
		return assistantkey.State{Check: assistantkey.Refused}, nil
	}
	if _, err := k.Memory.SetAssistantKey(ctx, value); err != nil {
		return assistantkey.State{}, err
	}
	return k.AssistantKey(ctx)
}

func trialDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestTrialPlanningRequiresSeparatePrivateMounts(t *testing.T) {
	first, second := trialDir(t), trialDir(t)
	if _, err := NewTrialPlanning(first, first, nil, nil); err == nil {
		t.Fatal("accepted the same directory")
	}
	if err := os.Chmod(second, 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := NewTrialPlanning(first, second, nil, nil); err == nil {
		t.Fatal("accepted a shared mount")
	}
	link := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(first, link); err != nil {
		t.Fatal(err)
	}
	if _, err := NewTrialPlanning(first, link, nil, nil); err == nil {
		t.Fatal("accepted symlink")
	}
}

func TestTrialPlanningBoundToAdminSessionAndKey(t *testing.T) {
	ctx := t.Context()
	now := time.Now().UTC()
	var expired atomic.Bool
	db, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	service := accounts.NewService(db, trialCredentials{}, accounts.Options{PasswordCost: accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1}, Now: func() time.Time {
		if expired.Load() {
			return now.Add(13 * time.Hour)
		}
		return now
	}})
	const password = "test password for trial"
	admin, err := service.SetupAdministrator(ctx, "alice", password)
	if err != nil {
		t.Fatal(err)
	}
	member, err := service.CreateMember(ctx, admin, "bob", password)
	if err != nil {
		t.Fatal(err)
	}
	login := func(u accounts.User) context.Context {
		t.Helper()
		s, err := service.Authenticate(ctx, u.Username, password)
		if err != nil {
			t.Fatal(err)
		}
		return accounts.WithSessionToken(accounts.WithUser(ctx, u), s.Token)
	}
	key := &trialKey{}
	pl, err := NewTrialPlanning(trialDir(t), trialDir(t), service, key)
	if err != nil {
		t.Fatal(err)
	}
	stop, err := pl.Listen(ctx, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := accounts.UserFrom(r.Context())
		if !ok || u.ID != admin.ID {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}), testLogger())
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	call := func(planner bool, path, who string, want int) {
		t.Helper()
		socket := filepath.Join(pl.mcpDir, "videocut.sock")
		if planner {
			socket = filepath.Join(pl.planDir, "planner.sock")
		}
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}}
		method := http.MethodPost
		if path == "account" {
			method = http.MethodGet
		}
		req, err := http.NewRequestWithContext(ctx, method, "http://trial/v1/"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if who != "" {
			req.Header.Set(AccountHeader, who)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != want {
			t.Fatalf("%s as %q returned %d, want %d", path, who, resp.StatusCode, want)
		}
		if path == "account" && want == http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			if strings.TrimSpace(string(b)) != `{"username":"alice"}` {
				t.Fatalf("unexpected identity %q", b)
			}
		}
	}
	register := func(session context.Context, expected string) {
		t.Helper()
		if s, err := pl.RegisterAssistantPlan(session); s != expected || err != nil {
			t.Fatalf("registered %q, %v; want %q", s, err, expected)
		}
	}
	owner := login(admin)
	other := login(member)
	call(true, "account", "", http.StatusForbidden)
	register(owner, wire.PlanDeviceOff)
	if _, err := pl.SetAssistantKey(ctx, "test-only-example"); err != nil {
		t.Fatal(err)
	}
	register(owner, wire.PlanDeviceOff)
	key.accepted = true
	register(other, wire.PlanNoAssistant)
	register(accounts.WithUser(other, admin), wire.PlanNoAssistant)
	register(owner, wire.PlanRegistered)
	grant, err := os.ReadFile(pl.grant(admin.Username))
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		IssuedAt time.Time `json:"issuedAt"`
		Rounds   int       `json:"rounds"`
	}
	if err := json.Unmarshal(grant, &data); err != nil || data.IssuedAt.IsZero() || data.Rounds != 5 || strings.Contains(string(grant), accounts.SessionToken(owner)) {
		t.Fatal("invalid planning grant")
	}
	call(true, "account", "", http.StatusOK)
	call(true, "rounds/claim", "alice", http.StatusNoContent)
	call(true, "rounds/claim", "bob", http.StatusForbidden)
	call(true, "tools/brief", "alice", http.StatusNoContent)
	call(true, "tools/outline", "alice", http.StatusNotFound)
	call(false, "tools/outline", "", http.StatusNoContent)
	call(false, "tools/shots", "alice", http.StatusForbidden)
	call(false, "rounds/claim", "", http.StatusNotFound)
	if _, err := pl.SetAssistantKey(ctx, "refused"); err != nil {
		t.Fatal(err)
	}
	call(true, "account", "", http.StatusOK)
	if _, err := pl.DeleteAssistantKey(ctx); err != nil {
		t.Fatal(err)
	}
	call(true, "account", "", http.StatusForbidden)
	if _, err := pl.SetAssistantKey(ctx, "another-demo-value"); err != nil {
		t.Fatal(err)
	}
	call(false, "tools/shots", "", http.StatusForbidden)
	register(owner, wire.PlanRegistered)
	if err := service.EndSession(ctx, accounts.SessionToken(owner)); err != nil {
		t.Fatal(err)
	}
	call(false, "tools/shots", "", http.StatusForbidden)
	register(login(admin), wire.PlanRegistered)
	expired.Store(true)
	call(true, "account", "", http.StatusForbidden)
}
