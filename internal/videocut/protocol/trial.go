//go:build linux

package protocol

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// TrialPlanning is the single-administrator development deployment's bridge.
// There is no Host Agent in this mode. The planner and the member's sandbox
// each receive only their own socket directory as a read-only mount. Sharing
// a UID in this deployment does not let the sandbox act as the planner.
type TrialPlanning struct {
	assistantkey.Keeper
	sessions        trialSessions
	planDir, mcpDir string

	mu      sync.Mutex
	user    accounts.User
	token   string // Only in the API process, never in the planner's grant.
	expires time.Time
}

type trialSessions interface {
	ResolveSession(context.Context, string) (accounts.Session, error)
}

func NewTrialPlanning(planDir, mcpDir string, sessions trialSessions, key assistantkey.Keeper) (*TrialPlanning, error) {
	p := &TrialPlanning{planDir: planDir, mcpDir: mcpDir, sessions: sessions, Keeper: key}
	var first os.FileInfo
	for _, dir := range []string{planDir, mcpDir} {
		if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == "/" {
			return nil, errors.New("the trial socket mounts must be absolute directories")
		}
		info, err := privateTrialDir(dir)
		if err != nil {
			return nil, err
		}
		if first != nil && os.SameFile(first, info) {
			return nil, errors.New("the trial mounts refer to the same directory")
		}
		first = info
	}
	if strings.HasPrefix(planDir+"/", mcpDir+"/") || strings.HasPrefix(mcpDir+"/", planDir+"/") {
		return nil, errors.New("separate trial socket directories are required")
	}
	for _, dir := range []string{p.Markers(), filepath.Join(planDir, "plans")} {
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		if _, err := privateTrialDir(dir); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func privateTrialDir(path string) (os.FileInfo, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || int(stat.Uid) != os.Geteuid() || info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s must be a private directory owned by the trial user", path)
	}
	return info, nil
}

func (p *TrialPlanning) Markers() string { return filepath.Join(p.planDir, "markers") }

func (p *TrialPlanning) grant(name string) string { return filepath.Join(p.planDir, "plans", name) }

func keyReady(s assistantkey.State) bool {
	return s.Configured && s.Gateway == assistantkey.Running && s.Check == assistantkey.Accepted
}

// A session comes from a signed-in planning route. Never honor an account
// supplied by the browser or grant authority from the key's presence alone.
func (p *TrialPlanning) RegisterAssistantPlan(ctx context.Context) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	u, ok := accounts.UserFrom(ctx)
	token := accounts.SessionToken(ctx)
	if !ok || u.ID == "" || !u.ActiveAdministrator() || !accountid.ValidAssistantAccount(u.Username) ||
		token == "" || p.user.ID != "" && p.user.ID != u.ID {
		return wire.PlanNoAssistant, nil
	}
	now := time.Now().UTC()
	session, err := p.sessions.ResolveSession(ctx, token)
	if err != nil {
		return "", err
	}
	if !validTrialSession(session, u, now) {
		return wire.PlanNoAssistant, nil
	}
	state, err := p.AssistantKey(ctx)
	if err != nil {
		return "", err
	}
	if !keyReady(state) {
		return wire.PlanDeviceOff, nil
	}

	// Same file contract as the File Broker. The planner accounts for each
	// round. Our extra live session check can shorten the seven-day grant.
	grant, err := json.Marshal(struct {
		IssuedAt time.Time `json:"issuedAt"`
		Rounds   int       `json:"rounds"`
	}{now, 5})
	if err != nil {
		return "", err
	}
	if err := atomicfile.Write(p.grant(u.Username), grant, 0o600); err != nil {
		return "", err
	}
	p.user, p.token, p.expires = session.User, token, now.Add(7*24*time.Hour)
	return wire.PlanRegistered, nil
}

func validTrialSession(s accounts.Session, u accounts.User, now time.Time) bool {
	return s.User.ID == u.ID && s.User.Username == u.Username && s.User.ActiveAdministrator() && !s.User.MustChangePassword && now.Before(s.ExpiresAt)
}

func (p *TrialPlanning) revokeLocked() {
	if p.token != "" {
		p.token = ""
		_ = os.Remove(p.grant(p.user.Username))
	}
}

// Replacing a key requires fresh consent from a planning route. A rejected
// replacement keeps both the previous working key and its outstanding grant.
func (p *TrialPlanning) SetAssistantKey(ctx context.Context, key string) (assistantkey.State, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s, err := p.Keeper.SetAssistantKey(ctx, key)
	if err == nil && s.Configured && s.Check != assistantkey.Refused {
		p.revokeLocked()
	}
	return s, err
}

func (p *TrialPlanning) DeleteAssistantKey(ctx context.Context) (assistantkey.State, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s, err := p.Keeper.DeleteAssistantKey(ctx)
	if err == nil {
		p.revokeLocked()
	}
	return s, err
}

func (p *TrialPlanning) active(ctx context.Context) (accounts.User, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.token == "" {
		return accounts.User{}, false
	}
	now := time.Now()
	session, err := p.sessions.ResolveSession(ctx, p.token)
	if err != nil || !now.Before(p.expires) || !validTrialSession(session, p.user, now) {
		if err == nil || errors.Is(err, accounts.ErrSessionNotFound) {
			p.revokeLocked()
		}
		return accounts.User{}, false
	}
	state, err := p.AssistantKey(ctx)
	return session.User, err == nil && keyReady(state)
}

func (p *TrialPlanning) routes(planner bool, handler http.Handler) http.Handler {
	mux := http.NewServeMux()
	if planner {
		mux.HandleFunc("GET /v1/account", func(w http.ResponseWriter, r *http.Request) {
			u, _ := accounts.UserFrom(r.Context())
			httpjson.Write(w, http.StatusOK, map[string]string{"username": u.Username})
		})
		for _, path := range []string{"rounds/claim", "rounds/{roundID}/started", "rounds/{roundID}/abandon", "rounds/{roundID}/end", "tools/brief", "tools/shots-brief"} {
			mux.Handle("POST /v1/"+path, handler)
		}
	} else {
		mux.Handle("POST /v1/tools/outline", handler)
		mux.Handle("POST /v1/tools/shots", handler)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uid, ok := r.Context().Value(peerUIDKey{}).(int)
		if !ok || uid != os.Geteuid() {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		u, active := p.active(r.Context())
		expected := ""
		if planner && r.URL.Path != "/v1/account" {
			expected = u.Username
		}
		if !active || r.Header.Get(AccountHeader) != expected {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r.WithContext(accounts.WithUser(r.Context(), u)))
	})
}

func trialSocket(path string) (net.Listener, error) {
	info, err := os.Lstat(path)
	if err == nil && info.Mode()&os.ModeSocket != 0 {
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = listener.Close()
		return nil, err
	}
	return listener, nil
}

// Listen starts both endpoints only when both private mounts are usable.
func (p *TrialPlanning) Listen(ctx context.Context, handler http.Handler, logger *slog.Logger) (func(), error) {
	planner, err := trialSocket(filepath.Join(p.planDir, "planner.sock"))
	if err != nil {
		return nil, err
	}
	mcp, err := trialSocket(filepath.Join(p.mcpDir, "videocut.sock"))
	if err != nil {
		_ = planner.Close()
		return nil, err
	}
	if logger == nil {
		logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Go(func() { serveAssistant(ctx, planner, p.routes(true, handler), logger) })
	wg.Go(func() { serveAssistant(ctx, mcp, p.routes(false, handler), logger) })
	return func() { cancel(); wg.Wait() }, nil
}
