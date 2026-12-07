package app_test

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// A video given to a project waits for its proxy (#934): the answer and the
// list say pending, and the proxy is not ready yet; not the project's is
// not found.
func TestAVideoGivenWaitsForItsProxy(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	asset, err := e.give(project, 0)
	if err != nil || asset.Proxy != "pending" {
		t.Fatalf("given %+v %v", asset, err)
	}
	if again, err := e.give(project, 0); err != nil || again.Proxy != "pending" {
		t.Fatalf("again %+v %v", again, err)
	}
	if listed, ok := assetOf(t, e, project.ID, "asset:k1:a.mov"); !ok || listed.Proxy != "pending" {
		t.Fatalf("listed %+v %v", listed, ok)
	}
	ctx := t.Context()
	if _, err := e.store.VenusProxy(ctx, alice, project.ID, "asset:k1:a.mov", false); !errors.Is(err, domain.ErrProxyNotReady) {
		t.Fatalf("pending: %v", err)
	}
	for name, ask := range map[string]struct{ owner, asset string }{
		"another member's":      {"user:bob", "asset:k1:a.mov"},
		"a video not yet given": {alice, "asset:k1:b.mov"},
		"a video of no project": {alice, "asset:other"},
	} {
		if _, err := e.store.VenusProxy(ctx, ask.owner, project.ID, ask.asset, false); !errors.Is(err, domain.ErrNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Two files the library took for the same video, and the same video added
// again on the film page, make one proxy: the project has one row of it,
// which keeps how it stands.
func TestTheSameVideoGivenTwiceHasOneProxy(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	ctx := t.Context()
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	if ok, err := e.store.SetProxy(ctx, project.ID, "asset:k1:a.mov", "ready", ""); err != nil || !ok {
		t.Fatalf("set %v %v", ok, err)
	}
	// The second file's content is the first's: the library answers its video.
	asset, err := e.store.AddVenusAsset(ctx, alice, "alice", project.ID, "k1:b", "asset:k1:a.mov", project.Files[1].ID)
	if err != nil || asset.Proxy != "ready" {
		t.Fatalf("the same video for b %+v %v", asset, err)
	}
	if rows := e.store.Count(t, "SELECT COUNT(*) FROM venus_proxies WHERE project_id = ?", project.ID); rows != 1 {
		t.Fatalf("%d rows", rows)
	}
	assets, err := e.store.VenusProjectAssets(ctx, alice, project.ID)
	if err != nil || len(assets) != 2 || assets[0].Proxy != "ready" || assets[1].Proxy != "ready" {
		t.Fatalf("listed %+v %v", assets, err)
	}
}

// A video added on the film page waits for its proxy too; one the project
// has answers its proxy as it stands.
func TestAVideoAddedOnTheFilmPageWaitsForItsProxy(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 1)
	ctx := t.Context()
	e.lib.add("asset:new", alice, "object:new", 9)
	asset, err := e.addCut(id, "cut1", "asset:new")
	if err != nil || asset.Proxy != "pending" {
		t.Fatalf("added %+v %v", asset, err)
	}
	had := kept.Shots[0].AssetID
	if ok, err := e.store.SetProxy(ctx, id, had, "failed", "unreadable"); err != nil || !ok {
		t.Fatalf("set %v %v", ok, err)
	}
	if asset, err := e.addCut(id, "cut2", had); err != nil || asset.Proxy != "failed" {
		t.Fatalf("one it has %+v %v", asset, err)
	}
	if listed, ok := assetOf(t, e, id, "asset:new"); !ok || listed.Proxy != "pending" {
		t.Fatalf("listed %+v %v", listed, ok)
	}
}

// The store opens a proxy made in its directory only once it is ready
// (#934): pending is not ready, failed is failed, and ready is the file,
// as the content the project was given.
func TestAProxyOpensOnlyOnceReady(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k1", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const video = "asset:k1:a.mov"
	path := e.store.ProxyPath(project.ID, video)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("an mp4 proxy"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A file there before the queue set it ready is not served.
	if _, err := e.store.VenusProxy(ctx, alice, project.ID, video, false); !errors.Is(err, domain.ErrProxyNotReady) {
		t.Fatalf("pending: %v", err)
	}
	if _, err := e.store.SetProxy(ctx, project.ID, video, "failed", "worker_failed"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusProxy(ctx, alice, project.ID, video, false); !errors.Is(err, domain.ErrProxyFailed) {
		t.Fatalf("failed: %v", err)
	}
	if _, err := e.store.SetProxy(ctx, project.ID, video, "ready", ""); err != nil {
		t.Fatal(err)
	}
	file, err := e.store.VenusProxy(ctx, alice, project.ID, video, false)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(file)
	_ = file.Close()
	if err != nil || string(body) != "an mp4 proxy" {
		t.Fatalf("read %q %v", body, err)
	}
	if listed, ok := assetOf(t, e, project.ID, video); !ok || listed.Proxy != "ready" {
		t.Fatalf("listed %+v %v", listed, ok)
	}
	// A ready one whose file is gone is an error, not a proxy to wait for.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusProxy(ctx, alice, project.ID, video, false); err == nil ||
		errors.Is(err, domain.ErrProxyNotReady) || errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("file gone: %v", err)
	}
}
