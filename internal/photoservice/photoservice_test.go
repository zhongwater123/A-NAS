package photoservice_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/aiworker"
	"github.com/zhongwater123/A-NAS/internal/aiworker/aiworkertest"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

type sessions map[string]accounts.SessionUser

func (s sessions) ResolveSessionUser(_ context.Context, token string) (accounts.SessionUser, error) {
	if token == "outage" {
		return accounts.SessionUser{}, errors.New("host agent unreachable")
	}
	if user, ok := s[token]; ok {
		return user, nil
	}
	return accounts.SessionUser{}, accounts.ErrSessionNotFound
}

var knownSessions = sessions{
	"alice-token": {UserID: "user:alice", Username: "alice", Role: accounts.RoleMember},
	"bob-token":   {UserID: "user:bob", Username: "bob", Role: accounts.RoleMember},
	"reset-token": {UserID: "user:carol", Username: "carol", Role: accounts.RoleMember, MustChangePassword: true},
	"viewer-token": {UserID: "user:admin", Username: "admin", Role: accounts.RoleAdmin, Viewing: []accounts.LibraryViewing{
		{GrantID: "viewing:1", OwnerUserID: "user:alice", ExpiresAt: time.Now().Add(time.Hour)},
	}},
}

type running struct {
	socket string
	root   string
	ready  *atomic.Bool
	done   chan error
	cancel context.CancelFunc
}

func start(t *testing.T, configure ...func(*photoservice.Config)) running {
	t.Helper()
	// Unix socket paths are short; t.TempDir can exceed the limit.
	dir, err := os.MkdirTemp("", "photos")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	r := running{socket: filepath.Join(dir, "photos.sock"), root: filepath.Join(dir, "store"), ready: &atomic.Bool{}, done: make(chan error, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	config := photoservice.Config{
		Root: r.root, SocketPath: r.socket, Sessions: knownSessions, RetryInterval: 10 * time.Millisecond,
		CheckStore: func(string) error {
			if !r.ready.Load() {
				return photoservice.ErrStoreUnavailable
			}
			return nil
		},
		Photos: photos.Options{DisableCapacityReserve: true},
		// A busy test machine must not keep AI work waiting.
		AIPressure: func(string) (float64, error) { return 0, nil },
	}
	for _, change := range configure {
		change(&config)
	}
	go func() { r.done <- photoservice.Run(ctx, config) }()
	t.Cleanup(func() { cancel(); <-r.done }) //nolint:errcheck // Waits for Run to stop; tests that expect a clean stop check its error first.
	// A dial succeeds once the main socket is bound, before Run has made the
	// grant and assistant sockets or set their modes. Run serves none of them
	// until all are ready, so an answer, even a 401, means they are. A request
	// waits in the socket's queue until Run serves; the timeout keeps
	// waitFor's deadline.
	client := unixClient(r.socket)
	client.Timeout = time.Second
	waitFor(t, func() bool {
		response, err := client.Get("http://photos/")
		if err == nil {
			_ = response.Body.Close()
		}
		return err == nil
	})
	return r
}

// unixClient sends HTTP requests over the Unix socket at path.
func unixClient(path string) *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (r running) get(t *testing.T, path, token string) *http.Response {
	t.Helper()
	request, _ := http.NewRequest(http.MethodGet, "http://photos"+path, nil)
	if token != "" {
		request.Header.Set(serviceproxy.SessionHeader, token)
	}
	response, err := unixClient(r.socket).Do(request)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	t.Cleanup(func() { _ = response.Body.Close() })
	return response
}

func errorCode(t *testing.T, response *http.Response) string {
	t.Helper()
	var body struct {
		Error struct{ Code string } `json:"error"`
	}
	_ = json.NewDecoder(response.Body).Decode(&body)
	return body.Error.Code
}

func TestServesOnceTheStoreIsReadyAndConfirmsEverySession(t *testing.T) {
	r := start(t)
	if response := r.get(t, "/api/v1/photos/libraries", "alice-token"); response.StatusCode != http.StatusServiceUnavailable || errorCode(t, response) != "photos_unavailable" {
		t.Fatalf("before the store is ready: %d", response.StatusCode)
	}
	if _, err := os.Stat(r.root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("an unavailable store was created")
	}
	r.ready.Store(true)
	waitFor(t, func() bool { return r.get(t, "/api/v1/photos/libraries", "alice-token").StatusCode == http.StatusOK })

	for token, want := range map[string]int{
		"":            http.StatusUnauthorized,
		"forged":      http.StatusUnauthorized,
		"reset-token": http.StatusForbidden,
		"outage":      http.StatusServiceUnavailable,
	} {
		if response := r.get(t, "/api/v1/photos/libraries", token); response.StatusCode != want {
			t.Errorf("token %q status = %d, want %d", token, response.StatusCode, want)
		}
	}

	r.cancel()
	if err := <-r.done; err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	r.done <- nil
	if _, err := os.Stat(r.socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket left behind after shutdown")
	}
}

// slowSessions holds the lookup of the token "slow" until release closes,
// then answers it as alice's.
type slowSessions struct {
	sessions
	arrived, release chan struct{}
}

func (s slowSessions) ResolveSessionUser(ctx context.Context, token string) (accounts.SessionUser, error) {
	if token == "slow" {
		close(s.arrived)
		<-s.release
		token = "alice-token"
	}
	return s.sessions.ResolveSessionUser(ctx, token)
}

// Stopping lets a request in progress finish against the open store, as
// the Product Service drains its requests before closing its stores; the
// Catalog closes after it (#192).
func TestStoppingServesRequestsInProgressBeforeClosingTheStore(t *testing.T) {
	slow := slowSessions{sessions: knownSessions, arrived: make(chan struct{}), release: make(chan struct{})}
	r := start(t, func(config *photoservice.Config) { config.Sessions = slow })
	r.ready.Store(true)
	waitFor(t, func() bool { return r.get(t, "/api/v1/photos/libraries", "alice-token").StatusCode == http.StatusOK })

	type answer struct {
		status int
		err    error
	}
	answered := make(chan answer, 1)
	go func() {
		request, _ := http.NewRequest(http.MethodGet, "http://photos/api/v1/photos/libraries", nil)
		request.Header.Set(serviceproxy.SessionHeader, "slow")
		response, err := unixClient(r.socket).Do(request)
		if err != nil {
			answered <- answer{err: err}
			return
		}
		_ = response.Body.Close()
		answered <- answer{status: response.StatusCode}
	}()
	<-slow.arrived
	r.cancel()
	// Once the service no longer accepts connections, it is stopping.
	waitFor(t, func() bool {
		conn, err := net.Dial("unix", r.socket)
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	})
	close(slow.release)
	if got := <-answered; got.err != nil || got.status != http.StatusOK {
		t.Fatalf("request in progress while stopping = %d, %v; want 200", got.status, got.err)
	}
	if err := <-r.done; err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	r.done <- nil
}

func TestProductProxyForwardsOnlyTheVerifiedSessionToken(t *testing.T) {
	r := start(t)
	r.ready.Store(true)
	waitFor(t, func() bool { return r.get(t, "/api/v1/photos/libraries", "alice-token").StatusCode == http.StatusOK })
	proxy := photoservice.Proxy(r.socket, nil)

	call := func(method, path, contentType string, body []byte, token string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, bytes.NewReader(body))
		if contentType != "" {
			request.Header.Set("Content-Type", contentType)
		}
		// A browser cannot choose who it is by sending the header itself.
		request.Header.Set(serviceproxy.SessionHeader, "alice-token")
		request.AddCookie(&http.Cookie{Name: "anas_session", Value: "cookie-secret"})
		request = request.WithContext(accounts.WithSessionToken(request.Context(), token))
		recorder := httptest.NewRecorder()
		proxy.ServeHTTP(recorder, request)
		return recorder
	}

	libraries := call(http.MethodGet, "/api/v1/photos/libraries", "", nil, "bob-token")
	var list struct {
		Items []photos.Library `json:"items"`
	}
	if err := json.Unmarshal(libraries.Body.Bytes(), &list); err != nil || libraries.Code != http.StatusOK {
		t.Fatalf("libraries = %d %s", libraries.Code, libraries.Body.String())
	}
	var private photos.Library
	for _, lib := range list.Items {
		if lib.Kind == photos.LibraryKindPrivate {
			private = lib
		}
	}
	if private.OwnerUserID != "user:bob" {
		t.Fatalf("private library owner = %q, want the session's user", private.OwnerUserID)
	}

	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 3, 3))); err != nil {
		t.Fatal(err)
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "through-proxy.png")
	_, _ = part.Write(encoded.Bytes())
	_ = writer.Close()
	upload := call(http.MethodPost, "/api/v1/photos/libraries/"+private.ID+"/uploads", writer.FormDataContentType(), body.Bytes(), "bob-token")
	if upload.Code != http.StatusCreated || !strings.Contains(upload.Body.String(), `"uploadedBy":"user:bob"`) {
		t.Fatalf("upload through proxy = %d %s", upload.Code, upload.Body.String())
	}

	unreachable := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/v1/photos/libraries", nil)
	photoservice.Proxy(filepath.Join(t.TempDir(), "absent.sock"), nil).ServeHTTP(unreachable, request)
	if unreachable.Code != http.StatusServiceUnavailable || !strings.Contains(unreachable.Body.String(), "photos_unavailable") {
		t.Fatalf("unreachable photo service = %d %s", unreachable.Code, unreachable.Body.String())
	}
}

func TestRequireOwnedStoreRejectsAnythingButTheVolumeStore(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "photos")
	if err := photoservice.RequireOwnedStore(missing); !errors.Is(err, photoservice.ErrStoreUnavailable) {
		t.Fatalf("missing store error = %v", err)
	}
	if err := os.Mkdir(missing, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := photoservice.RequireOwnedStore(missing); !errors.Is(err, photoservice.ErrStoreUnavailable) {
		t.Fatalf("shared-mode store error = %v", err)
	}
	if err := os.Chmod(missing, 0o700); err != nil {
		t.Fatal(err)
	}
	// A private directory on the system disk is still not the data volume.
	if err := photoservice.RequireOwnedStore(missing); !errors.Is(err, photoservice.ErrStoreUnavailable) {
		t.Fatalf("store outside Btrfs error = %v", err)
	}
}

func TestAdministratorSeesOnlyTheGrantedLibraryReadOnly(t *testing.T) {
	r := start(t)
	r.ready.Store(true)
	waitFor(t, func() bool { return r.get(t, "/api/v1/photos/libraries", "alice-token").StatusCode == http.StatusOK })
	_ = r.get(t, "/api/v1/photos/libraries", "bob-token")

	var list struct {
		Items []photos.Library `json:"items"`
	}
	if err := json.NewDecoder(r.get(t, "/api/v1/photos/libraries", "viewer-token").Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	var viewed []photos.Library
	for _, lib := range list.Items {
		if lib.Viewing != nil {
			viewed = append(viewed, lib)
		}
	}
	if len(viewed) != 1 || viewed[0].OwnerUserID != "user:alice" || viewed[0].OwnerName != "alice" || viewed[0].Viewing.GrantID != "viewing:1" {
		t.Fatalf("viewed libraries = %+v", viewed)
	}
}

// privateLibrary returns the caller's private library ID, or "" while the
// photo API is unavailable.
func (r running) privateLibrary(t *testing.T, token string) string {
	t.Helper()
	response := r.get(t, "/api/v1/photos/libraries", token)
	if response.StatusCode != http.StatusOK {
		return ""
	}
	var list struct {
		Items []photos.Library `json:"items"`
	}
	if err := json.NewDecoder(response.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	for _, lib := range list.Items {
		if lib.Kind == photos.LibraryKindPrivate && lib.Viewing == nil {
			return lib.ID
		}
	}
	return ""
}

func TestClosesTheStoreWhileItIsLostAndReopensIt(t *testing.T) {
	r := start(t)
	r.ready.Store(true)
	var library string
	waitFor(t, func() bool { library = r.privateLibrary(t, "alice-token"); return library != "" })

	// The volume goes offline: requests stop reaching the Catalog.
	r.ready.Store(false)
	waitFor(t, func() bool {
		response := r.get(t, "/api/v1/photos/libraries", "alice-token")
		return response.StatusCode == http.StatusServiceUnavailable && errorCode(t, response) == "photos_unavailable"
	})

	// It returns: the same Catalog is opened again.
	r.ready.Store(true)
	var reopened string
	waitFor(t, func() bool { reopened = r.privateLibrary(t, "alice-token"); return reopened != "" })
	if reopened != library {
		t.Fatalf("library after the store returned = %s, want %s", reopened, library)
	}
}

func TestFollowsTheStorePathWhenItNamesAnotherDirectory(t *testing.T) {
	r := start(t)
	r.ready.Store(true)
	var library string
	waitFor(t, func() bool { library = r.privateLibrary(t, "alice-token"); return library != "" })

	// The volume is remounted elsewhere and another one takes its place: the
	// open Catalog must not keep serving from the old directory.
	if err := os.Rename(r.root, r.root+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r.root, 0o700); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		current := r.privateLibrary(t, "alice-token")
		return current != "" && current != library
	})
	if _, err := os.Stat(filepath.Join(r.root, "catalog.db")); err != nil {
		t.Fatalf("the new store was not opened: %v", err)
	}
}

// upload sends one PNG through the Product Service's proxy as token's user.
func (r running) upload(t *testing.T, token, libraryID, name string) *httptest.ResponseRecorder {
	t.Helper()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 3, 3))); err != nil {
		t.Fatal(err)
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", name)
	_, _ = part.Write(encoded.Bytes())
	_ = writer.Close()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/photos/libraries/"+libraryID+"/uploads", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request = request.WithContext(accounts.WithSessionToken(request.Context(), token))
	recorder := httptest.NewRecorder()
	photoservice.Proxy(r.socket, nil).ServeHTTP(recorder, request)
	return recorder
}

func (r running) aiStatus(t *testing.T, token string) photos.AIStatus {
	t.Helper()
	var status photos.AIStatus
	if err := json.NewDecoder(r.get(t, photosapi.AIStatusPath, token).Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	return status
}

func TestUploadsGetVectorsOnceTheLibraryIsQuiet(t *testing.T) {
	worker := aiworkertest.Serve(t, aiworkertest.Deterministic("fake-1", 8))
	r := start(t, func(config *photoservice.Config) {
		config.AI = aiworker.Client{SocketPath: worker}
		config.AIQuietPeriod = 300 * time.Millisecond
	})
	r.ready.Store(true)
	var library string
	waitFor(t, func() bool { library = r.privateLibrary(t, "alice-token"); return library != "" })
	if response := r.upload(t, "alice-token", library, "cat.png"); response.Code != http.StatusCreated {
		t.Fatalf("upload = %d %s", response.Code, response.Body.String())
	}

	// Polling the status does not count as use, so the vector arrives while
	// the window is open.
	waitFor(t, func() bool { return r.aiStatus(t, "alice-token").Ready == 1 })
	if status := r.aiStatus(t, "alice-token"); status.Model != "fake-1" || status.Pending != 0 {
		t.Fatalf("AI status = %+v", status)
	}
	if status := r.aiStatus(t, "bob-token"); status.Ready != 0 {
		t.Fatalf("bob's AI status counts alice's photo: %+v", status)
	}
}

func TestPhotosWorkWithoutTheAIWorker(t *testing.T) {
	r := start(t, func(config *photoservice.Config) {
		config.AI = aiworker.Client{SocketPath: filepath.Join(t.TempDir(), "absent.sock")}
		config.AIQuietPeriod = time.Millisecond
	})
	r.ready.Store(true)
	var library string
	waitFor(t, func() bool { library = r.privateLibrary(t, "alice-token"); return library != "" })
	if response := r.upload(t, "alice-token", library, "cat.png"); response.Code != http.StatusCreated {
		t.Fatalf("upload without the AI Worker = %d %s", response.Code, response.Body.String())
	}
	waitFor(t, func() bool {
		status := r.aiStatus(t, "alice-token")
		return status.State == photos.AIUnavailable && status.Pending == 1
	})
}
