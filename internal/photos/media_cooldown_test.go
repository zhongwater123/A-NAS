package photos_test

import (
	"context"
	"errors"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

type thumbnailWorker struct {
	awayDecoder
	mu      sync.Mutex
	failure error
	calls   []string
	onCall  func(context.Context, string)
}

func (w *thumbnailWorker) decodeThumbnail(ctx context.Context, kind string) ([]byte, error) {
	w.mu.Lock()
	w.calls = append(w.calls, kind)
	err := w.failure
	w.mu.Unlock()
	if w.onCall != nil {
		w.onCall(ctx, kind)
	}
	if err != nil {
		return nil, err
	}
	return w.decode(ctx)
}

func (w *thumbnailWorker) Image(ctx context.Context, _ *os.File, _ int) ([]byte, error) {
	return w.decodeThumbnail(ctx, "heic")
}

func (w *thumbnailWorker) Frame(ctx context.Context, _ *os.File, _ float64, _ int) ([]byte, error) {
	return w.decodeThumbnail(ctx, "video")
}

func (w *thumbnailWorker) received() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.calls)
}

func (w *thumbnailWorker) setFailure(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.failure = err
}

func queuedThumbnailService(t *testing.T, failure error) (*photos.Service, *thumbnailWorker, *clocktest.Clock, string, string) {
	t.Helper()
	worker, clock := &thumbnailWorker{failure: failure}, newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{Now: clock.Now, Media: worker, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	library, _ := libraries(t, service, alice)
	return service, worker, clock, root, library.ID
}

func runThumbnailLoop(t *testing.T, service *photos.Service) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		service.RunMedia(ctx, time.Minute, func(err error) { t.Errorf("media loop error: %v", err) })
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	synctest.Wait()
}

func checkLocalThumbnail(t *testing.T, service *photos.Service, asset photos.Asset, want image.Point) {
	t.Helper()
	content, err := service.Thumbnail(t.Context(), alice, asset.ID)
	if err != nil {
		t.Errorf("%s thumbnail should be readable before the worker retry: %v", asset.Name, err)
		return
	}
	defer func() { _ = content.Reader.Close() }()
	thumbnail, err := jpeg.Decode(content.Reader)
	if err != nil {
		t.Errorf("%s thumbnail did not decode: %v", asset.Name, err)
		return
	}
	if content.MediaType != "image/jpeg" || thumbnail.Bounds().Size() != want {
		t.Errorf("%s thumbnail = %s %v, want JPEG %v", asset.Name, content.MediaType, thumbnail.Bounds(), want)
	}
}

func TestRunMediaRendersLocalThumbnailsDuringWorkerWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, worker, clock, root, library := queuedThumbnailService(t, ffmpegworker.ErrUnavailable)
		add := func(name string, data []byte) photos.Asset {
			clock.Advance(time.Second)
			return importPhoto(t, service, alice, library, "", name, data)
		}
		heic := add("first.heic", heicBytes(1))
		video := add("second.mp4", mp4Bytes(2))
		secondHEIC := add("third.heic", heicBytes(3))
		jpg := add("fourth.jpg", jpegBytes(t))
		png := add("fifth.png", encodePNG(42))
		legacy := add("old.png", encodePNG(43))
		// An old object whose recorded type is unknown is not a known-local
		// candidate. This fixture models metadata, not an accepted import type.
		if _, err := catalogDB(t, root).Exec(
			"UPDATE objects SET media_type = '' WHERE id = (SELECT object_id FROM assets WHERE id = ?)", legacy.ID); err != nil {
			t.Fatal(err)
		}

		started := time.Now()
		runThumbnailLoop(t, service)
		if got := time.Since(started); got != 0 {
			t.Fatalf("first observation must not advance the wait timer; elapsed %v", got)
		}
		// Imports supply a single buffered wake. Its normal extra Worker
		// attempt is preserved, but the third external job must still wait.
		if got := worker.received(); !slices.Equal(got, []string{"heic", "video"}) {
			t.Errorf("worker attempts before the timer: %v, want HEIC then video", got)
		}
		checkLocalThumbnail(t, service, jpg, image.Pt(8, 8))
		checkLocalThumbnail(t, service, png, image.Pt(4, 3))
		checkThumbnailState(t, service, legacy, photos.ThumbnailPending)

		worker.setFailure(nil)
		clock.Advance(time.Minute)
		time.Sleep(time.Minute)
		synctest.Wait()
		for _, asset := range []photos.Asset{heic, video, secondHEIC, legacy} {
			checkThumbnailState(t, service, asset, photos.ThumbnailReady)
		}
	})
}

func checkThumbnailState(t *testing.T, service *photos.Service, asset photos.Asset, want photos.ThumbnailState) {
	t.Helper()
	got, err := service.Get(t.Context(), alice, asset.ID)
	if err != nil || got.Thumbnail != want {
		t.Errorf("%s thumbnail = %q, %v; want %q", asset.Name, got.Thumbnail, err, want)
	}
}

func checkThumbnailAttempt(t *testing.T, root string, asset photos.Asset, wantAttempts int, wantClass string) {
	t.Helper()
	var state, class string
	var attempts int
	err := catalogDB(t, root).QueryRow(`
SELECT j.state, j.attempts, j.error_class FROM jobs j
JOIN assets a ON a.object_id = j.object_id
WHERE a.id = ? AND j.derivation = 'thumbnail/v1'`, asset.ID).Scan(&state, &attempts, &class)
	if err != nil || state != "pending" || attempts != wantAttempts || class != wantClass {
		t.Errorf("%s job = %s, %d attempts, %q, %v; want pending, %d attempts, %q",
			asset.Name, state, attempts, class, err, wantAttempts, wantClass)
	}
}

func TestRunMediaLeavesExternalQueueIdleWithoutSpendingAttempts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, worker, clock, root, library := queuedThumbnailService(t, ffmpegworker.ErrBusy)
		a := importPhoto(t, service, alice, library, "", "first.heic", heicBytes(1))
		clock.Advance(time.Second)
		b := importPhoto(t, service, alice, library, "", "second.mp4", mp4Bytes(2))
		clock.Advance(time.Second)
		c := importPhoto(t, service, alice, library, "", "third.heic", heicBytes(3))
		runThumbnailLoop(t, service)
		clock.Advance(50 * time.Second)
		time.Sleep(50 * time.Second)
		synctest.Wait()
		if got := worker.received(); !slices.Equal(got, []string{"heic", "video"}) {
			t.Errorf("external-only loop made extra Worker calls while waiting: %v", got)
		}
		for _, asset := range []photos.Asset{a, b, c} {
			checkThumbnailAttempt(t, root, asset, 0, "")
		}

		// An import wake still allows the earlier, never-attempted HEIC to
		// use a recovered worker before the ordinary wait expires.
		worker.setFailure(nil)
		png := importPhoto(t, service, alice, library, "", "new.png", encodePNG(43))
		synctest.Wait()
		if got := worker.received(); !slices.Equal(got, []string{"heic", "video", "heic"}) {
			t.Errorf("early import wake worker attempts: %v", got)
		}
		checkThumbnailState(t, service, c, photos.ThumbnailReady)
		checkLocalThumbnail(t, service, png, image.Pt(4, 3))
		checkThumbnailAttempt(t, root, a, 0, "")
		checkThumbnailAttempt(t, root, b, 0, "")
	})
}

func TestRunMediaKeepsMixedQueueOrderWithHealthyWorker(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, worker, clock, _, library := queuedThumbnailService(t, nil)
		heic := importPhoto(t, service, alice, library, "", "first.heic", heicBytes(1))
		clock.Advance(time.Second)
		jpg := importPhoto(t, service, alice, library, "", "second.jpg", jpegBytes(t))
		clock.Advance(time.Second)
		video := importPhoto(t, service, alice, library, "", "third.mp4", mp4Bytes(2))
		clock.Advance(time.Second)
		png := importPhoto(t, service, alice, library, "", "fourth.png", encodePNG(42))
		worker.onCall = func(_ context.Context, kind string) {
			if kind == "heic" {
				checkThumbnailState(t, service, jpg, photos.ThumbnailPending)
			} else {
				checkThumbnailState(t, service, jpg, photos.ThumbnailReady)
			}
			checkThumbnailState(t, service, png, photos.ThumbnailPending)
		}
		runThumbnailLoop(t, service)
		if got := worker.received(); !slices.Equal(got, []string{"heic", "video"}) {
			t.Errorf("healthy worker order: %v", got)
		}
		for _, asset := range []photos.Asset{heic, jpg, video, png} {
			checkThumbnailState(t, service, asset, photos.ThumbnailReady)
		}
	})
}

func TestRunMediaWorkerTimeoutStillSpendsAnAttemptAndContinues(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, worker, clock, root, library := queuedThumbnailService(t, context.DeadlineExceeded)
		heic := importPhoto(t, service, alice, library, "", "timed-out.heic", heicBytes(1))
		clock.Advance(time.Second)
		png := importPhoto(t, service, alice, library, "", "ordinary.png", encodePNG(42))
		started := time.Now()
		runThumbnailLoop(t, service)
		if time.Since(started) != 0 || !slices.Equal(worker.received(), []string{"heic"}) {
			t.Errorf("after the first timeout: elapsed %v, worker calls %v", time.Since(started), worker.received())
		}
		checkThumbnailAttempt(t, root, heic, 1, "io")
		checkLocalThumbnail(t, service, png, image.Pt(4, 3))
		if _, err := service.Thumbnail(t.Context(), alice, heic.ID); !errors.Is(err, photos.ErrThumbnailUnavailable) {
			t.Errorf("timed out thumbnail should remain unavailable: %v", err)
		}
	})
}
