package transfers_test

import (
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/transfersapi"
)

func TestUploadHeadDistinguishesReceiptReadErrorFromMissing(t *testing.T) {
	const id = "upload:receipt"
	path := transfersapi.UploadsPath + "/" + id
	checkHead := func(t *testing.T, response *httptest.ResponseRecorder) {
		t.Helper()
		request := httptest.NewRequest(http.MethodHead, "http://127.0.0.1:8080"+path, nil)
		request.Header.Set("Tus-Resumable", "1.0.0")
		openapitest.Check(t, request, response)
	}
	owner, other := accounts.User{ID: "fixture:owner"}, accounts.User{ID: "fixture:other"}
	service, failRead := transfers.UploadReceiptFixture(t, owner.ID, id)
	api, err := transfersapi.New(service, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	send := func(method, url string, user accounts.User) *httptest.ResponseRecorder {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		if user.ID != "" {
			ctx = accounts.WithUser(ctx, user)
		}
		r := httptest.NewRequestWithContext(ctx, method, url, nil)
		r.Header.Set("Tus-Resumable", "1.0.0")
		if method == http.MethodPatch {
			r.Header.Set("Content-Type", "application/offset+octet-stream")
			r.Header.Set("Upload-Offset", "6")
		}
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		return w
	}

	for i, stage := range []string{"GetUpload", "GetInfo"} {
		t.Run(stage, func(t *testing.T) {
			failRead(int64(i + 1))
			result := send(http.MethodHead, path, owner)
			if result.Code != http.StatusLocked || result.Body.Len() != 0 ||
				result.Header().Get("Upload-Offset") != "" || result.Header().Get("Tus-Resumable") != "1.0.0" {
				t.Errorf("temporarily unreadable receipt = %d, headers %v, body %q; want empty tus 423", result.Code, result.Header(), result.Body.String())
			}
			checkHead(t, result)
			// The fault was injected only once; ask for the same receipt.
			retry := send(http.MethodHead, path, owner)
			if retry.Code != http.StatusOK || retry.Header().Get("Upload-Length") != "6" ||
				retry.Header().Get("Upload-Offset") != "6" || retry.Header().Get("Cache-Control") != "no-store" || retry.Body.Len() != 0 {
				t.Errorf("same receipt retry = %d, headers %v, body %q; want completed 6/6", retry.Code, retry.Header(), retry.Body.String())
			}
			checkHead(t, retry)
		})
	}

	failRead(0)
	if anonymous := send(http.MethodHead, path, accounts.User{}); anonymous.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated HEAD = %d, want 401", anonymous.Code)
	}
	for _, check := range []struct {
		url  string
		user accounts.User
	}{{path, other}, {transfersapi.UploadsPath + "/unknown", owner}} {
		if missing := send(http.MethodHead, check.url, check.user); missing.Code != http.StatusNotFound {
			t.Errorf("not the caller's or truly missing receipt = %d, want 404", missing.Code)
		}
	}

	// All lookup failures retain the original upload address. The fault occurs
	// before any chunk or cancellation is run.
	for _, check := range []struct {
		method string
		at     int64
	}{{http.MethodPatch, 1}, {http.MethodPatch, 2}, {http.MethodDelete, 1}} {
		failRead(check.at)
		if result := send(check.method, path, owner); result.Code != http.StatusLocked ||
			!strings.Contains(result.Body.String(), `"code":"upload_receipt_pending"`) {
			t.Errorf("%s lookup %d = %d %s, want a temporary 423", check.method, check.at, result.Code, result.Body.String())
		}
	}
	failRead(1)
	if status := send(http.MethodGet, transfersapi.TransfersPath+"/"+id, owner); status.Code != http.StatusInternalServerError ||
		!strings.Contains(status.Body.String(), `"code":"internal_error"`) {
		t.Errorf("ordinary transfer GET = %d %s, want the original internal error", status.Code, status.Body.String())
	}
}

// Creating an empty file also saves it. When nobody knows whether that worked,
// the answer must not be one a browser repeats: it would create a second file.
func TestAnEmptyUploadWithAnUncertainSaveIsNotRetried(t *testing.T) {
	service, owner, spaceID, names := transfers.LostAnswerFixture(t)
	api, err := transfersapi.New(service, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	metadata := func(value string) string { return base64.StdEncoding.EncodeToString([]byte(value)) }
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080"+transfersapi.UploadsPath, nil)
	request.Header.Set("Tus-Resumable", "1.0.0")
	request.Header.Set("X-CSRF-Token", "token")
	request.Header.Set("Upload-Length", "0")
	request.Header.Set("Upload-Metadata", "filename "+metadata("empty.txt")+",conflict "+metadata("rename")+",spaceId "+metadata(spaceID))
	response := httptest.NewRecorder()
	api.ServeHTTP(response, request.WithContext(accounts.WithUser(request.Context(), owner)))
	if response.Code != http.StatusUnprocessableEntity || !strings.Contains(response.Body.String(), `"code":"upload_result_unknown"`) {
		t.Fatalf("creation = %d %s, want 422 upload_result_unknown", response.Code, response.Body.String())
	}
	openapitest.Check(t, request, response)
	if got := names(); len(got) != 1 || got[0] != "empty.txt" {
		t.Fatalf("the space holds %v, want the one file", got)
	}
}
