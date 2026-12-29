package photos_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// awayDecoder is a FFmpeg Worker that answers each HEIC or video frame with
// the next queued error until none is left, and then decodes. during, when
// set, runs first, and a caller that gives up meanwhile gets nothing.
type awayDecoder struct {
	mu       sync.Mutex
	failures []error
	during   func(context.Context)
}

func (d *awayDecoder) fail(errs ...error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.failures = append(d.failures, errs...)
}

func (d *awayDecoder) decode(ctx context.Context) ([]byte, error) {
	d.mu.Lock()
	during, err := d.during, error(nil)
	if len(d.failures) > 0 {
		err, d.failures = d.failures[0], d.failures[1:]
	}
	d.mu.Unlock()
	if during != nil {
		during(ctx)
	}
	if err := errors.Join(err, ctx.Err()); err != nil {
		return nil, err
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 48, 32)), nil); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

func (d *awayDecoder) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return phoneVideo(), nil
}
func (d *awayDecoder) Image(ctx context.Context, _ *os.File, _ int) ([]byte, error) {
	return d.decode(ctx)
}
func (d *awayDecoder) Frame(ctx context.Context, _ *os.File, _ float64, _ int) ([]byte, error) {
	return d.decode(ctx)
}
func (d *awayDecoder) Stream(context.Context, *os.File, ffmpegworker.StreamRequest) (io.ReadCloser, error) {
	return nil, errors.New("not used")
}

// heicBytes is the header of a 16 px square HEIC; the decoder reads no more.
func heicBytes(seed byte) []byte {
	box := func(kind string, parts ...[]byte) []byte {
		payload := bytes.Join(parts, nil)
		out := make([]byte, 8)
		binary.BigEndian.PutUint32(out, uint32(8+len(payload)))
		copy(out[4:], kind)
		return append(out, payload...)
	}
	size := make([]byte, 12)
	binary.BigEndian.PutUint32(size[4:], 16)
	binary.BigEndian.PutUint32(size[8:], 16)
	heic := box("ftyp", []byte("heic\x00\x00\x00\x00heic"))
	heic = append(heic, box("meta", make([]byte, 4), box("pitm", []byte{0, 0, 0, 0, 0, 1}),
		box("iprp", box("ipco", box("ispe", size)), box("ipma", []byte{0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1})))...)
	return append(heic, box("mdat", []byte{seed})...)
}

// awayLibrary has one HEIC photo of alice's, its thumbnail queued, and a
// Worker that can be away.
func awayLibrary(t *testing.T) (service *photos.Service, worker *awayDecoder, clock *clocktest.Clock, db *sql.DB, heic photos.Asset) {
	t.Helper()
	worker, clock = &awayDecoder{}, newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service = openAI(t, root, photos.Options{Now: clock.Now, Media: worker})
	private, _ := libraries(t, service, alice)
	heic = importPhoto(t, service, alice, private.ID, "", "IMG_0001.HEIC", heicBytes(1))
	return service, worker, clock, catalogDB(t, root), heic
}

func thumbnailOf(t *testing.T, service *photos.Service, asset photos.Asset) photos.ThumbnailState {
	t.Helper()
	got, err := service.Get(context.Background(), alice, asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	return got.Thumbnail
}

const jobRows = "SELECT derivation, state, attempts, error_class FROM jobs"

// The failure scenario of issue #168: the worker is away for longer than a
// job's three attempts would last, while HEIC photos arrive. The detector's
// input is rendered from the original again, and waits the same way.
func TestThumbnailsAndAIWaitForAMediaWorkerThatIsAway(t *testing.T) {
	ctx := context.Background()
	service, worker, clock, db, heic := awayLibrary(t)
	away := []error{
		fmt.Errorf("%w: dial unix /run/a-nas-ffmpeg/ffmpeg.sock: connect: no such file or directory", ffmpegworker.ErrUnavailable),
		fmt.Errorf("%w: EOF", ffmpegworker.ErrUnavailable), // systemd dropped the connection
		ffmpegworker.ErrBusy,
		fmt.Errorf("%w: decoder is unavailable", ffmpegworker.ErrUnavailable),
	}
	// The Worker finds no faces, so their job stays.
	const jobs = jobRows + " WHERE derivation <> 'faces/v1'"
	waitsAndRuns := func(waiting string, process func() (bool, error)) {
		t.Helper()
		worker.fail(away...)
		for range away {
			// The second time, the job is not due before a minute is over.
			for range 2 {
				if ok, err := process(); ok || err != nil {
					t.Fatalf("a round while the worker is away = %v, %v; want the job to wait", ok, err)
				}
			}
			if got := stored(t, db, jobs); got != waiting {
				t.Fatalf("jobs while the worker is away = %s, want %s", got, waiting)
			}
			clock.Advance(time.Minute)
		}
		if ok, err := process(); !ok || err != nil {
			t.Fatalf("a round once the worker is back = %v, %v", ok, err)
		}
	}
	waitsAndRuns("thumbnail/v1|pending|0|", func() (bool, error) { return service.ProcessMediaJob(ctx) })
	if got := thumbnailOf(t, service, heic); got != photos.ThumbnailReady {
		t.Fatalf("thumbnail after the worker came back = %q", got)
	}
	detector, gate := newDetectingEmbedder(), &fakeGate{open: true}
	// The vector reads the thumbnail; the detection comes after it.
	if ok, err := service.ProcessAIJob(ctx, detector, gate); !ok || err != nil {
		t.Fatalf("the vector's round = %v, %v", ok, err)
	}
	waitsAndRuns("objects/v1|pending|0|", func() (bool, error) { return service.ProcessAIJob(ctx, detector, gate) })
	if got := stored(t, db, jobs); got != "" {
		t.Fatalf("jobs left = %s", got)
	}
}

// A decode that failed midway spends the job's attempts. An original that
// keeps killing the worker does not come back at the next start; one that
// ran out of time does.
func TestADecodeThatFailsMidwaySpendsTheAttempts(t *testing.T) {
	ctx := context.Background()
	stopped, timedOut := fmt.Errorf("%w: EOF", ffmpegworker.ErrInterrupted), fmt.Errorf("%w: timed out", ffmpegworker.ErrFailed)
	for name, test := range map[string]struct {
		failures  []error
		class     string
		recovery  photos.JobRecovery
		thumbnail photos.ThumbnailState
	}{
		"the worker stopped": {[]error{stopped, stopped, stopped}, "interrupted", photos.JobRecovery{}, photos.ThumbnailFailed},
		"timed out":          {[]error{timedOut, context.DeadlineExceeded, timedOut}, "io", photos.JobRecovery{Requeued: 1}, photos.ThumbnailReady},
	} {
		t.Run(name, func(t *testing.T) {
			service, worker, clock, db, heic := awayLibrary(t)
			worker.fail(test.failures...)
			for i, state := range []string{"pending", "pending", "failed"} {
				if ok, err := service.ProcessMediaJob(ctx); !ok || err != nil {
					t.Fatalf("attempt %d = %v, %v", i+1, ok, err)
				}
				if got, want := stored(t, db, jobRows), fmt.Sprintf("thumbnail/v1|%s|%d|%s", state, i+1, test.class); got != want {
					t.Fatalf("job after attempt %d = %s, want %s", i+1, got, want)
				}
				clock.Advance(5 * time.Minute)
			}
			if got := thumbnailOf(t, service, heic); got != photos.ThumbnailFailed {
				t.Fatalf("thumbnail = %q, want failed", got)
			}
			if recovery, err := service.RecoverJobs(ctx); err != nil || recovery != test.recovery {
				t.Fatalf("RecoverJobs() = %+v, %v; want %+v", recovery, err, test.recovery)
			}
			processAll(t, service)
			if got := thumbnailOf(t, service, heic); got != test.thumbnail {
				t.Fatalf("thumbnail after the start = %q, want %s", got, test.thumbnail)
			}
		})
	}
}

func TestStoppingGivesTheJobBackWithItsAttempt(t *testing.T) {
	service, worker, _, db, _ := awayLibrary(t)
	ctx, cancel := context.WithCancel(context.Background())
	worker.during = func(called context.Context) {
		cancel()
		<-called.Done()
	}
	if ok, err := service.ProcessMediaJob(ctx); ok || err != nil {
		t.Fatalf("ProcessMediaJob() while stopping = %v, %v", ok, err)
	}
	if got := stored(t, db, jobRows); got != "thumbnail/v1|pending|0|" {
		t.Fatalf("job after stopping = %s; want pending with its attempt", got)
	}
}

// A crash cut off one job on its first attempt and one on its last; a third
// failed on storage before.
func TestRecoverJobsResumesWhatACrashLeftAndRetriesStorageFaults(t *testing.T) {
	service, clock, root := newService(t)
	private, _ := libraries(t, service, alice)
	db := catalogDB(t, root)
	lease := clock.Now().Add(5 * time.Minute).UTC().Format("2006-01-02T15:04:05.000000000Z")
	for i, left := range []string{"state = 'running', attempts = 1", "state = 'running', attempts = 3", "state = 'failed', attempts = 3, error_class = 'io'"} {
		asset := importPhoto(t, service, alice, private.ID, "", fmt.Sprintf("%d.png", i), encodePNG(40+uint8(i)))
		change(t, db, "UPDATE jobs SET lease_until = ?, "+left+" WHERE object_id = (SELECT object_id FROM assets WHERE id = ?)", lease, asset.ID)
	}
	recovery, err := service.RecoverJobs(context.Background())
	if err != nil || recovery != (photos.JobRecovery{Resumed: 1, Requeued: 1}) {
		t.Fatalf("RecoverJobs() = %+v, %v", recovery, err)
	}
	// Both run now, not once the lease would have run out.
	if processed := processAll(t, service); processed != 2 {
		t.Fatalf("processed %d jobs after recovery, want 2", processed)
	}
	if got := stored(t, db, jobRows+" WHERE derivation = 'thumbnail/v1'"); got != "thumbnail/v1|failed|3|interrupted" {
		t.Fatalf("jobs left = %s; want the one cut off on its last attempt, failed as interrupted", got)
	}
}
