package httpapi_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

func TestBackupCenterRestoresAnExternallyMovedFileToItsOriginalPath(t *testing.T) {
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	accountService := accounts.NewService(accountStore, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	fileStore, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fileStore.Close() })
	volume := filepath.Join(t.TempDir(), "volume")
	fileService := files.NewLocalService(fileStore, volume, accountService, files.Options{
		DisableCapacityReserve: true, AllowUnverifiedVolume: true,
	})
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accountService, Files: fileService, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	admin := &apiClient{t: t, handler: handler}
	admin.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{
		"username": "owner", "password": "correct horse battery staple",
	}, http.StatusCreated, nil)
	var spaces struct {
		Items []accounts.Space `json:"items"`
	}
	admin.call(http.MethodGet, "/api/v1/spaces", nil, http.StatusOK, &spaces)
	var sharedID string
	for _, space := range spaces.Items {
		if space.Kind == accounts.SpaceKindShared {
			sharedID = space.ID
		}
	}
	if sharedID == "" {
		t.Fatal("no shared space")
	}
	spacePath := "/api/v1/spaces/" + sharedID
	var originalFolder, movedFolder files.Entry
	admin.call(http.MethodPost, spacePath+"/directories", map[string]string{"name": "Original"}, http.StatusCreated, &originalFolder)
	admin.call(http.MethodPost, spacePath+"/directories", map[string]string{"name": "Moved"}, http.StatusCreated, &movedFolder)
	const name = "record.bin"
	const snapshotBytes, movedBytes = "\x00old\xff\n", "\x00new\xfe\n"
	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	if err := writer.WriteField("parentId", originalFolder.ID); err != nil {
		t.Fatal(err)
	}
	part, err := writer.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(part, snapshotBytes); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	upload := httptest.NewRequest(http.MethodPost, spacePath+"/uploads", &form)
	upload.AddCookie(admin.cookie)
	upload.Header.Set("Content-Type", writer.FormDataContentType())
	upload.Header.Set("X-CSRF-Token", admin.csrf)
	written := httptest.NewRecorder()
	handler.ServeHTTP(written, upload)
	var uploaded files.Entry
	if err := json.Unmarshal(written.Body.Bytes(), &uploaded); written.Code != http.StatusCreated || err != nil || uploaded.ParentID != originalFolder.ID {
		t.Fatalf("upload: status=%d entry=%+v err=%v body=%s", written.Code, uploaded, err, written.Body.String())
	}

	root := filepath.Join(volume, "spaces", "shared")
	originalPath := filepath.Join(root, originalFolder.Name, name)
	movedPath := filepath.Join(root, movedFolder.Name, name)
	snapshotTime := time.Date(2026, 10, 12, 9, 30, 0, 0, time.UTC)
	if err := os.Chtimes(originalPath, snapshotTime, snapshotTime); err != nil {
		t.Fatal(err)
	}
	var snapshot files.Snapshot
	admin.call(http.MethodPost, spacePath+"/snapshots", map[string]string{"name": "before move"}, http.StatusCreated, &snapshot)

	readRemoved := func() []files.RemovedEntry {
		t.Helper()
		var result struct {
			Items     []files.RemovedEntry `json:"items"`
			Truncated bool                 `json:"truncated"`
		}
		admin.call(http.MethodGet, spacePath+"/removed-entries", nil, http.StatusOK, &result)
		if result.Truncated {
			t.Fatal("a single-file fixture should not truncate")
		}
		return result.Items
	}
	if before := readRemoved(); len(before) != 0 {
		t.Fatalf("before moving: removed entries = %+v", before)
	}
	// Simulate an external writer in the disposable volume, not a product move.
	if err := os.Rename(originalPath, movedPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(movedPath, []byte(movedBytes), 0o600); err != nil {
		t.Fatal(err)
	}
	movedTime := snapshotTime.Add(time.Minute)
	if err := os.Chtimes(movedPath, movedTime, movedTime); err != nil {
		t.Fatal(err)
	}
	// The results page must reconcile by itself; listing a folder first would
	// let another endpoint update the catalog and hide a regression here.
	removed := readRemoved()
	if len(removed) != 1 {
		t.Fatalf("after moving: removed entries = %+v, want exactly the original path", removed)
	}
	old := removed[0]
	if old.Path != "Original/"+name || old.Kind != files.EntryKindFile || old.InTrash ||
		old.SnapshotID != snapshot.ID || old.SnapshotName != snapshot.Name || old.EntryID == "" ||
		old.SizeBytes != int64(len(snapshotBytes)) || !old.ModifiedAt.Equal(snapshotTime) {
		t.Fatalf("external move receipt = %+v", old)
	}
	var restored files.Entry
	admin.call(http.MethodPost, "/api/v1/snapshots/"+old.SnapshotID+"/entries/"+old.EntryID+"/restore",
		map[string]string{"parentId": originalFolder.ID, "name": old.Name}, http.StatusCreated, &restored)

	readLive := func(folder files.Entry, wantBytes string, wantTime time.Time) string {
		t.Helper()
		var entries struct {
			Items []files.Entry `json:"items"`
		}
		admin.call(http.MethodGet, spacePath+"/entries?parentId="+url.QueryEscape(folder.ID), nil, http.StatusOK, &entries)
		if len(entries.Items) != 1 || entries.Items[0].Name != name || entries.Items[0].ParentID != folder.ID {
			t.Fatalf("%s: live entries = %+v", folder.Name, entries)
		}
		id := entries.Items[0].ID
		get := httptest.NewRequest(http.MethodGet, "/api/v1/files/"+id+"/content", nil)
		get.AddCookie(admin.cookie)
		content := httptest.NewRecorder()
		handler.ServeHTTP(content, get)
		if content.Code != http.StatusOK || content.Body.String() != wantBytes ||
			content.Header().Get("Last-Modified") != wantTime.Format(http.TimeFormat) {
			t.Fatalf("%s: live content status=%d bytes=%q modified=%q", folder.Name,
				content.Code, content.Body.String(), content.Header().Get("Last-Modified"))
		}
		return id
	}
	if originalID, movedID := readLive(originalFolder, snapshotBytes, snapshotTime), readLive(movedFolder, movedBytes, movedTime); originalID != restored.ID || originalID == movedID || movedID != uploaded.ID {
		t.Fatalf("live original, receipt, moved and uploaded IDs = %q, %q, %q, %q", originalID, restored.ID, movedID, uploaded.ID)
	}
	if after := readRemoved(); len(after) != 0 {
		t.Fatalf("after restore: removed entries = %+v", after)
	}
}
