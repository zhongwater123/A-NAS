package httpapi_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

// TestVideoCutServesItsVideosFramesAndProxies checks the film page's media
// of a project's videos (#885) against the contract: a frame, and a proxy
// as step 10a would make it, made, not made yet and failed. The photo
// library's grants and the FFmpeg Worker are stand-ins, so that a project
// holds videos without uploading any.
func TestVideoCutServesItsVideosFramesAndProxies(t *testing.T) {
	dir := t.TempDir()
	store, err := accounts.OpenSQLite(filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	proxy := filepath.Join(dir, "proxy.mp4")
	if err := os.WriteFile(proxy, []byte("an mp4 proxy"), 0o600); err != nil {
		t.Fatal(err)
	}
	shelf := mediaProxies{file: proxy, states: map[string]error{"asset:b": domain.ErrProxyNotReady, "asset:c": domain.ErrProxyFailed}}
	if err := os.Mkdir(filepath.Join(dir, "videocut"), 0o700); err != nil {
		t.Fatal(err)
	}
	videoCutStore, err := app.Open(t.Context(), filepath.Join(dir, "videocut"),
		app.Options{Grants: mediaGrants{}, Logger: logger, Editing: mediaFrames{}, Proxies: shelf})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = videoCutStore.Close() })
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users,
		VideoCut: serviceproxy.Local(protocol.New(videoCutStore, logger)), PlanGrants: &planGrants{plan: "plan"}, Logger: logger,
	})
	f := &activityFixture{t: t, handler: handler, client: &contractClient{t: t, handler: handler}}
	owner := f.signIn("/api/v1/setup/admin", "owner", "correct horse battery staple", "", http.StatusCreated)
	owner.do(http.MethodPost, "/api/v1/users", `{"username":"bob","password":"bob password for testing"}`, nil, http.StatusCreated)
	bob := f.signIn("/api/v1/session", "bob", "bob password for testing", "172.18.45.21", http.StatusOK)

	// A project given videos a and b; c, d not yet.
	file := func(name string) string {
		return `{"name":"` + name + `","size":1000,"modifiedAt":"2026-11-20T08:00:00Z","read":true,"duration":8,"width":1920,"height":1080}`
	}
	var project struct {
		ID    string `json:"id"`
		Files []struct {
			ID string `json:"id"`
		} `json:"files"`
	}
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects",
		`{"requestKey":"k1","files":[`+file("a.mov")+`,`+file("b.mov")+`,`+file("c.mov")+`,`+file("d.mov")+`]}`, nil, http.StatusCreated).Body, &project)
	path := "/api/v1/videocut/projects/" + project.ID
	owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g1"}`, nil, http.StatusOK)
	for i, asset := range []string{"asset:a", "asset:b", "asset:c"} {
		owner.do(http.MethodPost, path+"/assets", `{"requestKey":"a`+asset+`","assetId":"`+asset+`","fileId":"`+project.Files[i].ID+`"}`, nil, http.StatusOK)
	}

	// Each video given waits for its proxy (#934), and the list, checked
	// against the contract, says so.
	var assets struct {
		Items []struct {
			AssetID string `json:"assetId"`
			Proxy   string `json:"proxy"`
		} `json:"items"`
	}
	decode(t, owner.do(http.MethodGet, path+"/assets", "", nil, http.StatusOK).Body, &assets)
	if len(assets.Items) != 3 {
		t.Fatalf("assets = %+v", assets.Items)
	}
	for _, asset := range assets.Items {
		if asset.Proxy != "pending" {
			t.Fatalf("%s: proxy %q", asset.AssetID, asset.Proxy)
		}
	}

	// Frames: the browser keeps them.
	frame := owner.do(http.MethodGet, path+"/assets/asset:a/frame?t=1500", "", nil, http.StatusOK)
	if frame.Body.String() != "\xff\xd8jpeg" || !strings.Contains(frame.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("frame = %q, %v", frame.Body, frame.Header())
	}
	owner.do(http.MethodGet, path+"/assets/asset:d/frame?t=0", "", nil, http.StatusNotFound)
	bob.do(http.MethodGet, path+"/assets/asset:a/frame?t=0", "", nil, http.StatusNotFound)

	// Proxies, with Range; not made yet and failed are 409 by their codes.
	whole := owner.do(http.MethodGet, path+"/assets/asset:a/proxy", "", nil, http.StatusOK)
	if whole.Body.String() != "an mp4 proxy" || whole.Header().Get("Content-Type") != "video/mp4" || whole.Header().Get("Accept-Ranges") != "bytes" {
		t.Fatalf("proxy = %q, %v", whole.Body, whole.Header())
	}
	if part := owner.do(http.MethodGet, path+"/assets/asset:a/proxy", "", map[string]string{"Range": "bytes=3-5"}, http.StatusPartialContent); part.Body.String() != "mp4" {
		t.Fatalf("part = %q", part.Body)
	}
	if rest := owner.do(http.MethodGet, path+"/assets/asset:a/proxy", "", map[string]string{"Range": "bytes=3-"}, http.StatusPartialContent); rest.Body.String() != "mp4 proxy" {
		t.Fatalf("rest = %q", rest.Body)
	}
	owner.do(http.MethodGet, path+"/assets/asset:a/proxy", "", map[string]string{"Range": "bytes=100-"}, http.StatusRequestedRangeNotSatisfiable)
	// A long one, asked for with no end, comes in pieces of 2 MiB.
	if err := os.Truncate(proxy, 3<<20); err != nil {
		t.Fatal(err)
	}
	piece := owner.do(http.MethodGet, path+"/assets/asset:a/proxy", "", map[string]string{"Range": "bytes=0-"}, http.StatusPartialContent)
	if says := piece.Header().Get("Content-Range"); says != "bytes 0-2097151/3145728" || piece.Body.Len() != 2<<20 {
		t.Fatalf("piece = %d bytes, Content-Range %q", piece.Body.Len(), says)
	}
	// The next shot's, fetched ahead of playing it.
	owner.do(http.MethodGet, path+"/assets/asset:a/proxy?prefetch=1", "", nil, http.StatusOK)
	for asset, code := range map[string]string{"asset:b": "proxy_not_ready", "asset:c": "proxy_failed"} {
		if refused := owner.do(http.MethodGet, path+"/assets/"+asset+"/proxy", "", nil, http.StatusConflict); answerCode(refused) != code {
			t.Fatalf("%s: %s", asset, refused.Body)
		}
	}
	owner.do(http.MethodGet, path+"/assets/asset:d/proxy", "", nil, http.StatusNotFound)
	bob.do(http.MethodGet, path+"/assets/asset:a/proxy", "", nil, http.StatusNotFound)

	// The sample's videos are made with it (#852, G7): not served yet.
	owner.do(http.MethodGet, "/api/v1/videocut/projects/sample/assets/sample-asset:1/frame?t=0", "", nil, http.StatusNotImplemented)
	owner.do(http.MethodGet, "/api/v1/videocut/projects/sample/assets/sample-asset:1/proxy", "", nil, http.StatusNotImplemented)
}

// mediaGrants stands in for the photo library's grants: every video the
// project is given is there, the content object:<asset>.
type mediaGrants struct{ app.Grants }

func (mediaGrants) Register(_ context.Context, _, projectID string, _ []string) (photos.Grant, error) {
	return photos.Grant{ID: "grant:" + projectID, ProjectID: projectID}, nil
}

func (mediaGrants) Lookup(_ context.Context, _ string, assetIDs []string) ([]photos.GrantedAsset, error) {
	out := make([]photos.GrantedAsset, 0, len(assetIDs))
	for _, id := range assetIDs {
		out = append(out, photos.GrantedAsset{AssetID: id, Status: photos.GrantAvailable, ObjectID: "object:" + id, Duration: 8, Width: 1920, Height: 1080})
	}
	return out, nil
}

func (mediaGrants) Analyze(context.Context, string, []string, bool) error { return nil }

func (mediaGrants) Open(_ context.Context, _, assetID string) (*os.File, string, error) {
	file, err := os.Open(os.DevNull)
	return file, "object:" + assetID, err
}

// mediaFrames stands in for the FFmpeg Worker's frames.
type mediaFrames struct{ app.Editing }

func (mediaFrames) Frames(_ context.Context, _ *os.File, request ffmpegworker.FramesRequest, each func([]byte) error) (ffmpegworker.FramesResult, error) {
	return ffmpegworker.FramesResult{Times: request.Times}, each([]byte("\xff\xd8jpeg"))
}

// mediaProxies stands in for step 10a's proxies: file for every video but
// those states names.
type mediaProxies struct {
	file   string
	states map[string]error
}

func (p mediaProxies) Open(_ context.Context, _, assetID, _ string) (*os.File, error) {
	if err := p.states[assetID]; err != nil {
		return nil, err
	}
	return os.Open(p.file)
}
