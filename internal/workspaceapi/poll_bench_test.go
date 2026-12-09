package workspaceapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

func BenchmarkWorkspacePagePolling(b *testing.B) {
	for _, versions := range []int{1, 100, 1000} {
		b.Run(fmt.Sprint(versions), func(b *testing.B) {
			f := newFixture(b)
			ctx := context.Background()
			page, err := f.store.CreatePage(ctx, f.alice.Actor, "synthetic.html", []byte("<title>Synthetic PRD</title>"), workspace.Web, "")
			if err != nil {
				b.Fatal(err)
			}
			note := strings.Repeat("示例修改", 20)
			for n := 1; n < versions; n++ {
				if _, err := f.store.SaveVersion(ctx, f.alice.Actor, page.ID, n, []byte("<p>synthetic"), workspace.Web, note); err != nil {
					b.Fatal(err)
				}
			}
			path := "/api/v1/workspace/pages/" + page.ID
			start := f.call(&f.alice, http.MethodGet, path+"?historyKey=", nil)
			var key struct{ HistoryKey string }
			if err := json.Unmarshal(start.Body.Bytes(), &key); start.Code != http.StatusOK || err != nil {
				b.Fatalf("first read = %d %s (%v)", start.Code, start.Body.String(), err)
			}
			b.Run("full", func(b *testing.B) { benchmarkPollingResponse(b, f, path) })
			b.Run("unchanged", func(b *testing.B) {
				if key.HistoryKey == "" {
					b.Fatal("poll must provide a history key")
				}
				benchmarkPollingResponse(b, f, path+"?historyKey="+url.QueryEscape(key.HistoryKey))
			})
		})
	}
}

func benchmarkPollingResponse(b *testing.B, f fixture, uri string) {
	b.ReportAllocs()
	var bytes int
	for b.Loop() {
		got := f.call(&f.alice, http.MethodGet, uri, nil)
		if got.Code != http.StatusOK {
			b.Fatalf("poll = %d %s", got.Code, got.Body.String())
		}
		bytes = got.Body.Len()
	}
	b.ReportMetric(float64(bytes), "response-B")
}
