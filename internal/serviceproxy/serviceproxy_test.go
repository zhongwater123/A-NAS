package serviceproxy_test

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// A browser's request reaches the service with the session token of the
// request's context, whatever it sent itself, and without its cookies or
// CSRF token; in this process as through the socket.
func TestOnlyTheVerifiedSessionTokenReachesTheService(t *testing.T) {
	// Unix socket paths are short; t.TempDir can exceed the limit.
	dir, err := os.MkdirTemp("", "proxy")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "service.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	received := make(chan http.Header, 2)
	service := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	})
	server := &http.Server{Handler: service}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	for name, proxy := range map[string]http.Handler{
		"socket":     serviceproxy.New(socket, serviceproxy.Unavailable{Code: "service_unavailable"}, nil),
		"in process": serviceproxy.Local(service),
	} {
		request := httptest.NewRequest(http.MethodGet, "/api/v1/shares", nil)
		request.Header.Set("Cookie", "anas_session=untrusted")
		request.Header.Set("Authorization", "Bearer untrusted")
		request.Header.Set(serviceproxy.SessionHeader, "forged")
		request.Header.Set("X-CSRF-Token", "csrf")
		// Only the Product Service may say something to a service in an
		// X-A-NAS- header, such as that a request registered a planning grant.
		request.Header.Set("X-A-NAS-Assistant", "on")
		request.Header.Set("X-A-NAS-Song", "forged")
		ctx := serviceproxy.WithInternalHeader(context.Background(), "X-A-NAS-Song", "verified song")
		// An agent's request carries its token and where it came from too
		// (ADR 0040); each header the Product Service set arrives.
		ctx = serviceproxy.WithInternalHeader(ctx, serviceproxy.AgentTokenHeader, "agent token")
		ctx = serviceproxy.WithInternalHeader(ctx, serviceproxy.AgentOriginHeader, "http://192.0.2.7")
		request.Header.Set(serviceproxy.AgentTokenHeader, "forged token")
		request = request.WithContext(accounts.WithSessionToken(ctx, "verified"))
		recorder := httptest.NewRecorder()
		proxy.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusNoContent {
			t.Fatalf("%s: status %d", name, recorder.Code)
		}
		headers := <-received
		if headers.Get(serviceproxy.SessionHeader) != "verified" || headers.Get("Cookie") != "" || headers.Get("Authorization") != "" || headers.Get("X-CSRF-Token") != "" ||
			headers.Get("X-A-NAS-Assistant") != "" || headers.Get("X-A-NAS-Song") != "verified song" ||
			headers.Get(serviceproxy.AgentTokenHeader) != "agent token" || headers.Get(serviceproxy.AgentOriginHeader) != "http://192.0.2.7" {
			t.Fatalf("%s: forwarded headers %+v", name, headers)
		}
	}

	unreachable := httptest.NewRecorder()
	serviceproxy.New(filepath.Join(dir, "absent.sock"), serviceproxy.Unavailable{Code: "service_unavailable", Message: "gone"}, nil).
		ServeHTTP(unreachable, httptest.NewRequest(http.MethodGet, "/api/v1/shares", nil))
	if unreachable.Code != http.StatusServiceUnavailable || unreachable.Body.String() != `{"error":{"code":"service_unavailable","message":"gone"}}`+"\n" {
		t.Fatalf("unreachable service = %d %s", unreachable.Code, unreachable.Body.String())
	}
}

// answeredBody is a request's body as net/http leaves it once the answer has
// begun: whole, and closed to any later read.
type answeredBody struct {
	io.Reader
	ended bool
}

func (b *answeredBody) Read(p []byte) (int, error) {
	if b.ended {
		return 0, http.ErrBodyReadAfterClose
	}
	n, _ := b.Reader.Read(p)
	b.ended = true
	return n, io.EOF
}

func (b *answeredBody) Close() error { return nil }

// An answer that begins while the transport still looks for the end of the
// request's body arrives whole: the connection it is on stays open.
func TestAnAnswerBegunAtTheEndOfTheBodyArrivesWhole(t *testing.T) {
	// Unix socket paths are short; t.TempDir can exceed the limit.
	dir, err := os.MkdirTemp("", "proxy")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "service.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("the service reads the request: %v", err)
		}
		_, _ = w.Write(append([]byte("received "), body...))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	request := httptest.NewRequest(http.MethodPost, "/api/v1/workspace/mcp", nil)
	request.Body = &answeredBody{Reader: strings.NewReader("question")}
	request.ContentLength = int64(len("question"))
	recorder := httptest.NewRecorder()
	serviceproxy.New(socket, serviceproxy.Unavailable{Code: "service_unavailable"}, nil).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK || recorder.Body.String() != "received question" {
		t.Fatalf("answer: %d %q", recorder.Code, recorder.Body)
	}
}
