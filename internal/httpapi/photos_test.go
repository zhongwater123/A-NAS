package httpapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
)

func TestPhotoAPIUsesTheSessionUserAndRequiresCSRFForWrites(t *testing.T) {
	controlDB := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatalf("open account store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	photoService, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatalf("open photos: %v", err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost}),
		Photos:   localPhotos(t, photoService, sessionDirectory(t, controlDB)),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})

	anonymous := httptest.NewRecorder()
	handler.ServeHTTP(anonymous, httptest.NewRequest(http.MethodGet, "/api/v1/photos/libraries", nil))
	if anonymous.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous status = %d", anonymous.Code)
	}

	setupRequest := httptest.NewRequest(http.MethodPost, "/api/v1/setup/admin", bytes.NewBufferString(`{"username":"owner","password":"correct horse battery staple"}`))
	setupRequest.Header.Set("Content-Type", "application/json")
	fromLocalConsole(setupRequest)
	setup := httptest.NewRecorder()
	handler.ServeHTTP(setup, setupRequest)
	var session struct {
		CSRFToken string `json:"csrfToken"`
		User      struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	if err := json.Unmarshal(setup.Body.Bytes(), &session); err != nil || setup.Code != http.StatusCreated {
		t.Fatalf("setup = %d %s", setup.Code, setup.Body.String())
	}
	cookie := setup.Result().Cookies()[0]

	librariesRequest := httptest.NewRequest(http.MethodGet, "/api/v1/photos/libraries", nil)
	librariesRequest.AddCookie(cookie)
	libraries := httptest.NewRecorder()
	handler.ServeHTTP(libraries, librariesRequest)
	var list struct {
		Items []photos.Library `json:"items"`
	}
	if err := json.Unmarshal(libraries.Body.Bytes(), &list); err != nil || libraries.Code != http.StatusOK || len(list.Items) != 2 {
		t.Fatalf("libraries = %d %s", libraries.Code, libraries.Body.String())
	}
	var private photos.Library
	for _, lib := range list.Items {
		if lib.Kind == photos.LibraryKindPrivate {
			private = lib
		}
	}
	if private.OwnerUserID != session.User.ID {
		t.Fatalf("private library owner = %q, want the session user %q", private.OwnerUserID, session.User.ID)
	}

	create := func(csrf string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, "/api/v1/photos/libraries/"+private.ID+"/directories", bytes.NewBufferString(`{"name":"Trips"}`))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-CSRF-Token", csrf)
		request.AddCookie(cookie)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}
	if response := create("wrong"); !refusedForCSRF(response) {
		t.Fatalf("write without CSRF status = %d", response.Code)
	}
	if response := create(session.CSRFToken); response.Code != http.StatusCreated {
		t.Fatalf("write with CSRF status = %d %s", response.Code, response.Body.String())
	}
}

// apiClient drives the product API as one signed-in browser.
type apiClient struct {
	t       *testing.T
	handler http.Handler
	cookie  *http.Cookie
	csrf    string
}

func (c *apiClient) call(method, path string, body any, wantStatus int, target any) {
	c.t.Helper()
	var encoded []byte
	if body != nil {
		encoded, _ = json.Marshal(body)
	}
	request := httptest.NewRequest(method, path, bytes.NewReader(encoded))
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if path == "/api/v1/setup/admin" {
		fromLocalConsole(request)
	}
	if c.cookie != nil {
		request.AddCookie(c.cookie)
		request.Header.Set("X-CSRF-Token", c.csrf)
	}
	recorder := httptest.NewRecorder()
	c.handler.ServeHTTP(recorder, request)
	if recorder.Code != wantStatus {
		c.t.Fatalf("%s %s status = %d, want %d; body=%s", method, path, recorder.Code, wantStatus, recorder.Body.String())
	}
	if refusedBySessionGuard(recorder) {
		c.t.Fatalf("%s %s was refused by the session guard, not by the operation; body=%s", method, path, recorder.Body.String())
	}
	if target != nil {
		if err := json.Unmarshal(recorder.Body.Bytes(), target); err != nil {
			c.t.Fatalf("decode %s %s: %v", method, path, err)
		}
	}
	for _, cookie := range recorder.Result().Cookies() {
		if cookie.Name == "anas_session" {
			c.cookie = cookie
		}
	}
	var session struct {
		CSRFToken string `json:"csrfToken"`
	}
	if json.Unmarshal(recorder.Body.Bytes(), &session) == nil && session.CSRFToken != "" {
		c.csrf = session.CSRFToken
	}
}

func TestLibraryViewingThroughTheProductAPI(t *testing.T) {
	controlDB := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	photoService, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost}),
		Photos:   localPhotos(t, photoService, sessionDirectory(t, controlDB)),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	admin := &apiClient{t: t, handler: handler}
	admin.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{"username": "owner", "password": "correct horse battery staple"}, http.StatusCreated, nil)
	var alice accounts.User
	admin.call(http.MethodPost, "/api/v1/users", map[string]string{"username": "alice", "password": "alice password for testing"}, http.StatusCreated, &alice)
	member := &apiClient{t: t, handler: handler}
	member.call(http.MethodPost, "/api/v1/session", map[string]string{"username": "alice", "password": "alice password for testing"}, http.StatusOK, nil)

	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	member.call(http.MethodGet, "/api/v1/photos/libraries", nil, http.StatusOK, &libraries)
	var private photos.Library
	for _, lib := range libraries.Items {
		if lib.Kind == photos.LibraryKindPrivate {
			private = lib
		}
	}
	asset, err := photoService.Import(context.Background(), photos.Principal{UserID: alice.ID, Username: "alice"}, photos.ImportRequest{
		LibraryID: private.ID, Name: "wedding.png", Content: bytes.NewReader(tinyPNG(t)),
	})
	if err != nil {
		t.Fatal(err)
	}
	timeline := "/api/v1/photos/libraries/" + private.ID + "/timeline"
	admin.call(http.MethodGet, timeline, nil, http.StatusNotFound, nil)

	var grant accounts.ViewingGrant
	admin.call(http.MethodPost, "/api/v1/users/"+alice.ID+"/viewing",
		map[string]string{"password": "correct horse battery staple", "reason": "find the wedding photos", "scope": "library"}, http.StatusCreated, &grant)
	if grant.Scope != accounts.ViewingScopeLibrary {
		t.Fatalf("grant = %+v", grant)
	}
	admin.call(http.MethodGet, "/api/v1/photos/libraries", nil, http.StatusOK, &libraries)
	var viewed *photos.Library
	for i := range libraries.Items {
		if libraries.Items[i].ID == private.ID {
			viewed = &libraries.Items[i]
		}
	}
	if viewed == nil || viewed.Viewing == nil || viewed.Viewing.GrantID != grant.ID || viewed.OwnerName != "alice" {
		t.Fatalf("admin libraries = %+v", libraries.Items)
	}
	var page struct {
		Items []photos.Asset `json:"items"`
	}
	admin.call(http.MethodGet, timeline, nil, http.StatusOK, &page)
	if len(page.Items) != 1 || page.Items[0].ID != asset.ID {
		t.Fatalf("viewed timeline = %+v", page.Items)
	}
	admin.call(http.MethodPatch, "/api/v1/photos/assets/"+asset.ID, map[string]string{"name": "mine.png"}, http.StatusForbidden, nil)
	admin.call(http.MethodDelete, "/api/v1/photos/assets/"+asset.ID, nil, http.StatusForbidden, nil)
	admin.call(http.MethodGet, "/api/v1/photos/libraries/"+private.ID+"/trash", nil, http.StatusOK, nil)

	var notifications struct {
		Items []accounts.Notification `json:"items"`
	}
	member.call(http.MethodGet, "/api/v1/notifications", nil, http.StatusOK, &notifications)
	if len(notifications.Items) != 1 || notifications.Items[0].Kind != accounts.NotificationAdminLibraryViewing {
		t.Fatalf("member notifications = %+v", notifications.Items)
	}

	admin.call(http.MethodDelete, "/api/v1/viewing/"+grant.ID, nil, http.StatusNoContent, nil)
	admin.call(http.MethodGet, timeline, nil, http.StatusNotFound, nil)
	admin.call(http.MethodPost, "/api/v1/users/"+alice.ID+"/viewing",
		map[string]string{"password": "correct horse battery staple", "reason": "x", "scope": "everything"}, http.StatusBadRequest, nil)
}

func TestPhotoWriteErrorsFollowTheContract(t *testing.T) {
	controlDB := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	owner := &apiClient{t: t, handler: checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accounts.NewService(store, apiCredentials{}, accounts.Options{}),
		Photos:   localPhotos(t, service, sessionDirectory(t, controlDB)),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})}
	var session struct {
		User accounts.User `json:"user"`
	}
	owner.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{"username": "owner", "password": "correct horse battery staple"}, http.StatusCreated, &session)
	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	owner.call(http.MethodGet, "/api/v1/photos/libraries", nil, http.StatusOK, &libraries)
	var libraryID string
	for _, library := range libraries.Items {
		if library.Kind == photos.LibraryKindPrivate {
			libraryID = library.ID
			break
		}
	}
	if libraryID == "" {
		t.Fatal("owner's private library was not provisioned")
	}
	libraryURL := "/api/v1/photos/libraries/" + libraryID
	var directory photos.Directory
	owner.call(http.MethodPost, libraryURL+"/directories", map[string]string{"name": "Trips"}, http.StatusCreated, &directory)
	asset, err := service.Import(t.Context(), photos.Principal{UserID: session.User.ID, Username: "owner"}, photos.ImportRequest{
		LibraryID: libraryID, Name: "sample.png", Content: bytes.NewReader(tinyPNG(t)),
	})
	if err != nil {
		t.Fatal(err)
	}

	const missingAsset = "/api/v1/photos/assets/does-not-exist"
	const missingDirectory = "/api/v1/photos/directories/does-not-exist"
	normalName := map[string]string{"name": "Renamed"}
	invalidName := map[string]string{"name": "not/a/name"}
	for _, tc := range []struct {
		name, method, path string
		body               any
		status             int
	}{
		{"trash missing asset", http.MethodDelete, missingAsset, nil, http.StatusNotFound},
		{"delete missing directory", http.MethodDelete, missingDirectory, nil, http.StatusNotFound},
		{"purge missing trash entry", http.MethodDelete, "/api/v1/photos/trash/does-not-exist?trashedAt=2026-01-01T00:00:00Z", nil, http.StatusNotFound},
		{"rename missing asset", http.MethodPatch, missingAsset, normalName, http.StatusNotFound},
		{"reject invalid asset name", http.MethodPatch, "/api/v1/photos/assets/" + asset.ID, invalidName, http.StatusUnprocessableEntity},
		{"rename missing directory", http.MethodPatch, missingDirectory, normalName, http.StatusNotFound},
		{"reject invalid directory name", http.MethodPatch, "/api/v1/photos/directories/" + directory.ID, invalidName, http.StatusUnprocessableEntity},
		{"copy missing asset", http.MethodPost, missingAsset + "/copies", map[string]string{"libraryId": libraryID}, http.StatusNotFound},
		{"restore missing asset", http.MethodPost, missingAsset + "/restore", nil, http.StatusNotFound},
		{"create directory in missing library", http.MethodPost, "/api/v1/photos/libraries/does-not-exist/directories", normalName, http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := *owner
			client.t = t
			client.call(tc.method, tc.path, tc.body, tc.status, nil)
		})
	}

	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, libraryURL+"/uploads", &body)
	request.Header.Set("Content-Type", form.FormDataContentType())
	request.Header.Set("X-CSRF-Token", owner.csrf)
	request.AddCookie(owner.cookie)
	response := httptest.NewRecorder()
	owner.handler.ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest || answerCode(response) != "file_required" {
		t.Fatalf("upload without a file = %d %s", response.Code, response.Body.String())
	}

	assetURL := "/api/v1/photos/assets/" + asset.ID
	purgeURL := "/api/v1/photos/trash/" + asset.ID
	var deleted photos.Asset
	owner.call(http.MethodDelete, assetURL, nil, http.StatusOK, &deleted)
	first := deleted.Trash.TrashedAt.Format(time.RFC3339Nano)
	owner.call(http.MethodPost, assetURL+"/restore", nil, http.StatusOK, nil)
	owner.call(http.MethodDelete, assetURL, nil, http.StatusOK, &deleted)
	owner.call(http.MethodDelete, purgeURL, nil, http.StatusBadRequest, nil)
	owner.call(http.MethodDelete, purgeURL+"?trashedAt=invalid", nil, http.StatusBadRequest, nil)
	owner.call(http.MethodDelete, purgeURL+"?trashedAt="+first+"&trashedAt="+first, nil, http.StatusBadRequest, nil)
	owner.call(http.MethodDelete, purgeURL+"?trashedAt="+first, nil, http.StatusConflict, nil)
	var list photos.TrashListing
	owner.call(http.MethodGet, libraryURL+"/trash", nil, http.StatusOK, &list)
	if len(list.Items) != 1 || list.Items[0].ID != asset.ID || list.Revision == "" {
		t.Fatalf("trash after stale confirmation = %+v", list)
	}
	owner.call(http.MethodDelete, purgeURL+"?trashedAt="+list.Items[0].Trash.TrashedAt.Format(time.RFC3339Nano), nil, http.StatusNoContent, nil)

	// The same count can now refer to a completely different selection.
	trashURL := libraryURL + "/trash"
	other, err := service.Import(t.Context(), photos.Principal{UserID: session.User.ID, Username: "owner"}, photos.ImportRequest{
		LibraryID: libraryID, Name: "another.png", Content: bytes.NewReader(tinyPNG(t)),
	})
	if err != nil {
		t.Fatal(err)
	}
	owner.call(http.MethodDelete, "/api/v1/photos/assets/"+other.ID, nil, http.StatusOK, nil)
	owner.call(http.MethodDelete, trashURL, nil, http.StatusBadRequest, nil)
	owner.call(http.MethodDelete, trashURL+"?revision="+list.Revision, nil, http.StatusConflict, nil)
	var current photos.TrashListing
	owner.call(http.MethodGet, trashURL, nil, http.StatusOK, &current)
	if len(current.Items) != 1 || current.Items[0].ID != other.ID || current.Revision == list.Revision {
		t.Fatalf("trash after stale empty request = %+v", current)
	}
	var emptied struct{ Purged int }
	owner.call(http.MethodDelete, trashURL+"?revision="+current.Revision, nil, http.StatusOK, &emptied)
	if emptied.Purged != 1 {
		t.Fatalf("purged %d, want 1", emptied.Purged)
	}
}

func tinyPNG(t *testing.T) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

// localPhotos is the photo API of service as development runs it in the
// Product Service: behind the photo service's own authentication.
func localPhotos(t *testing.T, service *photos.Service, sessions photoservice.SessionResolver) http.Handler {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return photoservice.Local(service, sessions, photoservice.NewGate(time.Hour, logger), logger)
}

// sessionDirectory reads the sessions of the account store at controlDB, as
// development does.
func sessionDirectory(t *testing.T, controlDB string) *accounts.SessionDirectory {
	t.Helper()
	sessions := accounts.NewSessionDirectory(controlDB)
	t.Cleanup(func() { _ = sessions.Close() })
	return sessions
}

// serviceSessions resolves sessions through the account service and its
// clock, for fixtures whose time is not the wall clock's.
type serviceSessions struct{ *accounts.Service }

func (s serviceSessions) ResolveSessionUser(ctx context.Context, token string) (accounts.SessionUser, error) {
	session, err := s.ResolveSession(ctx, token)
	if err != nil {
		return accounts.SessionUser{}, err
	}
	viewings, err := s.LibraryViewings(ctx, session.User)
	if err != nil {
		return accounts.SessionUser{}, err
	}
	user := session.User
	return accounts.SessionUser{UserID: user.ID, Username: user.Username, Role: user.Role, MustChangePassword: user.MustChangePassword, Viewing: viewings}, nil
}

// A photo sent resumably through the Product Service, as the photo window
// does: every tus step and the questions after it keep to the contract.
func TestResumablePhotoUploadThroughTheProductAPI(t *testing.T) {
	controlDB := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	photoService, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost}),
		Photos:   localPhotos(t, photoService, sessionDirectory(t, controlDB)),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	owner := &apiClient{t: t, handler: handler}
	owner.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{"username": "owner", "password": "correct horse battery staple"}, http.StatusCreated, nil)
	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	owner.call(http.MethodGet, "/api/v1/photos/libraries", nil, http.StatusOK, &libraries)
	var private photos.Library
	for _, lib := range libraries.Items {
		if lib.Kind == photos.LibraryKindPrivate {
			private = lib
		}
	}
	tus := func(method, path string, header map[string]string, body []byte, wantStatus int) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(method, path, bytes.NewReader(body))
		request.Header.Set("Tus-Resumable", "1.0.0")
		request.Header.Set("X-CSRF-Token", owner.csrf)
		request.AddCookie(owner.cookie)
		for key, value := range header {
			request.Header.Set(key, value)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != wantStatus {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, recorder.Code, wantStatus, recorder.Body.String())
		}
		return recorder
	}
	metadata := func(name string) string {
		return "filename " + base64.StdEncoding.EncodeToString([]byte(name)) +
			",libraryId " + base64.StdEncoding.EncodeToString([]byte(private.ID)) +
			",lastModified " + base64.StdEncoding.EncodeToString([]byte("1764565200123"))
	}
	content := tinyPNG(t)
	create := func(name string) string {
		created := tus(http.MethodPost, "/api/v1/photos/uploads", map[string]string{
			"Upload-Length": strconv.Itoa(len(content)), "Upload-Metadata": metadata(name),
		}, nil, http.StatusCreated)
		return created.Header().Get("Location")
	}

	location := create("trip.png")
	half := len(content) / 2
	part := func(from, to int) {
		tus(http.MethodPatch, location, map[string]string{
			"Upload-Offset": strconv.Itoa(from), "Content-Type": "application/offset+octet-stream",
		}, content[from:to], http.StatusNoContent)
	}
	part(0, half)
	if offset := tus(http.MethodHead, location, nil, nil, http.StatusOK).Header().Get("Upload-Offset"); offset != strconv.Itoa(half) {
		t.Fatalf("Upload-Offset = %q, want %d", offset, half)
	}
	part(half, len(content))
	var status photos.UploadStatus
	for deadline := time.Now().Add(5 * time.Second); status.State != photos.UploadDone; {
		owner.call(http.MethodGet, location, nil, http.StatusOK, &status)
		if status.State == photos.UploadFailed || time.Now().After(deadline) {
			t.Fatalf("upload status %+v", status)
		}
		time.Sleep(10 * time.Millisecond)
	}
	var matches struct {
		Items []struct {
			AssetID string `json:"assetId"`
		} `json:"items"`
	}
	owner.call(http.MethodPost, "/api/v1/photos/libraries/"+private.ID+"/asset-matches", map[string]any{"files": []map[string]any{
		{"name": "trip.png", "size": len(content), "lastModified": 1764565200123},
	}}, http.StatusOK, &matches)
	if len(matches.Items) != 1 || matches.Items[0].AssetID != status.AssetID {
		t.Fatalf("asset-matches = %+v, want %s", matches, status.AssetID)
	}

	// Another upload is canceled before it is sent.
	tus(http.MethodDelete, create("later.png"), nil, nil, http.StatusNoContent)
}
