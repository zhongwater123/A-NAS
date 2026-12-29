package httpapi_test

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/websearch"
	"github.com/zhongwater123/A-NAS/internal/websearchapi"
)

type webSearchResult struct {
	URL       string `json:"url"`
	Thumbnail string `json:"thumbnail"`
	Magnet    string `json:"magnet"`
	SizeBytes int64  `json:"sizeBytes"`
	Seeders   int    `json:"seeders"`
}

func TestWebSearchFollowsItsSwitches(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		settings, err := websearch.OpenStore(filepath.Join(p.dir, "web-search.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = settings.Close() })
		service := websearch.New(websearch.Options{
			Backend: websearch.Fake{}, Switch: websearch.NewMemorySwitch(true), Settings: settings,
			Secret: []byte("test secret"), ThumbnailPath: websearchapi.ThumbnailPath, Unpaced: true,
		})
		to.WebSearch = websearchapi.New(service, websearch.NewRelease(filepath.Join(p.dir, "no-release")), to.Logger)
	})
	const path, query = "/api/v1/web-search", "/api/v1/web-search/query"
	// status checks which tabs the member is shown, whether the search
	// service runs and where the switch for torrents stands, which the
	// settings send back with the other one, also while the service is off.
	status := func(running string, torrentsOn bool, categories ...string) {
		t.Helper()
		var got struct {
			Enabled    bool     `json:"enabled"`
			Running    string   `json:"running"`
			Torrents   bool     `json:"torrents"`
			Categories []string `json:"categories"`
		}
		decode(t, p.alice.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &got)
		if got.Enabled != (len(categories) > 0) || got.Running != running || got.Torrents != torrentsOn || !slices.Equal(got.Categories, categories) {
			t.Fatalf("status = %+v, want %s with %v, torrents %t", got, running, categories, torrentsOn)
		}
	}
	// search gathers a search's updates, one JSON object a line.
	search := func(client contentClient, body string) (results []webSearchResult, unresponsive []string) {
		t.Helper()
		response := client.do(http.MethodPost, query, body, nil, http.StatusOK)
		if got := response.Header().Get("Content-Type"); got != "application/x-ndjson" {
			t.Fatalf("Content-Type = %q", got)
		}
		pending := -1
		for decoder := json.NewDecoder(response.Body); decoder.More(); {
			var update struct {
				Results      []webSearchResult `json:"results"`
				Unresponsive []string          `json:"unresponsive"`
				Pending      int               `json:"pending"`
			}
			if err := decoder.Decode(&update); err != nil {
				t.Fatal(err)
			}
			results, unresponsive, pending = append(results, update.Results...), append(unresponsive, update.Unresponsive...), update.Pending
		}
		if pending != 0 {
			t.Fatalf("%s: the last update has %d engines pending", body, pending)
		}
		return results, unresponsive
	}

	tabs := []string{"web", "images", "videos", "news", "music", "map", "science", "it", "social"}
	const web, torrents = `{"q":"天气","category":"web"}`, `{"q":"ubuntu","category":"torrents","page":2}`
	status("running", false, tabs...)
	// The fake's Bing engines do not answer.
	if _, unresponsive := search(p.alice, web); !slices.Equal(unresponsive, []string{"必应"}) {
		t.Fatalf("engines that did not answer = %v", unresponsive)
	}
	videos, _ := search(p.alice, `{"q":"流浪地球","category":"videos"}`)
	if len(videos) == 0 || !strings.HasPrefix(videos[0].Thumbnail, websearchapi.ThumbnailPath+"?") {
		t.Fatalf("videos = %+v", videos)
	}
	thumbnail := p.alice.do(http.MethodGet, videos[0].Thumbnail, "", nil, http.StatusOK)
	if thumbnail.Header().Get("Content-Type") != "image/png" || thumbnail.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("thumbnail headers = %v", thumbnail.Header())
	}
	p.alice.refused(http.MethodGet, videos[0].Thumbnail+"0", "", http.StatusBadRequest, "invalid_thumbnail")
	p.alice.refused(http.MethodPost, query, `{"q":" ","category":"web"}`, http.StatusBadRequest, "invalid_query")
	p.alice.refused(http.MethodPost, query, torrents, http.StatusForbidden, "torrent_search_disabled")

	p.alice.refused(http.MethodPut, path, `{"enabled":true,"torrents":true}`, http.StatusForbidden, "forbidden")
	status("running", false, tabs...)
	p.owner.do(http.MethodPut, path, `{"enabled":true,"torrents":true}`, nil, http.StatusOK)
	status("running", true, append(tabs, "torrents")...)
	if found, _ := search(p.alice, torrents); len(found) == 0 || !strings.HasPrefix(found[0].Magnet, "magnet:?") || found[0].SizeBytes == 0 {
		t.Fatalf("torrents = %+v", found)
	}
	p.owner.do(http.MethodPut, path, `{"enabled":false,"torrents":true}`, nil, http.StatusOK)
	status("stopped", true)
	p.alice.refused(http.MethodPost, query, web, http.StatusForbidden, "web_search_disabled")
	p.alice.refused(http.MethodGet, videos[0].Thumbnail, "", http.StatusForbidden, "web_search_disabled")
	p.owner.do(http.MethodPut, path, `{"enabled":true,"torrents":false}`, nil, http.StatusOK)

	// Each account searches ten times in a row, then once every two seconds.
	for range 10 {
		search(p.owner, `{"q":"天气","category":"news","timeRange":"week"}`)
	}
	limited := p.owner.send(http.MethodPost, query, web, nil)
	if limited.Code != http.StatusTooManyRequests || answerCode(limited) != "too_many_searches" || limited.Header().Get("Retry-After") != "2" {
		t.Fatalf("the eleventh search in a row = %d %v %s", limited.Code, limited.Header(), limited.Body)
	}
	search(p.alice, web)

	for _, part := range []string{"/license", "/source"} {
		p.alice.refused(http.MethodGet, path+part, "", http.StatusNotFound, "not_found")
	}
}
