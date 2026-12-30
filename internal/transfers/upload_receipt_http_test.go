package transfers_test

import (
	"encoding/base64"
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

// request sends a request of the owner's to the transfer API and checks the
// answer against its contract.
func request(t *testing.T, f transfers.HTTPFixture, method, path string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	api, err := transfersapi.New(f.Service, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(method, "http://127.0.0.1:8080"+path, strings.NewReader("more"))
	r.Header.Set("Tus-Resumable", "1.0.0")
	r.Header.Set("X-CSRF-Token", "token")
	for name, value := range header {
		r.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	api.ServeHTTP(w, r.WithContext(accounts.WithUser(r.Context(), f.Owner)))
	openapitest.Check(t, r, w)
	return w
}

// A receipt that cannot be read is not one that is missing: on a 404 the
// browser would send the file again.
func TestAnUnreadableReceiptIsNotMissing(t *testing.T) {
	f := transfers.NewHTTPFixture(t)
	path := transfersapi.UploadsPath + "/" + f.SavedID
	part := map[string]string{"Upload-Offset": "6", "Content-Type": "application/offset+octet-stream"}
	f.Execute("ALTER TABLE transfers RENAME TO hidden")
	for _, test := range []struct {
		method, path string
		header       map[string]string
		status       int
		body         string
	}{
		{http.MethodHead, path, nil, http.StatusLocked, ""},
		{http.MethodPatch, path, part, http.StatusLocked, `"code":"upload_receipt_pending"`},
		{http.MethodDelete, path, nil, http.StatusLocked, `"code":"upload_receipt_pending"`},
		{http.MethodGet, transfersapi.TransfersPath + "/" + f.SavedID, nil, http.StatusInternalServerError, `"code":"internal_error"`},
	} {
		got := request(t, f, test.method, test.path, test.header)
		if got.Code != test.status || !strings.Contains(got.Body.String(), test.body) ||
			(got.Body.Len() == 0) != (test.body == "") || got.Header().Get("Upload-Offset") != "" {
			t.Errorf("%s %s = %d %v %s, want %d %s", test.method, test.path, got.Code, got.Header(), got.Body, test.status, test.body)
		}
	}
	f.Execute("ALTER TABLE hidden RENAME TO transfers")
	got := request(t, f, http.MethodHead, path, nil)
	if got.Code != http.StatusOK || got.Header().Get("Upload-Offset") != "6" || got.Header().Get("Upload-Length") != "6" {
		t.Fatalf("HEAD once it can be read = %d %v", got.Code, got.Header())
	}
}

// Creating an empty file also saves it. When nobody knows whether that worked,
// the answer must not be one a browser repeats: it would create a second file.
func TestAnEmptyUploadWithAnUncertainSaveIsNotRetried(t *testing.T) {
	f := transfers.NewHTTPFixture(t)
	f.LoseAnswers()
	metadata := func(value string) string { return base64.StdEncoding.EncodeToString([]byte(value)) }
	got := request(t, f, http.MethodPost, transfersapi.UploadsPath, map[string]string{
		"Upload-Length":   "0",
		"Upload-Metadata": "filename " + metadata("empty.txt") + ",conflict " + metadata("rename") + ",spaceId " + metadata(f.SpaceID),
	})
	if got.Code != http.StatusUnprocessableEntity || !strings.Contains(got.Body.String(), `"code":"upload_result_unknown"`) {
		t.Fatalf("creation = %d %s, want 422 upload_result_unknown", got.Code, got.Body)
	}
	f.WantFolder(map[string]string{"a.txt": "abcdef", "empty.txt": ""})
}
