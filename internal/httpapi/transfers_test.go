package httpapi_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/transfersapi"
)

type transferFixture struct {
	handler http.Handler
	service *transfers.Service
	path    string
	files   *files.Service
	shared  accounts.Space
	owner   signedIn
	member  signedIn
}

func newTransferFixture(t *testing.T) *transferFixture {
	t.Helper()
	ctx := context.Background()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	accountService := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	admin, err := accountService.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := accountService.CreateMember(ctx, admin, "member", "member horse battery staple"); err != nil {
		t.Fatal(err)
	}
	fileStore, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fileStore.Close() })
	fileService := files.NewLocalService(fileStore, filepath.Join(t.TempDir(), "volume"), accountService, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	transferPath := filepath.Join(t.TempDir(), "transfers.db")
	service, err := transfers.Open(transferPath, fileService, accountService, transfers.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	api, err := transfersapi.New(service, nil)
	if err != nil {
		t.Fatal(err)
	}
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: accountService, Files: fileService,
		Transfers: api, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	spaces, err := accountService.ListSpaces(ctx, admin)
	if err != nil {
		t.Fatal(err)
	}
	f := &transferFixture{handler: handler, service: service, path: transferPath, files: fileService}
	for _, space := range spaces {
		if space.Kind == accounts.SpaceKindShared {
			f.shared = space
		}
	}
	f.owner = signIn(t, handler, "owner", "correct horse battery staple")
	f.member = signIn(t, handler, "member", "member horse battery staple")
	return f
}

// tus sends a tus 1.0 request as a signed-in account.
func tus(account signedIn, method, path string, headers map[string]string, body string, csrf bool) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.AddCookie(account.cookie)
	request.Header.Set("Tus-Resumable", "1.0.0")
	if csrf {
		request.Header.Set("X-CSRF-Token", account.csrf)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	account.handler.ServeHTTP(recorder, request)
	return recorder
}

func tusMetadata(values map[string]string) string {
	var pairs []string
	for key, value := range values {
		pairs = append(pairs, key+" "+base64.StdEncoding.EncodeToString([]byte(value)))
	}
	return strings.Join(pairs, ",")
}

func errorCode(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body %q: %v", recorder.Body.String(), err)
	}
	return body.Error.Code
}

func TestUploadsResumeOverTusAndShowInTheTransferList(t *testing.T) {
	f := newTransferFixture(t)
	create := func(account signedIn, name string, length int, csrf bool) *httptest.ResponseRecorder {
		return tus(account, http.MethodPost, "/api/v1/uploads", map[string]string{
			"Upload-Length":   strconv.Itoa(length),
			"Upload-Metadata": tusMetadata(map[string]string{"filename": name, "spaceId": f.shared.ID, "relativePath": "照片/2026", "batch": "b1", "lastModified": "1760000000000"}),
		}, "", csrf)
	}
	if forged := create(f.member, "a.jpg", 6, false); !refusedForCSRF(forged) {
		t.Fatalf("upload without CSRF = %d", forged.Code)
	}
	anonymous := httptest.NewRecorder()
	f.handler.ServeHTTP(anonymous, httptest.NewRequest(http.MethodPost, "/api/v1/uploads", nil))
	if anonymous.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous upload = %d", anonymous.Code)
	}
	created := create(f.member, "a.jpg", 6, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create upload = %d %s", created.Code, created.Body.String())
	}
	location := created.Header().Get("Location")
	path := location[strings.Index(location, "/api/v1/uploads/"):]
	id := path[len("/api/v1/uploads/"):]

	patch := func(account signedIn, offset int, body string) *httptest.ResponseRecorder {
		return tus(account, http.MethodPatch, path, map[string]string{"Upload-Offset": strconv.Itoa(offset), "Content-Type": "application/offset+octet-stream"}, body, true)
	}
	if first := patch(f.member, 0, "abc"); first.Code != http.StatusNoContent || first.Header().Get("Upload-Offset") != "3" {
		t.Fatalf("first part = %d offset %s %s", first.Code, first.Header().Get("Upload-Offset"), first.Body.String())
	}
	if other := tus(f.owner, http.MethodHead, path, nil, "", false); other.Code != http.StatusNotFound {
		t.Fatalf("another account found the upload: %d", other.Code)
	}
	if head := tus(f.member, http.MethodHead, path, nil, "", false); head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != "3" || head.Header().Get("Upload-Length") != "6" {
		t.Fatalf("resume HEAD = %d offset %s length %s", head.Code, head.Header().Get("Upload-Offset"), head.Header().Get("Upload-Length"))
	}
	if last := patch(f.member, 3, "def"); last.Code != http.StatusNoContent {
		t.Fatalf("last part = %d %s", last.Code, last.Body.String())
	}
	// A browser that missed the final response sees it complete.
	if head := tus(f.member, http.MethodHead, path, nil, "", false); head.Header().Get("Upload-Offset") != "6" {
		t.Fatalf("HEAD after completion offset = %s", head.Header().Get("Upload-Offset"))
	}

	list := f.member.call(t, http.MethodGet, "/api/v1/transfers", "")
	var listed struct {
		Items []transfers.Transfer `json:"items"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil || len(listed.Items) != 1 {
		t.Fatalf("transfer list = %s, %v", list.Body.String(), err)
	}
	upload := listed.Items[0]
	if upload.ID != id || upload.State != transfers.StateCompleted || upload.RelativePath != "照片/2026" || upload.Batch != "b1" ||
		len(upload.Location.Folders) != 2 || upload.Location.Folders[1].Name != "2026" {
		t.Fatalf("listed upload = %#v", upload)
	}
	if others := f.owner.call(t, http.MethodGet, "/api/v1/transfers", ""); strings.Contains(others.Body.String(), id) {
		t.Fatalf("another account lists the upload: %s", others.Body.String())
	}

	// Asking first: a taken name is refused before any byte is sent.
	if taken := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "1",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "a.jpg", "spaceId": f.shared.ID, "relativePath": "照片/2026"}),
	}, "", true); taken.Code != http.StatusConflict || errorCode(t, taken) != "name_conflict" {
		t.Fatalf("taken name = %d %s", taken.Code, taken.Body.String())
	}
	// An empty file is saved as soon as it is created.
	if empty := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "0",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "a.jpg", "spaceId": f.shared.ID, "relativePath": "照片/2026", "conflict": "rename"}),
	}, "", true); empty.Code != http.StatusCreated {
		t.Fatalf("empty upload = %d %s", empty.Code, empty.Body.String())
	}
	if invalid := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "1",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "../escape", "spaceId": f.shared.ID}),
	}, "", true); invalid.Code != http.StatusUnprocessableEntity || errorCode(t, invalid) != "validation_failed" {
		t.Fatalf("invalid name = %d %s", invalid.Code, invalid.Body.String())
	}
}

func TestTusHeadWaitsForTheDurableUploadReceipt(t *testing.T) {
	f := newTransferFixture(t)
	create := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "5",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "receipt.txt", "spaceId": f.shared.ID}),
	}, "", true)
	if create.Code != http.StatusCreated {
		t.Fatalf("create upload = %d %s", create.Code, create.Body.String())
	}
	location := create.Header().Get("Location")
	start := strings.Index(location, "/api/v1/uploads/")
	if start < 0 {
		t.Fatalf("unexpected upload Location %q", location)
	}
	path := location[start:]
	id := path[len("/api/v1/uploads/"):]
	db, err := sqlitedb.Open(f.path, sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `
CREATE TRIGGER reject_completed_receipt BEFORE UPDATE ON transfers WHEN NEW.state = 'completed'
BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`); err != nil {
		t.Fatal(err)
	}
	last := tus(f.member, http.MethodPatch, path, map[string]string{
		"Upload-Offset": "0", "Content-Type": "application/offset+octet-stream",
	}, "hello", true)
	if last.Code != http.StatusLocked || errorCode(t, last) != "upload_receipt_pending" {
		t.Fatalf("last part before receipt = %d %s", last.Code, last.Body.String())
	}
	pending := tus(f.member, http.MethodHead, path, nil, "", false)
	if pending.Code != http.StatusLocked || pending.Header().Get("Upload-Offset") != "" {
		t.Fatalf("HEAD before receipt = %d offset %q", pending.Code, pending.Header().Get("Upload-Offset"))
	}
	get := f.member.call(t, http.MethodGet, "/api/v1/transfers/"+id, "")
	if get.Code != http.StatusLocked || errorCode(t, get) != "upload_receipt_pending" {
		t.Fatalf("GET before receipt = %d %s", get.Code, get.Body.String())
	}
	if _, err := db.ExecContext(ctx, "DROP TRIGGER reject_completed_receipt"); err != nil {
		t.Fatal(err)
	}
	// A final service flush retries the receipt only, not the body or rename.
	runCtx, stop := context.WithCancel(ctx)
	stop()
	f.service.Run(runCtx)
	head := tus(f.member, http.MethodHead, path, nil, "", false)
	if head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != "5" || head.Header().Get("Upload-Length") != "5" {
		t.Fatalf("HEAD after receipt = %d offset %q length %q", head.Code, head.Header().Get("Upload-Offset"), head.Header().Get("Upload-Length"))
	}
	if got := tus(f.member, http.MethodDelete, path, nil, "", true); got.Code != http.StatusLocked {
		t.Fatalf("terminating a completed upload = %d, want 423", got.Code)
	}
}

func TestTusHeadDistinguishesTerminalReceiptsFromMissingUploads(t *testing.T) {
	f := newTransferFixture(t)
	create := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "5",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "known.txt", "spaceId": f.shared.ID}),
	}, "", true)
	if create.Code != http.StatusCreated {
		t.Fatalf("create upload = %d %s", create.Code, create.Body.String())
	}
	location := create.Header().Get("Location")
	start := strings.Index(location, "/api/v1/uploads/")
	if start < 0 {
		t.Fatalf("unexpected upload Location %q", location)
	}
	path := location[start:]
	id := path[len("/api/v1/uploads/"):]
	if canceled := f.member.call(t, http.MethodPost, "/api/v1/transfers/"+id+"/cancel", ""); canceled.Code != http.StatusOK {
		t.Fatalf("cancel = %d %s", canceled.Code, canceled.Body.String())
	}
	assertReceipt := func(want string) {
		t.Helper()
		head := tus(f.member, http.MethodHead, path, nil, "", false)
		if head.Code != http.StatusLocked || head.Header().Get("Upload-Receipt-State") != want ||
			head.Header().Get("Upload-Offset") != "" || head.Body.Len() != 0 {
			t.Fatalf("HEAD for %s receipt = %d, headers %v, body %q", want, head.Code, head.Header(), head.Body.String())
		}
	}
	assertReceipt("canceled")

	// Seed the other ordinary terminal state in this disposable database
	// without trying to make a real file rename or catalog operation fail.
	db, err := sqlitedb.Open(f.path, sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.ExecContext(context.Background(), "UPDATE transfers SET state = 'failed' WHERE id = ?", id); err != nil {
		t.Fatal(err)
	}
	assertReceipt("failed")
	if _, err := db.ExecContext(t.Context(), "UPDATE transfers SET error_code = 'upload_result_unknown' WHERE id = ?", id); err != nil {
		t.Fatal(err)
	}
	assertReceipt("unknown")
	for _, reason := range []string{"service_restarted", "expired"} {
		if _, err := db.ExecContext(t.Context(), "UPDATE transfers SET error_code = ? WHERE id = ?", reason, id); err != nil {
			t.Fatal(err)
		}
		if head := tus(f.member, http.MethodHead, path, nil, "", false); head.Code != http.StatusNotFound || head.Header().Get("Upload-Receipt-State") != "lost" {
			t.Errorf("%s HEAD = %d %v, want 404 with explicit lost state", reason, head.Code, head.Header())
		}
	}

	if missing := tus(f.member, http.MethodHead, "/api/v1/uploads/unknown-upload", nil, "", false); missing.Code != http.StatusNotFound {
		t.Fatalf("unknown HEAD = %d", missing.Code)
	}
}

func TestUploadsCanBePausedAndCanceledFromAnyBrowser(t *testing.T) {
	f := newTransferFixture(t)
	created := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "10",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": "big.iso", "spaceId": f.shared.ID}),
	}, "", true)
	location := created.Header().Get("Location")
	id := location[strings.LastIndex(location, "/")+1:]
	if paused := f.member.call(t, http.MethodPost, "/api/v1/transfers/"+id+"/pause", ""); paused.Code != http.StatusOK || !strings.Contains(paused.Body.String(), `"state":"paused"`) {
		t.Fatalf("pause = %d %s", paused.Code, paused.Body.String())
	}
	if running := f.member.call(t, http.MethodDelete, "/api/v1/transfers/"+id, ""); running.Code != http.StatusConflict {
		t.Fatalf("removing an unfinished transfer = %d", running.Code)
	}
	if other := f.owner.call(t, http.MethodPost, "/api/v1/transfers/"+id+"/cancel", ""); other.Code != http.StatusNotFound {
		t.Fatalf("another account canceled the upload: %d", other.Code)
	}
	if canceled := f.member.call(t, http.MethodPost, "/api/v1/transfers/"+id+"/cancel", ""); canceled.Code != http.StatusOK || !strings.Contains(canceled.Body.String(), `"state":"canceled"`) {
		t.Fatalf("cancel = %d %s", canceled.Code, canceled.Body.String())
	}
	if gone := tus(f.member, http.MethodHead, "/api/v1/uploads/"+id, nil, "", false); gone.Code != http.StatusLocked ||
		gone.Header().Get("Upload-Receipt-State") != "canceled" {
		t.Fatalf("canceled upload HEAD = %d", gone.Code)
	}
	if cleared := f.member.call(t, http.MethodDelete, "/api/v1/transfers", ""); cleared.Code != http.StatusNoContent {
		t.Fatalf("clear = %d", cleared.Code)
	}
}

func TestDownloadsAreFollowedThroughTheTransferAPI(t *testing.T) {
	f := newTransferFixture(t)
	owner, err := accountsUser(f, "owner")
	if err != nil {
		t.Fatal(err)
	}
	ctx := accounts.WithSessionToken(context.Background(), f.owner.cookie.Value)
	entry, err := f.files.Upload(ctx, owner, f.shared.ID, "", "片段.mp4", strings.NewReader("0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	if forged := feedbackRequest(f.member, http.MethodPost, "/api/v1/transfers/downloads", "application/json", `{"entryIds":["`+entry.ID+`"]}`, false); !refusedForCSRF(forged) {
		t.Fatalf("download without CSRF = %d", forged.Code)
	}
	created := f.member.call(t, http.MethodPost, "/api/v1/transfers/downloads", `{"entryIds":["`+entry.ID+`"]}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create download = %d %s", created.Code, created.Body.String())
	}
	var download transfers.Transfer
	if err := json.Unmarshal(created.Body.Bytes(), &download); err != nil || download.ContentURL == "" || download.State != transfers.StatePending {
		t.Fatalf("download = %#v, %v", download, err)
	}
	if other := f.owner.call(t, http.MethodGet, download.ContentURL, ""); other.Code != http.StatusNotFound {
		t.Fatalf("another account fetched the download: %d", other.Code)
	}
	content := f.member.call(t, http.MethodGet, download.ContentURL, "")
	if content.Code != http.StatusOK || content.Body.String() != "0123456789" || !strings.HasPrefix(content.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("content = %d %q %s", content.Code, content.Body.String(), content.Header().Get("Content-Disposition"))
	}
	got := f.member.call(t, http.MethodGet, "/api/v1/transfers/"+download.ID, "")
	if !strings.Contains(got.Body.String(), `"state":"completed"`) {
		t.Fatalf("download after content = %s", got.Body.String())
	}
	if missing := f.member.call(t, http.MethodPost, "/api/v1/transfers/downloads", `{"entryIds":[]}`); missing.Code != http.StatusUnprocessableEntity {
		t.Fatalf("empty selection = %d", missing.Code)
	}
}

func accountsUser(f *transferFixture, username string) (accounts.User, error) {
	request := httptest.NewRequest(http.MethodGet, "/api/v1/session", nil)
	account := f.owner
	if username != "owner" {
		account = f.member
	}
	request.AddCookie(account.cookie)
	recorder := httptest.NewRecorder()
	f.handler.ServeHTTP(recorder, request)
	var session struct {
		User accounts.User `json:"user"`
	}
	err := json.Unmarshal(recorder.Body.Bytes(), &session)
	return session.User, err
}

func TestUploadReceiptGateEmptyCreationDoesNotClaimSuccessWithoutReceipt(t *testing.T) {
	// The browser replay test consumes the same response, including its JSON bytes.
	raw, err := os.ReadFile("testdata/tus-empty-creation-pending.json")
	if err != nil {
		t.Fatal(err)
	}
	var response struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
	}
	if err := json.Unmarshal(raw, &response); err != nil {
		t.Fatal(err)
	}

	f := newTransferFixture(t)
	db, err := sqlitedb.Open(f.path, sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `CREATE TRIGGER gate_fail_empty_terminal BEFORE UPDATE OF state ON transfers
		WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'ordinary synthetic empty receipt write failed'); END`); err != nil {
		t.Fatal(err)
	}
	const name = "empty-gate.txt"
	created := tus(f.member, http.MethodPost, "/api/v1/uploads", map[string]string{
		"Upload-Length":   "0",
		"Upload-Metadata": tusMetadata(map[string]string{"filename": name, "spaceId": f.shared.ID, "conflict": "rename"}),
	}, "", true)
	if created.Code != response.Status || created.Body.String() != response.Body {
		t.Fatalf("zero-byte POST with pending receipt = %d %q, want %d %q", created.Code, created.Body.String(), response.Status, response.Body)
	}
	for key, want := range response.Headers {
		if got := created.Header().Get(key); got != want {
			t.Fatalf("zero-byte POST %s = %q, want %q", key, got, want)
		}
	}
	// The early error provides no upload URL, so the browser cannot resume it by ID.
	if location := created.Header().Values("Location"); len(location) != 0 {
		t.Fatalf("unexpected creation URL on the unconfirmed response: %q", location)
	}
	readList := func() transfers.Transfer {
		t.Helper()
		raw := f.member.call(t, http.MethodGet, "/api/v1/transfers", "")
		var listed struct {
			Items []transfers.Transfer `json:"items"`
		}
		if err := json.Unmarshal(raw.Body.Bytes(), &listed); err != nil || raw.Code != http.StatusOK || len(listed.Items) != 1 {
			t.Fatalf("one empty-upload receipt expected: %d, %s, %v", raw.Code, raw.Body.String(), err)
		}
		return listed.Items[0]
	}
	pending := readList()
	if pending.ID == "" || pending.FinishedAt != nil || pending.EntryID != "" {
		t.Fatalf("pending zero receipt projected terminal metadata: %#v", pending)
	}
	owner, err := accountsUser(f, "member")
	if err != nil {
		t.Fatal(err)
	}
	fileCtx := accounts.WithSessionToken(ctx, f.member.cookie.Value)
	readSaved := func(stage string) files.Entry {
		t.Helper()
		entries, err := f.files.List(fileCtx, owner, f.shared.ID, "")
		if err != nil || len(entries) != 1 || entries[0].ID == "" || entries[0].Name != name ||
			entries[0].Kind != files.EntryKindFile || entries[0].SizeBytes != 0 {
			t.Fatalf("%s: want one saved empty file, got %#v, %v", stage, entries, err)
		}
		return entries[0]
	}
	saved := readSaved("before receipt flush")
	content, err := f.files.OpenContent(fileCtx, owner, saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	body, readErr := io.ReadAll(io.LimitReader(content.Reader, 1))
	closeErr := content.Reader.Close()
	if readErr != nil || closeErr != nil || len(body) != 0 {
		t.Fatalf("saved file before receipt flush: read %d bytes, read error %v, close error %v", len(body), readErr, closeErr)
	}

	uploadPath := "/api/v1/uploads/" + pending.ID
	head := tus(f.member, http.MethodHead, uploadPath, nil, "", false)
	if head.Code != http.StatusLocked || head.Body.Len() != 0 || head.Header().Get("Tus-Resumable") != "1.0.0" ||
		len(head.Header().Values("Upload-Offset")) != 0 || len(head.Header().Values("Location")) != 0 ||
		len(head.Header().Values("Upload-Receipt-State")) != 0 {
		t.Fatalf("pending HEAD = %d %v %q, want 423 without a body, offset, URL or terminal state",
			head.Code, head.Header(), head.Body.String())
	}
	if _, err := db.ExecContext(ctx, "DROP TRIGGER gate_fail_empty_terminal"); err != nil {
		t.Fatal(err)
	}
	// The separate service and native known-ID HEAD tests prove a periodic
	// retry. Here the shutdown flush keeps an extra timer out of this test.
	runCtx, stop := context.WithCancel(ctx)
	stop()
	f.service.Run(runCtx)
	final := readList()
	if final.ID != pending.ID || final.State != transfers.StateCompleted ||
		final.EntryID != saved.ID || final.FinishedAt == nil || final.TotalBytes != 0 || final.TransferredBytes != 0 {
		t.Fatalf("durable zero-byte receipt: %#v, saved file ID %q", final, saved.ID)
	}
	head = tus(f.member, http.MethodHead, uploadPath, nil, "", false)
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Upload-Offset") != "0" ||
		head.Header().Get("Upload-Length") != "0" {
		t.Fatalf("completed HEAD = %d %v %q, want 200 with zero offset and length", head.Code, head.Header(), head.Body.String())
	}
	if entry := readSaved("after receipt flush"); entry.ID != saved.ID {
		t.Fatalf("receipt flush changed the saved file ID: %q to %q", saved.ID, entry.ID)
	}
}
