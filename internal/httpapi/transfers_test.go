package httpapi_test

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/transfersapi"
)

// transferProduct is the product with 传输中心.
type transferProduct struct {
	*contentProduct
	service *transfers.Service
	db      *sql.DB // the service's own database
}

func newTransferProduct(t *testing.T) *transferProduct {
	t.Helper()
	f := &transferProduct{}
	f.contentProduct = newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		path := filepath.Join(p.dir, "transfers.db")
		var err error
		if f.service, err = transfers.Open(path, p.files, p.accounts, transfers.Options{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.service.Close() })
		if to.Transfers, err = transfersapi.New(f.service, to.Logger); err != nil {
			t.Fatal(err)
		}
		if f.db, err = sqlitedb.Open(path, sqlitedb.Options{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.db.Close() })
	})
	return f
}

// upload starts alice's upload of length bytes into the shared space.
func (f *transferProduct) upload(length int, metadata map[string]string) *httptest.ResponseRecorder {
	all := map[string]string{"spaceId": f.shared.ID}
	maps.Copy(all, metadata)
	return tusCreate(f.alice, transfersapi.UploadsPath, length, all)
}

func (f *transferProduct) list(t *testing.T, client contentClient) []transfers.Transfer {
	t.Helper()
	var listed struct {
		Items []transfers.Transfer `json:"items"`
	}
	decode(t, client.do(http.MethodGet, transfersapi.TransfersPath, "", nil, http.StatusOK).Body, &listed)
	return listed.Items
}

func (f *transferProduct) exec(t *testing.T, statement string, args ...any) {
	t.Helper()
	if _, err := f.db.ExecContext(t.Context(), statement, args...); err != nil {
		t.Fatal(err)
	}
}

// tus sends a tus 1.0 request.
func tus(client contentClient, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	all := map[string]string{"Tus-Resumable": "1.0.0"}
	maps.Copy(all, headers)
	return client.send(method, path, body, all)
}

func tusCreate(client contentClient, path string, length int, metadata map[string]string) *httptest.ResponseRecorder {
	var pairs []string
	for key, value := range metadata {
		pairs = append(pairs, key+" "+base64.StdEncoding.EncodeToString([]byte(value)))
	}
	return tus(client, http.MethodPost, path, "", map[string]string{
		"Upload-Length": strconv.Itoa(length), "Upload-Metadata": strings.Join(pairs, ","),
	})
}

func tusPart(client contentClient, path string, offset int, body string) *httptest.ResponseRecorder {
	return tus(client, http.MethodPatch, path, body, map[string]string{
		"Upload-Offset": strconv.Itoa(offset), "Content-Type": "application/offset+octet-stream",
	})
}

// tusCreated is the path of a created upload, and its ID.
func tusCreated(t *testing.T, created *httptest.ResponseRecorder) (path, id string) {
	t.Helper()
	location, err := url.Parse(created.Header().Get("Location"))
	if err != nil || created.Code != http.StatusCreated {
		t.Fatalf("create upload = %d %s, %v", created.Code, created.Body, err)
	}
	return location.Path, location.Path[strings.LastIndexByte(location.Path, '/')+1:]
}

func TestAnUploadIsResumedSavedAndListed(t *testing.T) {
	f := newTransferProduct(t)
	metadata := func(change map[string]string) map[string]string {
		all := map[string]string{"filename": "a.jpg", "relativePath": "照片/2026", "batch": "b1", "lastModified": "1760000000000"}
		maps.Copy(all, change)
		return all
	}
	path, id := tusCreated(t, f.upload(6, metadata(nil)))
	if first := tusPart(f.alice, path, 0, "abc"); first.Code != http.StatusNoContent || first.Header().Get("Upload-Offset") != "3" {
		t.Fatalf("first part = %d %v %s", first.Code, first.Header(), first.Body)
	}
	if other := tus(f.owner, http.MethodHead, path, "", nil); other.Code != http.StatusNotFound {
		t.Fatalf("another account found the upload: %d", other.Code)
	}
	if head := tus(f.alice, http.MethodHead, path, "", nil); head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != "3" || head.Header().Get("Upload-Length") != "6" {
		t.Fatalf("HEAD to resume = %d %v", head.Code, head.Header())
	}
	if last := tusPart(f.alice, path, 3, "def"); last.Code != http.StatusNoContent {
		t.Fatalf("last part = %d %s", last.Code, last.Body)
	}
	// A browser that missed the final answer sees the upload complete.
	if head := tus(f.alice, http.MethodHead, path, "", nil); head.Header().Get("Upload-Offset") != "6" {
		t.Fatalf("HEAD after the last part = %d %v", head.Code, head.Header())
	}
	saved := filepath.Join(f.volume, "spaces", "shared", "照片", "2026", "a.jpg")
	content, err := os.ReadFile(saved)
	if err != nil || string(content) != "abcdef" {
		t.Fatalf("saved file = %q, %v", content, err)
	}
	if info, err := os.Stat(saved); err != nil || info.ModTime().UnixMilli() != 1760000000000 {
		t.Fatalf("saved file = %+v, %v; want the time the browser gave", info, err)
	}

	for name, c := range map[string]struct {
		change map[string]string
		status int
		code   string
	}{
		"a name that is taken":                {nil, http.StatusConflict, "name_conflict"},
		"a folder whose name is a file's":     {map[string]string{"relativePath": "照片/2026/a.jpg"}, http.StatusConflict, "folder_blocked"},
		"a name that leads out of the folder": {map[string]string{"filename": "../escape"}, http.StatusUnprocessableEntity, "validation_failed"},
	} {
		if answer := f.upload(1, metadata(c.change)); answer.Code != c.status || answerCode(answer) != c.code {
			t.Errorf("%s = %d %s, want %d %s", name, answer.Code, answer.Body, c.status, c.code)
		}
	}

	// The one upload is on alice's list alone.
	listed := f.list(t, f.alice)
	if len(listed) != 1 || listed[0].EntryID == "" || listed[0].FinishedAt == nil || len(listed[0].Location.Folders) != 2 {
		t.Fatalf("transfers = %+v", listed)
	}
	got := listed[0]
	want := transfers.Transfer{
		ID: id, Direction: transfers.Upload, Kind: transfers.KindFile, Name: "a.jpg", State: transfers.StateCompleted,
		Location: transfers.Location{SpaceID: f.shared.ID, SpaceKind: accounts.SpaceKindShared, Folders: []files.Folder{
			{ID: got.Location.Folders[0].ID, Name: "照片"}, {ID: got.Location.Folders[1].ID, Name: "2026"}}},
		TotalBytes: 6, TransferredBytes: 6, Batch: "b1", RelativePath: "照片/2026", LastModified: 1760000000000,
		EntryID: got.EntryID, CreatedAt: got.CreatedAt, UpdatedAt: got.UpdatedAt, FinishedAt: got.FinishedAt,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("transfer = %+v, want %+v", got, want)
	}
	if others := f.list(t, f.owner); len(others) != 0 {
		t.Fatalf("another account lists %+v", others)
	}

	// An empty file is saved as soon as it is created, here beside the one of its name.
	tusCreated(t, f.upload(0, metadata(map[string]string{"conflict": "rename"})))
	if entries, err := os.ReadDir(filepath.Dir(saved)); err != nil || len(entries) != 2 {
		t.Fatalf("the folder holds %v, %v; want both files", entries, err)
	}
}

func TestAnUploadIsPausedAndCanceledFromAnyBrowser(t *testing.T) {
	f := newTransferProduct(t)
	path, id := tusCreated(t, f.upload(10, map[string]string{"filename": "big.iso"}))
	item := transfersapi.TransfersPath + "/" + id
	var upload transfers.Transfer
	decode(t, f.alice.do(http.MethodPost, item+"/pause", "", nil, http.StatusOK).Body, &upload)
	if upload.ID != id || upload.State != transfers.StatePaused {
		t.Fatalf("paused upload = %+v", upload)
	}
	f.alice.refused(http.MethodDelete, item, "", http.StatusConflict, "transfer_state")
	f.owner.refused(http.MethodPost, item+"/cancel", "", http.StatusNotFound, "not_found")
	decode(t, f.alice.do(http.MethodPost, item+"/cancel", "", nil, http.StatusOK).Body, &upload)
	if upload.ID != id || upload.State != transfers.StateCanceled {
		t.Fatalf("canceled upload = %+v", upload)
	}

	// The browser that holds the upload learns how it ended. Only of a lost
	// one does it hear 404, and starts again from the beginning.
	for _, c := range []struct {
		state, reason string
		status        int
		told          string
	}{
		{"canceled", "", http.StatusLocked, "canceled"}, // as the cancel left it
		{"failed", "", http.StatusLocked, "failed"},
		{"failed", "upload_result_unknown", http.StatusLocked, "unknown"},
		{"failed", "service_restarted", http.StatusNotFound, "lost"},
		{"failed", "expired", http.StatusNotFound, "lost"},
	} {
		if c.state != "canceled" {
			f.exec(t, "UPDATE transfers SET state = ?, error_code = ? WHERE id = ?", c.state, c.reason, id)
		}
		head := tus(f.alice, http.MethodHead, path, "", nil)
		if head.Code != c.status || head.Header().Get("Upload-Receipt-State") != c.told || head.Header().Get("Upload-Offset") != "" || head.Body.Len() != 0 {
			t.Errorf("HEAD of an upload %s %s = %d %v %q, want %d %s", c.state, c.reason, head.Code, head.Header(), head.Body, c.status, c.told)
		}
	}
	if unknown := tus(f.alice, http.MethodHead, transfersapi.UploadsPath+"/unknown", "", nil); unknown.Code != http.StatusNotFound || unknown.Header().Get("Upload-Receipt-State") != "" {
		t.Errorf("HEAD of an unknown upload = %d %v", unknown.Code, unknown.Header())
	}

	f.alice.do(http.MethodDelete, transfersapi.TransfersPath, "", nil, http.StatusNoContent)
	if listed := f.list(t, f.alice); len(listed) != 0 {
		t.Fatalf("transfers after clearing = %+v", listed)
	}
}

// Every byte arrived and the file is saved, but not the record of it: no
// answer may say the upload is complete, nor that it can be sent again.
func TestAnUploadWithoutItsReceiptIsNotReportedAsSaved(t *testing.T) {
	// The browser's replay test (web/src/transfers/replay.test.ts) reads the
	// same answer, byte for byte.
	raw, err := os.ReadFile("testdata/tus-empty-creation-pending.json")
	if err != nil {
		t.Fatal(err)
	}
	var pending struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
	}
	if err := json.Unmarshal(raw, &pending); err != nil {
		t.Fatal(err)
	}
	f := newTransferProduct(t)
	path, id := tusCreated(t, f.upload(5, map[string]string{"filename": "hello.txt"}))
	f.exec(t, `CREATE TRIGGER refuse BEFORE UPDATE ON transfers WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'refused'); END`)

	if last := tusPart(f.alice, path, 0, "hello"); last.Code != http.StatusLocked || answerCode(last) != "upload_receipt_pending" {
		t.Fatalf("last part = %d %s", last.Code, last.Body)
	}
	f.alice.refused(http.MethodGet, transfersapi.TransfersPath+"/"+id, "", http.StatusLocked, "upload_receipt_pending")

	// An empty file is saved by its creation. The browser gets no address
	// with the refusal, so it cannot take the upload for one to resume.
	created := f.upload(0, map[string]string{"filename": "empty.txt", "conflict": "rename"})
	if created.Code != pending.Status || created.Body.String() != pending.Body || created.Header().Values("Location") != nil {
		t.Fatalf("creation of an empty file = %d %v %s, want %+v without a Location", created.Code, created.Header(), created.Body, pending)
	}
	for name, want := range pending.Headers {
		if got := created.Header().Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	paths := map[string]string{"hello.txt": path}
	for _, upload := range f.list(t, f.alice) {
		if upload.State == transfers.StateCompleted || upload.FinishedAt != nil || upload.EntryID != "" {
			t.Errorf("listed before its receipt: %+v", upload)
		}
		paths[upload.Name] = transfersapi.UploadsPath + "/" + upload.ID
	}
	for name, path := range paths {
		head := tus(f.alice, http.MethodHead, path, "", nil)
		if head.Code != http.StatusLocked || head.Header().Get("Upload-Offset") != "" || head.Header().Get("Upload-Receipt-State") != "" || head.Body.Len() != 0 {
			t.Errorf("HEAD of %s before its receipt = %d %v %q", name, head.Code, head.Header(), head.Body)
		}
	}

	// The last flush of a stopping service writes the receipts, and no file again.
	f.exec(t, "DROP TRIGGER refuse")
	stopped, stop := context.WithCancel(t.Context())
	stop()
	f.service.Run(stopped)
	listed := f.list(t, f.alice)
	if saved, err := f.files.List(t.Context(), f.aliceUser, f.shared.ID, ""); err != nil || len(saved) != 2 || len(listed) != 2 {
		t.Fatalf("saved files = %+v, %v, transfers = %+v; want two of each", saved, err, listed)
	}
	for _, upload := range listed {
		length := strconv.FormatInt(upload.TotalBytes, 10)
		head := tus(f.alice, http.MethodHead, paths[upload.Name], "", nil)
		if upload.State != transfers.StateCompleted || upload.EntryID == "" || head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != length || head.Header().Get("Upload-Length") != length {
			t.Errorf("upload = %+v, HEAD = %d %v; want it complete", upload, head.Code, head.Header())
		}
	}
	if ended := tus(f.alice, http.MethodDelete, path, "", nil); ended.Code != http.StatusLocked {
		t.Errorf("DELETE of a completed upload = %d, want 423", ended.Code)
	}
}

func TestADownloadIsFollowed(t *testing.T) {
	f := newTransferProduct(t)
	entry, err := f.files.Upload(t.Context(), f.ownerUser, f.shared.ID, "", "片段.mp4", strings.NewReader("0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	const downloads = transfersapi.TransfersPath + "/downloads"
	f.alice.refused(http.MethodPost, downloads, `{"entryIds":[]}`, http.StatusUnprocessableEntity, "validation_failed")
	var download transfers.Transfer
	decode(t, f.alice.do(http.MethodPost, downloads, `{"entryIds":["`+entry.ID+`"]}`, nil, http.StatusCreated).Body, &download)
	if download.ContentURL == "" || download.State != transfers.StatePending || download.Name != "片段.mp4" || download.TotalBytes != 10 {
		t.Fatalf("download = %+v", download)
	}
	f.owner.refused(http.MethodGet, download.ContentURL, "", http.StatusNotFound, "not_found")
	content := f.alice.do(http.MethodGet, download.ContentURL, "", nil, http.StatusOK)
	if content.Body.String() != "0123456789" || !strings.HasPrefix(content.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("content = %q %v", content.Body, content.Header())
	}
	decode(t, f.alice.do(http.MethodGet, transfersapi.TransfersPath+"/"+download.ID, "", nil, http.StatusOK).Body, &download)
	if download.State != transfers.StateCompleted {
		t.Fatalf("download after its content = %+v", download)
	}
}
