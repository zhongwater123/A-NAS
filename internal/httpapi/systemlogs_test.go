package httpapi_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/systemlog"
)

func TestSystemLogsAreForAdministratorsAndFollowTheContract(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{SystemLogs: systemlog.NewFake(nil)})
	type page struct {
		systemlog.Page
		DataSource string
	}
	var all, failures, newer page
	h.owner.read("/api/v1/system-logs?limit=20", &all)
	if len(all.Items) != 20 || all.Next == "" || all.DataSource != "simulated" {
		t.Fatalf("first page: %d items, next %q, source %q", len(all.Items), all.Next, all.DataSource)
	}
	h.owner.read("/api/v1/system-logs?level=error&service=photos", &failures)
	if len(failures.Items) == 0 {
		t.Fatal("no failure of the photo service")
	}
	for _, item := range failures.Items {
		if item.Level != "error" || item.Service != "photos" {
			t.Fatalf("filtered item = %+v", item)
		}
	}
	h.owner.read("/api/v1/system-logs?after="+url.QueryEscape(all.Items[1].Cursor), &newer)
	if len(newer.Items) != 1 || newer.Items[0].Cursor != all.Items[0].Cursor {
		t.Fatalf("after the second newest line come %+v, want only the newest", newer.Items)
	}
	h.alice.refused(http.MethodGet, "/api/v1/system-logs", "", http.StatusForbidden, "forbidden")
	h.owner.refused(http.MethodGet, "/api/v1/system-logs?service=ssh", "", http.StatusBadRequest, "invalid_query")
}
