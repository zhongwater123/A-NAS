package filesapi_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/filesapi"
)

func TestSourceChangedBrokerErrorKeepsItsHTTPMeaning(t *testing.T) {
	w := httptest.NewRecorder()
	filesapi.WriteError(w, httptest.NewRequest(http.MethodPost, "/api/v1/files/move", nil), slog.Default(), &wire.Error{Code: wire.CodeSourceChanged})
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"source_changed"`) {
		t.Fatalf("response: %d %s", w.Code, w.Body.String())
	}
}

func TestDestinationChangedReportsASeparateConflict(t *testing.T) {
	w := httptest.NewRecorder()
	filesapi.WriteError(w, httptest.NewRequest(http.MethodPost, "/api/v1/files/id/copies", nil), slog.Default(), files.ErrDestinationChanged)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"destination_changed"`) {
		t.Fatalf("response: %d %s", w.Code, w.Body.String())
	}
}
