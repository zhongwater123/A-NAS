//go:build linux

package storeservice_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accountremoval"
	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/storeservice"
)

type sessions struct{}

func (sessions) ResolveSessionUser(_ context.Context, token string) (accounts.SessionUser, error) {
	if token != "alice-session" {
		return accounts.SessionUser{}, accounts.ErrSessionNotFound
	}
	return accounts.SessionUser{UserID: "user:alice", Username: "alice", Role: accounts.RoleMember}, nil
}
func (sessions) ActiveProfiles(context.Context) ([]accounts.Profile, error) { return nil, nil }
func (sessions) AccountDeletion(context.Context, string) (accountid.AccountDeletion, error) {
	return accountid.AccountDeletion{}, errors.New("no deletions")
}

// store takes closing, a duration, to close.
type store struct {
	closed  atomic.Bool
	closing *atomic.Int64
}

func (s *store) Close() error {
	time.Sleep(time.Duration(s.closing.Load()))
	s.closed.Store(true)
	return nil
}

type service struct {
	t       *testing.T
	socket  string
	usable  atomic.Bool
	opened  chan *store
	closing atomic.Int64
	entered chan struct{}
	release chan struct{}
	upkept  atomic.Int32
	// stuck makes upkeep wait until it is stopped, as upkeep waiting on
	// another service does; closedUnder is set if its store closed first.
	stuck       bool
	closedUnder atomic.Bool
	// stop ends Run and returns what it returned; later calls return the
	// same. Read logs only after it.
	stop func() error
	logs bytes.Buffer
}

// start runs a service whose API answers /quick at once and /slow once
// release closes, each saying whether its store was still open, or that its
// context ended; /wait answers once the client leaves or the API's context
// ends, as an MCP subscriptions/listen stream does.
func start(t *testing.T, stuck bool) *service {
	t.Helper()
	// Unix socket paths are short; t.TempDir can exceed the limit.
	dir, err := os.MkdirTemp("", "store")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	root := filepath.Join(dir, "store")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	s := &service{t: t, socket: filepath.Join(dir, "api.sock"), opened: make(chan *store, 4),
		entered: make(chan struct{}, 1), release: make(chan struct{}), stuck: stuck}
	s.usable.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- storeservice.Run(ctx, storeservice.Config[*store]{
			Name: "test", Root: root, SocketPath: s.socket, Sessions: sessions{}, Unavailable: "test_unavailable",
			Open: func(context.Context, string) (*store, error) {
				opened := &store{closing: &s.closing}
				s.opened <- opened
				return opened, nil
			},
			API: func(served context.Context, opened *store) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/wait" {
						_, _ = io.WriteString(w, "waiting\n")
						_ = http.NewResponseController(w).Flush()
						s.entered <- struct{}{}
						select {
						case <-r.Context().Done():
						case <-served.Done():
						}
					}
					if r.URL.Path == "/slow" {
						s.entered <- struct{}{}
						<-s.release
						if r.Context().Err() != nil {
							_, _ = io.WriteString(w, "cancelled")
							return
						}
					}
					if opened.closed.Load() {
						_, _ = io.WriteString(w, "closed")
						return
					}
					_, _ = io.WriteString(w, "open")
				})
			},
			Remove: func(*store) accountremoval.Remove {
				return func(context.Context, accountid.AccountDeletion) (accountremoval.Result, error) {
					return accountremoval.Result{}, nil
				}
			},
			Upkeep: func(ctx context.Context, opened *store) {
				s.upkept.Add(1)
				if s.stuck {
					<-ctx.Done()
					s.closedUnder.Store(opened.closed.Load())
				}
			},
			UpkeepInterval: time.Millisecond,
			CheckStore: func(string) error {
				if s.usable.Load() {
					return nil
				}
				return errors.New("the data volume is away")
			},
			RetryInterval: 10 * time.Millisecond,
			Logger:        slog.New(slog.NewTextHandler(&s.logs, nil)),
		})
	}()
	s.stop = sync.OnceValue(func() error {
		cancel()
		return <-done
	})
	t.Cleanup(func() {
		if err := s.stop(); err != nil {
			t.Error(err)
		}
		if t.Failed() {
			t.Logf("the service's log:\n%s", s.logs.String())
		}
	})
	return s
}

func (s *service) get(path, token string) (int, string) {
	s.t.Helper()
	status, body, err := s.request(path, token)
	if err != nil {
		s.t.Fatal(err)
	}
	return status, body
}

func (s *service) request(path, token string) (int, string, error) {
	return s.requestWithin(5*time.Second, path, token)
}

type answer struct {
	status int
	body   string
	err    error
}

// begin sends alice's request for path with no time limit of its own, so
// that only the service ends it, and returns where its answer arrives.
func (s *service) begin(path string) <-chan answer {
	answered := make(chan answer, 1)
	go func() {
		status, body, err := s.requestWithin(0, path, "alice-session")
		answered <- answer{status, body, err}
	}()
	return answered
}

// requestWithin gives up on the request after timeout, never when it is 0.
func (s *service) requestWithin(timeout time.Duration, path, token string) (int, string, error) {
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", s.socket)
	}}, Timeout: timeout}
	request, _ := http.NewRequest(http.MethodGet, "http://service"+path, nil)
	if token != "" {
		request.Header.Set(serviceproxy.SessionHeader, token)
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = response.Body.Close() }()
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, strings.TrimSpace(string(body)), nil
}

func (s *service) waitFor(want int) string {
	s.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		// The socket file appears when it is bound, a moment before the
		// service listens on it: until then a connection is refused.
		status, body, err := s.request("/quick", "alice-session")
		if err == nil && status == want {
			return body
		}
		if time.Now().After(deadline) {
			s.t.Fatalf("the service did not answer %d: %d %s %v", want, status, body, err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAStoreServiceConfirmsSessionsAndFollowsItsStore(t *testing.T) {
	s := start(t, false)
	if body := s.waitFor(http.StatusOK); body != "open" {
		t.Fatalf("served %q", body)
	}
	if info, err := os.Stat(s.socket); err != nil || info.Mode().Perm() != 0o660 {
		t.Fatalf("socket mode = %v, %v", info.Mode(), err)
	}
	for _, token := range []string{"", "forged"} {
		if status, _ := s.get("/quick", token); status != http.StatusUnauthorized {
			t.Fatalf("session %q = %d", token, status)
		}
	}
	first := <-s.opened
	eventually(t, "the open store gets its upkeep", func() bool { return s.upkept.Load() > 0 })
	s.usable.Store(false)
	if body := s.waitFor(http.StatusServiceUnavailable); !strings.Contains(body, "test_unavailable") {
		t.Fatalf("unavailable store = %s", body)
	}
	eventually(t, "the store closes once out of service", first.closed.Load)
	s.usable.Store(true)
	s.waitFor(http.StatusOK)
	if second := <-s.opened; second == first || second.closed.Load() {
		t.Fatal("the store did not open again")
	}
}

// A request in progress as the data volume goes away finishes on the open
// store; the store closes after it, and new requests answer unavailable
// meanwhile.
func TestTakingAStoreOutOfServiceWaitsForItsRequests(t *testing.T) {
	s := start(t, false)
	s.waitFor(http.StatusOK)
	first := <-s.opened
	slow := make(chan string, 1)
	go func() {
		_, body := s.get("/slow", "alice-session")
		slow <- body
	}()
	<-s.entered
	s.usable.Store(false)
	s.waitFor(http.StatusServiceUnavailable)
	if first.closed.Load() {
		t.Fatal("the store closed under a request in progress")
	}
	close(s.release)
	if body := <-slow; body != "open" {
		t.Fatalf("the request in progress found its store %s", body)
	}
	eventually(t, "the store closes after the request", first.closed.Load)
}

// Taking a store out of service ends a request that waits until the client
// leaves, as stopping does. Otherwise an agent's listen stream would keep the
// store open on a data volume that went away, and the service unavailable,
// until the agent left.
func TestTakingAStoreOutOfServiceEndsRequestsThatWaitForTheClient(t *testing.T) {
	s := start(t, false)
	s.waitFor(http.StatusOK)
	first := <-s.opened
	waiting := s.begin("/wait")
	<-s.entered
	s.usable.Store(false)
	eventually(t, "the store closes once out of service", first.closed.Load)
	if got := <-waiting; got.err != nil || got.body != "waiting\nopen" {
		t.Fatalf("the waiting request ended with %q %v", got.body, got.err)
	}
}

// An ordinary request in progress when stopping begins finishes within the
// grace with its context whole, as a workspace upload must: its one-time link
// is spent before it reads the body (#192).
func TestStoppingLetsOrdinaryRequestsFinish(t *testing.T) {
	s := start(t, false)
	s.waitFor(http.StatusOK)
	answered := s.begin("/slow")
	<-s.entered
	stopped := make(chan error, 1)
	go func() { stopped <- s.stop() }()
	eventually(t, "stopping to begin", func() bool {
		conn, err := net.Dial("unix", s.socket)
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	})
	close(s.release)
	if got := <-answered; got.err != nil || got.body != "open" {
		t.Fatalf("the request in progress answered %q %v, want open", got.body, got.err)
	}
	if err := <-stopped; err != nil {
		t.Fatalf("stopping: %v", err)
	}
}

// Stopping ends a request that waits until the client leaves, such as an
// agent's MCP subscriptions/listen stream, rather than waiting the whole grace
// for it and cutting it off, which failed the workspace service's stop on
// 2026-12-01.
func TestStoppingEndsRequestsThatWaitForTheClient(t *testing.T) {
	s := start(t, false)
	s.waitFor(http.StatusOK)
	waiting := s.begin("/wait")
	<-s.entered
	began := time.Now()
	if err := s.stop(); err != nil {
		t.Fatalf("stopping with a request waiting: %v", err)
	}
	// The grace is 15 seconds; the rest is room for a loaded machine.
	if took := time.Since(began); took > 5*time.Second {
		t.Fatalf("stopping waited %v for the request", took)
	}
	if got := <-waiting; got.err != nil || got.status != http.StatusOK || got.body != "waiting\nopen" {
		t.Fatalf("the waiting request ended with %d %q %v", got.status, got.body, got.err)
	}
}

// Without a request cut off, stopping waits for the store to close however
// long that takes, as the montage store does while it settles a job: the
// bound after a cut-off is not a limit on every stop.
func TestStoppingWaitsForTheStoreToClose(t *testing.T) {
	t.Cleanup(storeservice.SetShutdownGrace(100 * time.Millisecond))
	s := start(t, false)
	s.waitFor(http.StatusOK)
	first := <-s.opened
	s.closing.Store(int64(500 * time.Millisecond))
	if err := s.stop(); err != nil {
		t.Fatalf("stopping: %v", err)
	}
	if !first.closed.Load() {
		t.Fatalf("stopping left before the store closed:\n%s", s.logs.String())
	}
}

// A request that does not follow its context is cut off once the grace
// ends, and stopping still succeeds, as the Product Service's does: a
// warning shows it, not a failed unit. Its handler can hold the store for
// good, so stopping leaves without closing it after one grace more.
func TestStoppingCutsOffARequestThatOutlastsTheGrace(t *testing.T) {
	t.Cleanup(storeservice.SetShutdownGrace(100 * time.Millisecond))
	s := start(t, false)
	s.waitFor(http.StatusOK)
	cut := s.begin("/slow")
	<-s.entered
	stopped := make(chan error, 1)
	go func() { stopped <- s.stop() }()
	if got := <-cut; got.err == nil {
		t.Fatal("a request past the grace was answered")
	}
	// The handler goes on holding the store; stopping does not wait for it
	// for good.
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("stopping after a cut-off: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stopping waited for the request that was cut off")
	}
	close(s.release)
	for _, warning := range []string{
		"requests still open when stopping were cut off",
		"left with the test store still in use by a request that was cut off",
	} {
		if !strings.Contains(s.logs.String(), warning) {
			t.Fatalf("no warning %q:\n%s", warning, s.logs.String())
		}
	}
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(time.Millisecond)
	}
}

// Upkeep that waits on another service does not keep a store in service
// whose data volume went away, and the store closes only once it stopped.
func TestUpkeepDoesNotHoldAStoreThatWentAway(t *testing.T) {
	s := start(t, true)
	s.waitFor(http.StatusOK)
	first := <-s.opened
	eventually(t, "the open store gets its upkeep", func() bool { return s.upkept.Load() > 0 })
	s.usable.Store(false)
	s.waitFor(http.StatusServiceUnavailable)
	eventually(t, "the store closes once out of service", first.closed.Load)
	if s.closedUnder.Load() {
		t.Fatal("the store closed while its upkeep was running")
	}
}
