package httpapi_test

import (
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	fakecontainers "github.com/zhongwater123/A-NAS/internal/containers/fake"
	"github.com/zhongwater123/A-NAS/internal/containersapi"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// Everyone opens the apps an administrator installed from the desktop, and
// learns nothing about how they were installed.
func TestAdministratorsManageTheAppsEveryoneOpens(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{
		Containers:   containersapi.New(fakecontainers.New(), containersapi.DataSourceSimulated, slog.New(slog.NewTextHandler(io.Discard, nil))),
		Apps:         appAPI(t),
		AppShortcuts: installedShortcuts(t),
	})
	for _, path := range []string{"/api/v1/containers", "/api/v1/apps", "/api/v1/apps/memos/plan"} {
		h.owner.do(http.MethodGet, path, "", nil, http.StatusOK)
	}
	h.alice.do(http.MethodGet, "/api/v1/app-shortcuts/navidrome/icon", "", nil, http.StatusOK)
	if got := h.alice.do(http.MethodGet, "/api/v1/app-shortcuts", "", nil, http.StatusOK).Body.String(); !strings.Contains(got, `"id":"navidrome"`) || strings.Contains(got, "compose") {
		t.Errorf("member shortcuts = %s, want Navidrome and nothing about how it was installed", got)
	}
}
