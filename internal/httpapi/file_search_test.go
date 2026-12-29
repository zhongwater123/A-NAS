package httpapi_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

func TestFileSearchAPIFindsNamesInTheSpacesTheCallerSees(t *testing.T) {
	ctx := context.Background()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	accountService := accounts.NewService(store, apiCredentials{}, accounts.Options{})
	fileStore, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fileStore.Close() })
	fileService := files.NewLocalService(fileStore, filepath.Join(t.TempDir(), "volume"), accountService, files.Options{
		DisableCapacityReserve: true, AllowUnverifiedVolume: true,
	})
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accountService, Files: fileService, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})

	admin := &apiClient{t: t, handler: handler}
	admin.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{"username": "owner", "password": "correct horse battery staple"}, http.StatusCreated, nil)
	admin.call(http.MethodPost, "/api/v1/users", map[string]string{"username": "alice", "password": "alice password for testing"}, http.StatusCreated, nil)
	member := &apiClient{t: t, handler: handler}
	member.call(http.MethodPost, "/api/v1/session", map[string]string{"username": "alice", "password": "alice password for testing"}, http.StatusOK, nil)
	adminSession, err := accountService.ResolveSession(ctx, admin.cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	var spaces struct {
		Items []accounts.Space `json:"items"`
	}
	admin.call(http.MethodGet, "/api/v1/spaces", nil, http.StatusOK, &spaces)
	var adminPrivate, shared accounts.Space
	for _, space := range spaces.Items {
		if space.Kind == accounts.SpaceKindShared {
			shared = space
		} else {
			adminPrivate = space
		}
	}
	folder, err := fileService.CreateDirectory(ctx, adminSession.User, shared.ID, "", "家庭")
	if err != nil {
		t.Fatal(err)
	}
	for _, upload := range []struct{ space, parent, name string }{
		{shared.ID, folder.ID, "体检报告.pdf"},
		{adminPrivate.ID, "", "体检单.jpg"},
	} {
		if _, err := fileService.Upload(ctx, adminSession.User, upload.space, upload.parent, upload.name, strings.NewReader("x")); err != nil {
			t.Fatal(err)
		}
	}

	var found files.SearchResult
	member.call(http.MethodGet, "/api/v1/files/search?q="+url.QueryEscape("体检"), nil, http.StatusOK, &found)
	if len(found.Items) != 1 || found.Items[0].Name != "体检报告.pdf" || found.Truncated || found.Indexing {
		t.Fatalf("Alice finds %+v; the administrator's private space must stay out", found)
	}
	if got := found.Items[0].Folders; len(got) != 1 || got[0].ID != folder.ID || got[0].Name != "家庭" {
		t.Fatalf("folders = %+v", got)
	}
	admin.call(http.MethodGet, "/api/v1/files/search?q="+url.QueryEscape("体检"), nil, http.StatusOK, &found)
	if len(found.Items) != 2 {
		t.Fatalf("the administrator finds %+v", found)
	}
	member.call(http.MethodGet, "/api/v1/files/search?q="+url.QueryEscape("没有这个"), nil, http.StatusOK, &found)
	if found.Items == nil || len(found.Items) != 0 {
		t.Fatalf("no match = %+v, want an empty list", found)
	}
	member.call(http.MethodGet, "/api/v1/files/search?q="+url.QueryEscape("  "), nil, http.StatusUnprocessableEntity, nil)
	member.call(http.MethodGet, "/api/v1/files/search?q="+strings.Repeat("a", 101), nil, http.StatusUnprocessableEntity, nil)
}
