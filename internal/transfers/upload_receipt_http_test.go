package transfers_test

import (
	"context"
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
			if result.Code != http.StatusInternalServerError || result.Body.Len() != 0 ||
				result.Header().Get("Upload-Offset") != "" || result.Header().Get("Tus-Resumable") != "1.0.0" {
				t.Errorf("temporarily unreadable receipt = %d, headers %v, body %q; want empty tus 500", result.Code, result.Header(), result.Body.String())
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

	// Writes keep their old lookup result. The synthetic fault happens
	// before any chunk or cancellation is run.
	for _, check := range []struct {
		method string
		at     int64
	}{{http.MethodPatch, 1}, {http.MethodPatch, 2}, {http.MethodDelete, 1}} {
		failRead(check.at)
		if result := send(check.method, path, owner); result.Code != http.StatusNotFound ||
			!strings.Contains(result.Body.String(), `"code":"upload_not_found"`) {
			t.Errorf("%s lookup %d = %d %s, want the original 404", check.method, check.at, result.Code, result.Body.String())
		}
	}
	failRead(1)
	if status := send(http.MethodGet, transfersapi.TransfersPath+"/"+id, owner); status.Code != http.StatusInternalServerError ||
		!strings.Contains(status.Body.String(), `"code":"internal_error"`) {
		t.Errorf("ordinary transfer GET = %d %s, want the original internal error", status.Code, status.Body.String())
	}
}
