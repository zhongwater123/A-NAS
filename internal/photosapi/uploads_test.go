package photosapi_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
)

func tusMetadata(values map[string]string) string {
	var pairs []string
	for key, value := range values {
		pairs = append(pairs, key+" "+base64.StdEncoding.EncodeToString([]byte(value)))
	}
	return strings.Join(pairs, ",")
}

// A part cut off by the network keeps what arrived; the upload resumes
// from there and the library stores exactly the bytes that were sent.
func TestResumableUploadOverTusSurvivesACutConnection(t *testing.T) {
	handler, _ := newAPI(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r.WithContext(photosapi.WithPrincipal(r.Context(), alice)))
	}))
	t.Cleanup(server.Close)
	private, _ := librariesOf(client{t: t, handler: handler, as: alice})
	// A PNG with trailing bytes still decodes.
	content := append(pngBytes(t, 0x7f), bytes.Repeat([]byte{0x5a}, 600_000)...)
	send := func(method, path string, header map[string]string, body []byte) *http.Response {
		t.Helper()
		request, _ := http.NewRequest(method, server.URL+path, bytes.NewReader(body))
		request.Header.Set("Tus-Resumable", "1.0.0")
		for key, value := range header {
			request.Header.Set(key, value)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		t.Cleanup(func() { _ = response.Body.Close() })
		return response
	}

	created := send(http.MethodPost, photosapi.UploadsPath, map[string]string{
		"Upload-Length": strconv.Itoa(len(content)),
		"Upload-Metadata": tusMetadata(map[string]string{
			"filename": "cut.png", "libraryId": private.ID, "lastModified": "1764565200123",
		}),
	}, nil)
	location := created.Header.Get("Location")
	// The photo service sits behind a socket proxy: the address is a path.
	if created.StatusCode != http.StatusCreated || !strings.HasPrefix(location, photosapi.UploadsPath+"/") {
		t.Fatalf("create = %d, Location %q", created.StatusCode, location)
	}

	// Send the first half of a part declared whole, then drop the connection.
	connection, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	half := len(content) / 2
	_, _ = fmt.Fprintf(connection, "PATCH %s HTTP/1.1\r\nHost: nas\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: 0\r\n"+
		"Content-Type: application/offset+octet-stream\r\nContent-Length: %d\r\n\r\n", location, len(content))
	_, _ = connection.Write(content[:half])
	time.Sleep(100 * time.Millisecond)
	_ = connection.Close()

	var offset int
	for deadline := time.Now().Add(5 * time.Second); ; {
		head := send(http.MethodHead, location, nil, nil)
		offset, _ = strconv.Atoi(head.Header.Get("Upload-Offset"))
		if head.StatusCode == http.StatusOK && offset == half {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("HEAD after the cut = %d, offset %d, want %d", head.StatusCode, offset, half)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if rest := send(http.MethodPatch, location, map[string]string{
		"Upload-Offset": strconv.Itoa(offset), "Content-Type": "application/offset+octet-stream",
	}, content[offset:]); rest.StatusCode != http.StatusNoContent {
		body, _ := io.ReadAll(rest.Body)
		t.Fatalf("resume = %d: %s", rest.StatusCode, body)
	}

	var status photos.UploadStatus
	for deadline := time.Now().Add(5 * time.Second); status.State != photos.UploadDone; {
		response := send(http.MethodGet, location, nil, nil)
		if err := json.NewDecoder(response.Body).Decode(&status); err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d, %v", location, response.StatusCode, err)
		}
		if status.State == photos.UploadFailed || time.Now().After(deadline) {
			t.Fatalf("upload status %+v", status)
		}
		time.Sleep(20 * time.Millisecond)
	}
	original := send(http.MethodGet, photosapi.PathPrefix+"/assets/"+status.AssetID+"/original", nil, nil)
	stored, _ := io.ReadAll(original.Body)
	if sha256.Sum256(stored) != sha256.Sum256(content) {
		t.Fatalf("stored original (%d bytes) differs from the %d sent", len(stored), len(content))
	}

	// The batch finds the upload by name, size and modification time,
	// preserving duplicates and positions that did not match.
	var matches struct {
		Items []struct {
			AssetID string `json:"assetId"`
		} `json:"items"`
	}
	c := client{t: t, handler: handler, as: alice}
	c.json(http.MethodPost, photosapi.PathPrefix+"/libraries/"+private.ID+"/asset-matches", map[string]any{"files": []map[string]any{
		{"name": "cut.png", "size": len(content), "lastModified": 1764565200123},
		{"name": "cut.png", "size": len(content), "lastModified": 1},
		{"name": "other.png", "size": len(content), "lastModified": 1764565200123},
		{"name": "cut.png", "size": len(content) + 1, "lastModified": 1764565200123},
		{"name": "cut.png", "size": len(content), "lastModified": 1764565200123},
	}}, http.StatusOK, &matches)
	want := []string{status.AssetID, "", "", "", status.AssetID}
	if len(matches.Items) != len(want) {
		t.Fatalf("asset-matches = %+v, want %d items", matches, len(want))
	}
	for i, id := range want {
		if got := matches.Items[i].AssetID; got != id {
			t.Errorf("asset-matches[%d] = %q, want %q", i, got, id)
		}
	}
	c.json(http.MethodPost, photosapi.PathPrefix+"/libraries/"+private.ID+"/asset-matches",
		map[string]any{"files": make([]photos.FileKey, photos.MaxAssetMatches+1)}, http.StatusUnprocessableEntity, nil)

	// Another member cannot see or touch it; the assistant cannot upload.
	bobClient := client{t: t, handler: handler, as: bob}
	if response := bobClient.do(http.MethodGet, location, nil, ""); response.Code != http.StatusNotFound {
		t.Fatalf("bob's GET = %d", response.Code)
	}
	assistant := client{t: t, handler: handler, as: photos.Principal{UserID: alice.UserID, Assistant: true}}
	if response := assistant.do(http.MethodPost, photosapi.UploadsPath, nil, ""); response.Code != http.StatusForbidden {
		t.Fatalf("assistant's POST = %d", response.Code)
	}
}

func TestResumableUploadCreationRefusesWhatCannotFit(t *testing.T) {
	handler, _ := newAPI(t)
	c := client{t: t, handler: handler, as: alice}
	private, _ := librariesOf(c)
	create := func(length int64, metadata map[string]string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, photosapi.UploadsPath, nil)
		request.Header.Set("Tus-Resumable", "1.0.0")
		request.Header.Set("Upload-Length", strconv.FormatInt(length, 10))
		request.Header.Set("Upload-Metadata", tusMetadata(metadata))
		request = request.WithContext(photosapi.WithPrincipal(request.Context(), alice))
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}
	tooLarge := create(photos.DefaultMaxVideoBytes+1, map[string]string{"filename": "a.mp4", "libraryId": private.ID})
	if tooLarge.Code != http.StatusRequestEntityTooLarge || !strings.Contains(tooLarge.Body.String(), `"too_large"`) {
		t.Fatalf("too large = %d %s", tooLarge.Code, tooLarge.Body.String())
	}
	if missing := create(10, map[string]string{"filename": "a.png", "libraryId": "library:none"}); missing.Code != http.StatusNotFound {
		t.Fatalf("unknown library = %d %s", missing.Code, missing.Body.String())
	}
	if c.do(http.MethodGet, photosapi.UploadsPath+"/none", nil, "").Code != http.StatusNotFound {
		t.Fatal("an unknown upload is found")
	}
	// tusd's own refusals answer in the product API's error shape too.
	request := httptest.NewRequest(http.MethodPost, photosapi.UploadsPath, nil)
	request.Header.Set("Tus-Resumable", "1.0.0")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request.WithContext(photosapi.WithPrincipal(request.Context(), alice)))
	var refusal struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &refusal); recorder.Code != http.StatusBadRequest ||
		recorder.Header().Get("Content-Type") != "application/json" || err != nil || refusal.Error.Code != "invalid_upload_length" {
		t.Fatalf("no Upload-Length = %d %q %s", recorder.Code, recorder.Header().Get("Content-Type"), recorder.Body.String())
	}
	request = httptest.NewRequest(http.MethodHead, photosapi.UploadsPath+"/none", nil)
	request.Header.Set("Tus-Resumable", "1.0.0")
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, request.WithContext(photosapi.WithPrincipal(request.Context(), alice)))
	if recorder.Code != http.StatusNotFound || recorder.Body.Len() != 0 {
		t.Fatalf("HEAD of an unknown upload = %d %q", recorder.Code, recorder.Body.String())
	}
}

// A fault reading the store while a client looks up its upload answers as a
// server error, not as an upload that is gone: tus clients start a file over
// on 404. Once the store reads again, the upload resumes under the same ID
// from where it stopped.
func TestAResumableUploadLookupKeepsNotFoundForUploadsThatAreGone(t *testing.T) {
	root := filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	handler := photosapi.New(service, nil)
	private, _ := librariesOf(client{t: t, handler: handler, as: alice})
	send := func(method, path string, header map[string]string, body []byte) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(method, path, bytes.NewReader(body))
		request.Header.Set("Tus-Resumable", "1.0.0")
		for key, value := range header {
			request.Header.Set(key, value)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request.WithContext(photosapi.WithPrincipal(request.Context(), alice)))
		return recorder
	}
	content := pngBytes(t, 0x3c)
	created := send(http.MethodPost, photosapi.UploadsPath, map[string]string{
		"Upload-Length":   strconv.Itoa(len(content)),
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "fault.png", "libraryId": private.ID}),
	}, nil)
	location := created.Header().Get("Location")
	if created.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", created.Code, created.Body.String())
	}
	half := len(content) / 2
	patch := func(offset, end int) *httptest.ResponseRecorder {
		return send(http.MethodPatch, location, map[string]string{
			"Upload-Offset": strconv.Itoa(offset), "Content-Type": "application/offset+octet-stream",
		}, content[offset:end])
	}
	if first := patch(0, half); first.Code != http.StatusNoContent {
		t.Fatalf("first part = %d %s", first.Code, first.Body.String())
	}

	// The part files cannot be read for a while: a file stands where their
	// directory was.
	uploads := filepath.Join(root, "uploads")
	if err := os.Rename(uploads, uploads+".away"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(uploads, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodHead, http.MethodPatch} {
		var response *httptest.ResponseRecorder
		if method == http.MethodHead {
			response = send(http.MethodHead, location, nil, nil)
		} else {
			response = patch(half, len(content))
		}
		if response.Code != http.StatusInternalServerError {
			t.Fatalf("%s during the fault = %d, want 500", method, response.Code)
		}
	}
	if status := (client{t: t, handler: handler, as: alice}).do(http.MethodGet, location, nil, ""); status.Code != http.StatusInternalServerError {
		t.Fatalf("GET during the fault = %d, want 500", status.Code)
	}

	if err := os.Remove(uploads); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(uploads+".away", uploads); err != nil {
		t.Fatal(err)
	}
	head := send(http.MethodHead, location, nil, nil)
	if head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != strconv.Itoa(half) {
		t.Fatalf("HEAD after the fault = %d, offset %q, want %d", head.Code, head.Header().Get("Upload-Offset"), half)
	}
	if rest := patch(half, len(content)); rest.Code != http.StatusNoContent {
		t.Fatalf("rest = %d %s", rest.Code, rest.Body.String())
	}
	var status photos.UploadStatus
	for deadline := time.Now().Add(5 * time.Second); status.State != photos.UploadDone && time.Now().Before(deadline); {
		(client{t: t, handler: handler, as: alice}).json(http.MethodGet, location, nil, http.StatusOK, &status)
		time.Sleep(10 * time.Millisecond)
	}
	if status.State != photos.UploadDone || status.AssetID == "" || photosapi.UploadsPath+"/"+status.ID != location {
		t.Fatalf("status = %+v", status)
	}
	// An upload that is gone, or another member's, is still not found.
	if response := send(http.MethodHead, photosapi.UploadsPath+"/none", nil, nil); response.Code != http.StatusNotFound {
		t.Fatalf("HEAD of an unknown upload = %d", response.Code)
	}
}

// An upload the library no longer has is tusd's own 404, which the browser
// sends again on its own; the photo API's not_found would tell it the
// library is gone, failing every upload bound there. A store that fails
// for a moment is no lost upload.
func TestResumableUploadGoneIsTusNotFound(t *testing.T) {
	handler, service := newAPI(t)
	c := client{t: t, handler: handler, as: alice}
	private, _ := librariesOf(c)
	tus := func(method, path string, header map[string]string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, nil)
		request.Header.Set("Tus-Resumable", "1.0.0")
		for key, value := range header {
			request.Header.Set(key, value)
		}
		request = request.WithContext(photosapi.WithPrincipal(request.Context(), alice))
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}
	open := func() string {
		created := tus(http.MethodPost, photosapi.UploadsPath, map[string]string{
			"Upload-Length":   "10",
			"Upload-Metadata": tusMetadata(map[string]string{"filename": "a.png", "libraryId": private.ID}),
		})
		if created.Code != http.StatusCreated {
			t.Fatalf("create = %d %s", created.Code, created.Body.String())
		}
		return created.Header().Get("Location")
	}

	canceled := open()
	if response := tus(http.MethodDelete, canceled, nil); response.Code != http.StatusNoContent {
		t.Fatalf("cancel = %d %s", response.Code, response.Body.String())
	}
	for _, method := range []string{http.MethodHead, http.MethodPatch} {
		response := tus(method, canceled, map[string]string{
			"Upload-Offset": "0", "Content-Type": "application/offset+octet-stream",
		})
		if response.Code != http.StatusNotFound || strings.Contains(response.Body.String(), `"not_found"`) {
			t.Fatalf("%s of a canceled upload = %d %s, want tusd's own 404", method, response.Code, response.Body.String())
		}
	}

	waiting := open()
	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	if response := tus(http.MethodHead, waiting, nil); response.Code != http.StatusInternalServerError {
		t.Fatalf("HEAD while the store fails = %d %s, want 500", response.Code, response.Body.String())
	}
}
