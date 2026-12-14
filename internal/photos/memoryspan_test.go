package photos_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

func ids(assets ...[]photos.Asset) []string {
	var out []string
	for _, list := range assets {
		for _, asset := range list {
			out = append(out, asset.ID)
		}
	}
	return out
}

// A baby's memory is picked only out of the shared library's photos the
// caller sees, taken in the span, by the daily pass's rules: the family
// center names a channel's photos and learns only which were picked.
func TestASpanPicksOnlyTheSharedPhotosOfItsDays(t *testing.T) {
	ctx := context.Background()
	service := spanService(t, true)
	mine, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	month := importDay(t, service, namedBob, shared.ID, 40,
		"IMG_20241003_100000.jpg", "IMG_20241009_110000.jpg", "IMG_20241015_120000.jpg",
		"IMG_20241021_130000.jpg", "IMG_20241031_235900.jpg")
	before := importDay(t, service, namedBob, shared.ID, 140, "IMG_20240930_235900.jpg")
	after := importDay(t, service, namedBob, shared.ID, 160, "IMG_20241101_000000.jpg")
	screenshot := importDay(t, service, namedBob, shared.ID, 180, "Screenshot_20241012_090000.png")
	trashed := importDay(t, service, namedBob, shared.ID, 200, "IMG_20241018_080000.jpg")
	private := importDay(t, service, namedAlice, mine.ID, 220, "IMG_20241005_100000.jpg", "IMG_20241006_100000.jpg")
	if _, err := service.Trash(ctx, namedBob, trashed[0].ID); err != nil {
		t.Fatal(err)
	}
	october := photos.SpanRequest{From: "2024-10-01", To: "2024-11-01",
		AssetIDs: append(ids(month, before, after, screenshot, trashed, private), "photo:missing")}

	got, err := service.SelectSpan(ctx, namedAlice, october)
	if err != nil || got == nil {
		t.Fatalf("SelectSpan = %+v, %v", got, err)
	}
	if !slices.Equal(got.Picks, ids(month)) || !slices.Contains(got.Picks, got.CoverID) {
		t.Fatalf("picks %v cover %s; want the month's shared photos %v in capture order", got.Picks, got.CoverID, ids(month))
	}
	// The private photos alice sees change nothing: the family is shown it.
	without, err := service.SelectSpan(ctx, namedAlice, photos.SpanRequest{From: october.From, To: october.To, AssetIDs: ids(month)})
	if err != nil || without == nil || !slices.Equal(without.Picks, got.Picks) || without.CoverID != got.CoverID {
		t.Fatalf("named only the shared photos: %+v, %v; want %+v", without, err, got)
	}

	// Too few photos in the span is no memory.
	if few, err := service.SelectSpan(ctx, namedAlice, photos.SpanRequest{From: "2024-10-01", To: "2024-10-10",
		AssetIDs: ids(month)}); err != nil || few != nil {
		t.Fatalf("two photos in the span: %+v, %v", few, err)
	}
	// Days that make no span, too many photos, and callers who read no
	// memories are refused.
	for _, bad := range []photos.SpanRequest{{From: "2024-11-01", To: "2024-11-01"}, {From: "2024-10", To: "2024-11-01"}} {
		if _, err := service.SelectSpan(ctx, namedAlice, bad); !errors.Is(err, photos.ErrInvalidSpan) {
			t.Errorf("span %+v error = %v", bad, err)
		}
	}
	if _, err := service.SelectSpan(ctx, namedAlice, photos.SpanRequest{From: october.From, To: october.To,
		AssetIDs: make([]string, photos.MaxSpanPhotos+1)}); !errors.Is(err, photos.ErrTooManyIDs) {
		t.Errorf("too many photos error = %v", err)
	}
	assistant := namedAlice
	assistant.Assistant = true
	if _, err := service.SelectSpan(ctx, assistant, october); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("the assistant's span error = %v", err)
	}

	// With memories off on the shared library there is none.
	admin := namedBob
	admin.Admin = true
	off := false
	if _, err := service.SetSwitches(ctx, admin, shared.ID, photos.LibrarySwitches{Memories: &off}); err != nil {
		t.Fatal(err)
	}
	if none, err := service.SelectSpan(ctx, namedAlice, october); err != nil || none != nil {
		t.Fatalf("memories off: %+v, %v", none, err)
	}
}

// spanService is a photo service with the babies' memories on trial or, as
// the product runs until they pass their owner review, off.
func spanService(t *testing.T, trial bool) *photos.Service {
	t.Helper()
	clock := clocktest.New(time.Date(2026, 10, 8, 5, 0, 0, 0, time.UTC))
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"),
		photos.Options{Now: clock.Now, Location: time.UTC, DisableCapacityReserve: true, MemoryTrial: trial})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service
}

// Until the babies' memories pass their owner review the product picks
// none: the family center is told there is no memory.
func TestTheProductPicksNoSpanUntilReviewed(t *testing.T) {
	ctx := context.Background()
	service := spanService(t, false)
	_, shared := libraries(t, service, namedAlice)
	month := importDay(t, service, namedAlice, shared.ID, 40,
		"IMG_20241003_100000.jpg", "IMG_20241009_110000.jpg", "IMG_20241015_120000.jpg")
	got, err := service.SelectSpan(ctx, namedAlice, photos.SpanRequest{From: "2024-10-01", To: "2024-11-01", AssetIDs: ids(month)})
	if err != nil || got != nil {
		t.Fatalf("SelectSpan = %+v, %v; want no memory", got, err)
	}
	// What the caller may ask is checked first, as with the trial.
	assistant := namedAlice
	assistant.Assistant = true
	if _, err := service.SelectSpan(ctx, assistant, photos.SpanRequest{From: "2024-10-01", To: "2024-11-01"}); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("the assistant: %v", err)
	}
}
