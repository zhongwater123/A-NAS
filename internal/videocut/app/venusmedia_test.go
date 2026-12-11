package app_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// frameTaker stands in for the FFmpeg Worker's frames: one JPEG for each
// time asked.
type frameTaker struct {
	app.Editing
	asked []ffmpegworker.FramesRequest
	err   error
	// during runs while a frame is taken.
	during func()
	// root is the store's directory.
	root string
}

func (f *frameTaker) Frames(_ context.Context, _ *os.File, request ffmpegworker.FramesRequest, each func([]byte) error) (ffmpegworker.FramesResult, error) {
	f.asked = append(f.asked, request)
	if f.during != nil {
		f.during()
	}
	if f.err != nil {
		return ffmpegworker.FramesResult{}, f.err
	}
	return ffmpegworker.FramesResult{Times: request.Times}, each([]byte("\xff\xd8jpeg"))
}

// proxyShelf stands in for step 10a's proxies: made ones are files, the
// rest answer as their state says.
type proxyShelf struct {
	dir    string
	states map[string]error
	asked  []string
}

func (p *proxyShelf) Open(_ context.Context, projectID, assetID, objectID string) (*os.File, error) {
	p.asked = append(p.asked, projectID+" "+assetID+" "+objectID)
	if err := p.states[assetID]; err != nil {
		return nil, err
	}
	return os.Open(filepath.Join(p.dir, "proxy.mp4"))
}

// mediaEnv is uploadEnv with the FFmpeg Worker's frames and, when given,
// proxies.
func newMediaEnv(t *testing.T, proxies app.Proxies) (*uploadEnv, *frameTaker) {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	lib := newLibrary()
	frames := &frameTaker{root: t.TempDir()}
	store, err := app.Open(t.Context(), frames.root, app.Options{Grants: lib, Now: c.now, Editing: frames, Proxies: proxies})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	return &uploadEnv{venusEnv: &venusEnv{t: t, store: store, clock: c}, lib: lib, keys: map[string]string{}}, frames
}

func TestAFrameIsTakenFromTheProjectsVideoAsItWasGiven(t *testing.T) {
	e, frames := newMediaEnv(t, nil)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	jpeg, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 1500)
	if err != nil || string(jpeg) != "\xff\xd8jpeg" {
		t.Fatalf("VenusFrame = %q, %v", jpeg, err)
	}
	// 320 on the longer side, at the time asked, as the first version's
	// thumbnails were.
	if len(frames.asked) != 1 || frames.asked[0].Times[0] != 1.5 || frames.asked[0].LongEdge != 320 ||
		frames.asked[0].Format != ffmpegworker.FormatJPEG {
		t.Fatalf("asked %+v", frames.asked)
	}
	for name, ask := range map[string]struct {
		owner, project, asset string
		ms                    int64
		want                  error
	}{
		"another member's":         {"user:bob", project.ID, "asset:k1:a.mov", 0, domain.ErrNotFound},
		"a video not yet given":    {"user:alice", project.ID, "asset:k1:b.mov", 0, domain.ErrNotFound},
		"a video of no project":    {"user:alice", project.ID, "asset:other", 0, domain.ErrNotFound},
		"a project there is not":   {"user:alice", "project:none", "asset:k1:a.mov", 0, domain.ErrNotFound},
		"the sample's":             {"user:alice", app.VenusSampleID, "asset:k1:a.mov", 0, domain.ErrNotFound},
		"before the video started": {"user:alice", project.ID, "asset:k1:a.mov", -1, domain.ErrInvalid},
		"past the contract's":      {"user:alice", project.ID, "asset:k1:a.mov", 1 << 31, domain.ErrInvalid},
	} {
		if _, err := e.store.VenusFrame(ctx, ask.owner, ask.project, ask.asset, ask.ms); !errors.Is(err, ask.want) {
			t.Errorf("%s: %v, want %v", name, err, ask.want)
		}
	}
	// The worker that cannot take it is 503, not a missing frame.
	frames.err = errors.New("the worker is restarting")
	if _, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 0); !errors.Is(err, domain.ErrMediaUnavailable) {
		t.Fatalf("worker down: %v", err)
	}
	frames.err = nil
	// Another content under the same video is not the one the project was
	// given; a video gone from the library has no frame.
	e.lib.add("asset:k1:a.mov", "user:alice", "object:other", 2)
	if _, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 0); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("content replaced: %v", err)
	}
	e.lib.add("asset:k1:a.mov", "user:alice", "object:a.mov", 2)
	e.lib.trash("asset:k1:a.mov")
	if _, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 0); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("trashed: %v", err)
	}
}

// A frame is taken from the video's proxy once it is made, else from the
// original, and kept: the same frame again, from any browser, takes nothing
// (12-08 demo: 1.9 s a 4K original's frame, 0.2 s its proxy's).
func TestAFrameIsTakenFromTheProxyAndKept(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "proxy.mp4"), []byte("mp4"), 0o600); err != nil {
		t.Fatal(err)
	}
	shelf := &proxyShelf{dir: dir, states: map[string]error{"asset:k1:b.mov": domain.ErrProxyNotReady}}
	e, frames := newMediaEnv(t, shelf)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	for i := range 2 {
		if _, err := e.give(project, i); err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	for range 2 {
		if jpeg, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 1500); err != nil || string(jpeg) != "\xff\xd8jpeg" {
			t.Fatalf("VenusFrame = %q, %v", jpeg, err)
		}
	}
	if len(frames.asked) != 1 || len(shelf.asked) != 1 {
		t.Fatalf("taken %d times, proxies asked %v", len(frames.asked), shelf.asked)
	}
	// Another instant is another frame; a video whose proxy is not made yet
	// is taken from the original all the same.
	if _, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 0); err != nil || len(frames.asked) != 2 {
		t.Fatalf("another instant: %v, taken %d times", err, len(frames.asked))
	}
	if _, err := e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:b.mov", 0); err != nil || len(frames.asked) != 3 {
		t.Fatalf("no proxy yet: %v, taken %d times", err, len(frames.asked))
	}
	// Kept frames are the project's alone.
	if _, err := e.store.VenusFrame(ctx, "user:bob", project.ID, "asset:k1:a.mov", 1500); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member's: %v", err)
	}
}

// A project deleted while one of its frames is taken keeps nothing of it
// (#963 review): its proxy directory, removed with it, is not made again.
func TestAFrameOfAProjectDeletedMeanwhileIsNotKept(t *testing.T) {
	e, frames := newMediaEnv(t, nil)
	project := e.uploadingAs("k1", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	// The page goes too, meanwhile: the project is still looked at.
	ctx, cancel := context.WithCancel(t.Context())
	frames.during = func() {
		if err := e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID); err != nil {
			t.Error(err)
		}
		cancel()
	}
	_, _ = e.store.VenusFrame(ctx, "user:alice", project.ID, "asset:k1:a.mov", 0)
	if _, err := os.Stat(filepath.Join(frames.root, "proxies", project.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the deleted project's directory: %v", err)
	}
}

// Past the volume's reserve a frame is answered, not kept (#963 review).
func TestAFrameIsNotKeptPastTheReserve(t *testing.T) {
	e, frames := newMediaEnv(t, nil)
	project := e.uploadingAs("k1", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.store.SetRoom(false)
	for range 2 {
		if jpeg, err := e.store.VenusFrame(t.Context(), "user:alice", project.ID, "asset:k1:a.mov", 0); err != nil || len(jpeg) == 0 {
			t.Fatalf("VenusFrame = %q, %v", jpeg, err)
		}
	}
	if len(frames.asked) != 2 {
		t.Fatalf("taken %d times, want 2: none kept", len(frames.asked))
	}
}

func TestAFrameNeedsTheFFmpegWorker(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k1", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusFrame(t.Context(), "user:alice", project.ID, "asset:k1:a.mov", 0); !errors.Is(err, domain.ErrJobsUnavailable) {
		t.Fatalf("without the worker: %v", err)
	}
}

func TestEveryProxyIsNotReadyUntilProxiesAreMade(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k1", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusProxy(t.Context(), "user:alice", project.ID, "asset:k1:a.mov", false); !errors.Is(err, domain.ErrProxyNotReady) {
		t.Fatalf("no proxies made: %v", err)
	}
	// Not the project's is not found, whether or not proxies are made.
	if _, err := e.store.VenusProxy(t.Context(), "user:bob", project.ID, "asset:k1:a.mov", false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob: %v", err)
	}
	if _, err := e.store.VenusProxy(t.Context(), "user:alice", project.ID, "asset:other", false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another video: %v", err)
	}
}

func TestAProxyIsOpenedAsProxiesSay(t *testing.T) {
	shelf := &proxyShelf{dir: t.TempDir(), states: map[string]error{"asset:k1:b.mov": domain.ErrProxyFailed}}
	if err := os.WriteFile(filepath.Join(shelf.dir, "proxy.mp4"), []byte("mp4"), 0o600); err != nil {
		t.Fatal(err)
	}
	e, _ := newMediaEnv(t, shelf)
	project := e.uploadingAs("k1", "a.mov", "b.mov")
	for file := range 2 {
		if _, err := e.give(project, file); err != nil {
			t.Fatal(err)
		}
	}
	file, err := e.store.VenusProxy(t.Context(), "user:alice", project.ID, "asset:k1:a.mov", false)
	if err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	// Asked for the content the project was given.
	if len(shelf.asked) != 1 || shelf.asked[0] != project.ID+" asset:k1:a.mov object:a.mov" {
		t.Fatalf("asked %q", shelf.asked)
	}
	if _, err := e.store.VenusProxy(t.Context(), "user:alice", project.ID, "asset:k1:b.mov", false); !errors.Is(err, domain.ErrProxyFailed) {
		t.Fatalf("failed one: %v", err)
	}
}
