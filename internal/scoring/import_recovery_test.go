//go:build linux

package scoring

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/filesystem"
)

type countingImportSource struct {
	Photos
	name  string
	scans atomic.Int32
}

func (p *countingImportSource) Scan(ctx context.Context, name string, skip filesystem.ScanSkip) ([]filesystem.ScanEntry, error) {
	if filepath.Base(name) == p.name {
		p.scans.Add(1)
	}
	return p.Photos.Scan(ctx, name, skip)
}

func TestSourceOrFileRemovedAfterScan(t *testing.T) {
	for _, wholeSource := range []bool{false, true} {
		t.Run(map[bool]string{false: "file", true: "directory"}[wholeSource], func(t *testing.T) {
			h := newHarness(t)
			ctx := t.Context()
			source := filepath.Join(h.photos, "Camera")
			file := filepath.Join(source, "sample.jpg")
			write(t, file, jpegPicture(t, 16, 12, 42))
			batch, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{
				Name: "Camera", Source: "Camera", Required: 1, Dimensions: []string{Overall},
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := h.store.importStep(ctx, nil); err != nil {
				t.Fatal(err)
			}
			moved := file
			if wholeSource {
				moved = source
			}
			if err := os.Rename(moved, moved+".away"); err != nil {
				t.Fatal(err)
			}
			_, err = h.store.importStep(ctx, nil)
			if wholeSource {
				var unavailable *unlistedSourceError
				if !errors.As(err, &unavailable) || unavailable.batch != batch.ID {
					t.Fatalf("missing source: %v", err)
				}
				if err := os.Rename(moved+".away", moved); err != nil {
					t.Fatal(err)
				}
				_, err = h.store.importStep(ctx, nil)
			}
			if err != nil {
				t.Fatal(err)
			}
			got, err := h.store.Batch(ctx, batch.ID)
			if err != nil || (wholeSource && got.Imported != 1) || (!wholeSource && got.Skipped != 1) {
				t.Fatalf("after source change: %+v, %v", got, err)
			}
		})
	}
}

func TestMissingImportSourceDoesNotHoldOtherBatches(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := newHarness(t)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		const older = "Older"
		const newer = "Newer"
		makeBatch := func(name string, shade uint8) Batch {
			t.Helper()
			write(t, filepath.Join(h.photos, name, "sample.jpg"), jpegPicture(t, 16, 12, shade))
			b, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{
				Name: name, Source: name, Required: 1, Dimensions: []string{Overall},
			})
			if err != nil {
				t.Fatal(err)
			}
			h.clock.Advance(time.Second)
			return b
		}
		first, second := makeBatch(older, 29), makeBatch(newer, 170)
		h.raters(t, "synthetic-rater")
		// The administrator's original folder existed when the batch was accepted.
		// It is temporarily moved before the import worker can list it.
		from := filepath.Join(h.photos, older)
		moved := filepath.Join(h.photos, "_moved")
		if err := os.Rename(from, moved); err != nil {
			t.Fatal(err)
		}
		sources := &countingImportSource{Photos: h.store.photos, name: older}
		h.store.photos = sources

		// The worker scans immediately on start; discard the already pending wake
		// from batch creation so the test observes only the scheduled retry.
		<-h.store.wake
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.store.runImports(ctx)
		}()
		defer func() { cancel(); <-done }()
		synctest.Wait()

		lookup := func(id string) Batch {
			t.Helper()
			b, err := h.store.Batch(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
		if got := lookup(first.ID); got.State != "importing" || got.ID != first.ID || got.Files != 0 || got.Skipped != 0 {
			t.Errorf("temporarily missing batch = %+v; want same pending batch with no files skipped", got)
		}
		if scans := sources.scans.Load(); scans != 1 {
			t.Errorf("first source checks in the same round=%d; want 1", scans)
		}
		wasRated := false
		if got := lookup(second.ID); got.State != "open" || got.Photos != 1 || got.Imported != 1 {
			t.Errorf("healthy later batch = %+v; want open with 1 imported photo while older source is missing", got)
		} else {
			claims, _, err := h.store.Claim(ctx, second.ID, "synthetic-rater")
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim from healthy batch: %+v, %v", claims, err)
			}
			if got, err := h.store.Submit(ctx, claims[0].Token, "synthetic-rater", score(4)); err != nil || got.Rated != 1 {
				t.Fatalf("answer healthy batch: %+v, %v", got, err)
			}
			wasRated = true
		}

		time.Sleep(29 * time.Second)
		if err := os.Rename(moved, from); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if scans := sources.scans.Load(); scans != 1 {
			t.Errorf("first source retried before the usual tick: %d checks", scans)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if got := lookup(first.ID); got.State != "open" || got.ID != first.ID || got.Photos != 1 || got.Imported != 1 || got.Skipped != 0 {
			t.Errorf("restored source batch = %+v; want original batch open with one photo", got)
		}
		if scans := sources.scans.Load(); scans != 2 {
			t.Errorf("source checks after first retry period = %d; want initial check and one retry", scans)
		}
		if got := lookup(second.ID); wasRated && (got.State != "open" || got.Photos != 1 || got.Answers != 1 || got.Complete != 1) {
			t.Errorf("other batch changed after source recovery: %+v", got)
		}
	})
}
