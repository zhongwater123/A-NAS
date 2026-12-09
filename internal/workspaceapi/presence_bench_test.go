package workspaceapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

func BenchmarkWorkspacePollWithViewers(b *testing.B) {
	for _, members := range []int{1, 16, 64} {
		b.Run(fmt.Sprintf("members_%d", members), func(b *testing.B) {
			f := newFixture(b)
			ctx := context.Background()
			page, err := f.store.CreatePage(ctx, f.alice.Actor, "synthetic.html", []byte("<p>synthetic"), workspace.Web, "")
			if err != nil {
				b.Fatal(err)
			}
			// One eighth of members watch the benchmark's page; the rest of
			// their tabs and agents show other pages.
			for member := range members {
				id := fmt.Sprintf("member-%d", member)
				actor := workspace.Actor{AccountID: id, Name: id}
				reading := page.ID
				for tab := range 3 {
					if tab != 0 || member%8 != 0 {
						reading = fmt.Sprintf("other-%d-%d", member, tab)
					} else {
						reading = page.ID
					}
					f.store.SetViewing(actor, workspace.TabReport{Tab: fmt.Sprintf("tab-%d", tab), PageID: reading, Version: 1, Seq: 1})
				}
				f.store.AgentWorking(workspace.Caller{Actor: actor, Via: workspace.Via{Kind: workspace.ViaCodex, TokenID: id}}, reading, 1, workspace.AgentRead)
			}
			path := "/api/v1/workspace/pages/" + page.ID
			first := f.call(&f.alice, http.MethodGet, path+"?historyKey=", nil)
			var state struct{ HistoryKey string }
			if err := json.Unmarshal(first.Body.Bytes(), &state); first.Code != http.StatusOK || err != nil || state.HistoryKey == "" {
				b.Fatalf("initial poll = %d %s (%v)", first.Code, first.Body.String(), err)
			}
			benchmarkPollingResponse(b, f, path+"?historyKey="+url.QueryEscape(state.HistoryKey))
		})
	}
}
