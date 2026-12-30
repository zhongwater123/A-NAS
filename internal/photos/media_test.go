package photos_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

func readThumbnail(t *testing.T, service *photos.Service, p photos.Principal, assetID string) image.Image {
	t.Helper()
	content, err := service.Thumbnail(context.Background(), p, assetID)
	if err != nil {
		t.Fatalf("Thumbnail() error = %v", err)
	}
	defer func() { _ = content.Reader.Close() }()
	if content.MediaType != "image/jpeg" {
		t.Fatalf("thumbnail type = %q", content.MediaType)
	}
	img, err := jpeg.Decode(content.Reader)
	if err != nil {
		t.Fatalf("decode thumbnail: %v", err)
	}
	return img
}

func processAll(t *testing.T, service *photos.Service) int {
	t.Helper()
	var processed int
	for {
		ok, err := service.ProcessMediaJob(context.Background())
		if err != nil {
			t.Fatalf("ProcessMediaJob() error = %v", err)
		}
		if !ok {
			return processed
		}
		processed++
	}
}

func TestMediaJobsRenderUprightThumbnailsOncePerOriginal(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, shared := libraries(t, service, alice)
	red, blue := color.RGBA{R: 0xff, A: 0xff}, color.RGBA{B: 0xff, A: 0xff}
	colours := color.Palette{color.Black, color.White, red, blue}
	var clear bytes.Buffer
	if err := png.Encode(&clear, image.NewNRGBA(image.Rect(0, 0, 10, 10))); err != nil {
		t.Fatal(err)
	}
	var imported []photos.Asset
	for _, tc := range []struct {
		name    string
		content []byte
		// size is the photo's as it is seen, thumbnail its thumbnail's.
		size, thumbnail image.Point
		// top is the colour nearest to that in the middle of the upper half.
		top color.Color
	}{
		// Orientation 6 turns the red left half into the top half.
		{"rotated.jpg", exifJPEG(t, 1200, 600, 6, "2026:05:01 10:00:00", ""), image.Pt(600, 1200), image.Pt(256, 512), red},
		{"transparent.png", clear.Bytes(), image.Pt(10, 10), image.Pt(10, 10), color.White},
	} {
		asset := importPhoto(t, service, alice, private.ID, "", tc.name, tc.content)
		if _, err := service.Thumbnail(ctx, alice, asset.ID); asset.Thumbnail != photos.ThumbnailPending || !errors.Is(err, photos.ErrThumbnailUnavailable) {
			t.Fatalf("right after import the thumbnail is %q, %v; want pending", asset.Thumbnail, err)
		}
		if size := image.Pt(asset.Width, asset.Height); size != tc.size {
			t.Fatalf("%s: photo = %v, want %v", tc.name, size, tc.size)
		}
		if processed := processAll(t, service); processed != 1 {
			t.Fatalf("processed %d jobs, want 1", processed)
		}
		checkThumbnailState(t, service, asset, photos.ThumbnailReady)
		thumbnail := readThumbnail(t, service, alice, asset.ID)
		if size := thumbnail.Bounds().Size(); size != tc.thumbnail {
			t.Fatalf("%s: thumbnail = %v, want %v", tc.name, size, tc.thumbnail)
		}
		if got := thumbnail.At(tc.thumbnail.X/2, tc.thumbnail.Y/4); colours.Convert(got) != tc.top {
			t.Fatalf("%s: upper half = %v, want %v", tc.name, got, tc.top)
		}
		// Another asset with the same original reuses the thumbnail.
		same := importPhoto(t, service, bob, shared.ID, "", tc.name, tc.content)
		if same.Thumbnail != photos.ThumbnailReady || processAll(t, service) != 0 {
			t.Fatalf("an identical original queued a second thumbnail")
		}
		imported = append(imported, asset, same)
	}
	for _, asset := range imported {
		purgeAsset(t, service, photos.Principal{UserID: asset.UploadedBy}, asset.ID)
	}
	if derived, _ := filepath.Glob(filepath.Join(root, "derived", "*", "*", "*")); len(derived) != 0 {
		t.Fatalf("thumbnails kept after their originals were purged: %v", derived)
	}
}

// The header is intact, so the photo is imported; half its scan data is cut
// off, so its thumbnail fails and the original can still be read.
func TestUndecodableOriginalFailsItsThumbnailButStaysUsable(t *testing.T) {
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	noise := image.NewGray(image.Rect(0, 0, 256, 256))
	for i := range noise.Pix {
		noise.Pix[i] = uint8(i * 7919 % 251)
	}
	var whole bytes.Buffer
	if err := jpeg.Encode(&whole, noise, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatalf("encode JPEG: %v", err)
	}
	truncated := importPhoto(t, service, alice, private.ID, "", "truncated.jpg", whole.Bytes()[:whole.Len()/2])
	if processed := processAll(t, service); processed != 1 {
		t.Fatalf("processed %d jobs, want 1", processed)
	}
	checkThumbnailState(t, service, truncated, photos.ThumbnailFailed)
	content, err := service.Open(context.Background(), alice, truncated.ID)
	if err != nil {
		t.Fatalf("Open() of an asset without thumbnail error = %v", err)
	}
	_ = content.Reader.Close()
}

// The service died while it rendered a thumbnail: the job waits until its
// lease is over and is taken again, unless that was its last attempt.
func TestAJobIsTakenAgainOnceItsLeaseIsOver(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		attempts int
		again    bool
		want     photos.ThumbnailState
		class    string
	}{
		{attempts: 2, again: true, want: photos.ThumbnailReady},
		{attempts: 3, want: photos.ThumbnailFailed, class: "interrupted"},
	} {
		service, c, root := newService(t)
		private, _ := libraries(t, service, alice)
		asset := importPhoto(t, service, alice, private.ID, "", "p.png", encodePNG(31))
		db := catalogDB(t, root)
		lease := c.Now().Add(5 * time.Minute).Format("2006-01-02T15:04:05.000000000Z")
		if _, err := db.Exec("UPDATE jobs SET state = 'running', attempts = ?, lease_until = ?", tc.attempts, lease); err != nil {
			t.Fatalf("simulate claimed job: %v", err)
		}
		c.Advance(5*time.Minute - time.Nanosecond)
		if ok, err := service.ProcessMediaJob(ctx); err != nil || ok {
			t.Fatalf("ProcessMediaJob() during the lease = %v, %v; want nothing to do", ok, err)
		}
		c.Advance(time.Nanosecond)
		if ok, err := service.ProcessMediaJob(ctx); err != nil || ok != tc.again {
			t.Fatalf("ProcessMediaJob() after attempt %d = %v, %v; want %v", tc.attempts, ok, err, tc.again)
		}
		checkThumbnailState(t, service, asset, tc.want)
		var class string
		if err := db.QueryRow("SELECT IFNULL(MAX(error_class), '') FROM jobs WHERE derivation = 'thumbnail/v1'").Scan(&class); err != nil || class != tc.class {
			t.Fatalf("error class = %q, %v; want %q", class, err, tc.class)
		}
	}
}

func checkThumbnailState(t *testing.T, service *photos.Service, asset photos.Asset, want photos.ThumbnailState) {
	t.Helper()
	if got := details(t, service, alice, asset.ID); got.Thumbnail != want {
		t.Errorf("%s thumbnail = %q, want %q", asset.Name, got.Thumbnail, want)
	}
}

// thumbnailWorker is a FFmpeg Worker that decodes unless err is set, and
// counts what it was asked for.
type thumbnailWorker struct {
	videoDecoder
	mu    sync.Mutex
	err   error
	calls []string
}

func (w *thumbnailWorker) answer(kind string) ([]byte, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.calls = append(w.calls, kind); w.err != nil {
		return nil, w.err
	}
	return w.videoDecoder.Frame(context.Background(), nil, 0, 0)
}

func (w *thumbnailWorker) Image(context.Context, *os.File, int) ([]byte, error) {
	return w.answer("heic")
}

func (w *thumbnailWorker) Frame(context.Context, *os.File, float64, int) ([]byte, error) {
	return w.answer("video")
}

// While the FFmpeg Worker is away the loop renders at once what it can
// without it, and does not try one photo after the other against the Worker:
// one a minute, and one when an import wakes it. No attempt is spent.
func TestTheMediaLoopGoesOnWhileTheWorkerIsAway(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		clock, worker := newClock(), &thumbnailWorker{probe: phoneVideo(), err: ffmpegworker.ErrUnavailable}
		root := newCatalogRoot(t)
		service := openPhotos(t, root, photos.Options{Now: clock.Now, Media: worker, DisableCapacityReserve: true})
		private, _ := libraries(t, service, alice)
		add := func(name string, content []byte) photos.Asset {
			clock.Advance(time.Second)
			return importPhoto(t, service, alice, private.ID, "", name, content)
		}
		away := []photos.Asset{add("1.heic", heicBytes(1)), add("2.mp4", mp4Bytes(2)), add("3.heic", heicBytes(3)), add("4.heic", heicBytes(4))}
		local := []photos.Asset{add("5.jpg", jpegBytes(t)), add("6.png", encodePNG(42))}
		state := func(calls []string, assets []photos.Asset, want photos.ThumbnailState) {
			t.Helper()
			synctest.Wait()
			worker.mu.Lock()
			defer worker.mu.Unlock()
			if !slices.Equal(worker.calls, calls) {
				t.Errorf("asked the Worker for %v, want %v", worker.calls, calls)
			}
			for _, asset := range assets {
				checkThumbnailState(t, service, asset, want)
			}
		}

		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() {
			defer close(done)
			service.RunMedia(ctx, time.Minute, func(err error) { t.Errorf("media loop error: %v", err) })
		}()
		defer func() { cancel(); <-done }()
		// The imports before the loop started left one wake behind.
		state([]string{"heic", "video"}, local, photos.ThumbnailReady)
		clock.Advance(59 * time.Second)
		time.Sleep(59 * time.Second)
		state([]string{"heic", "video"}, away, photos.ThumbnailPending)
		var attempts int
		if err := catalogDB(t, root).QueryRow("SELECT SUM(attempts) FROM jobs WHERE derivation = 'thumbnail/v1'").Scan(&attempts); err != nil || attempts != 0 {
			t.Errorf("spent %d attempts, %v; want none", attempts, err)
		}
		added := add("7.png", encodePNG(43))
		state([]string{"heic", "video", "heic"}, []photos.Asset{added}, photos.ThumbnailReady)

		worker.mu.Lock()
		worker.err = nil
		worker.mu.Unlock()
		clock.Advance(time.Minute)
		time.Sleep(time.Minute)
		synctest.Wait()
		for _, asset := range away {
			checkThumbnailState(t, service, asset, photos.ThumbnailReady)
		}
	})
}
