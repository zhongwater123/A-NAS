package photos_test

import (
	"context"
	"errors"
	"slices"
	"testing"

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
	service, _ := memoryService(t)
	mine, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	tryMemories(t, service, shared.ID, true)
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

	// With memories off on the shared library it picks none.
	off := false
	if _, err := service.SetSwitches(ctx, sharedAdmin, shared.ID, photos.LibrarySwitches{Memories: &off}); err != nil {
		t.Fatal(err)
	}
	if none, err := service.SelectSpan(ctx, namedAlice, october); !errors.Is(err, photos.ErrSpansOff) || none != nil {
		t.Fatalf("memories off: %+v, %v", none, err)
	}
}

// sharedAdmin is an administrator, who sets the shared library's switches.
var sharedAdmin = photos.Principal{UserID: namedBob.UserID, Username: namedBob.Username, Admin: true}

// tryMemories turns the memories on trial on or off in a library, as its
// owner or, for the shared library, an administrator.
func tryMemories(t *testing.T, service *photos.Service, libraryID string, on bool) {
	t.Helper()
	for _, p := range []photos.Principal{sharedAdmin, namedAlice} {
		if lib, err := service.SetSwitches(context.Background(), p, libraryID, photos.LibrarySwitches{MemoryTrial: &on}); err == nil {
			if lib.MemoryTrial != on {
				t.Fatalf("the library says trial %v, want %v", lib.MemoryTrial, on)
			}
			return
		}
	}
	t.Fatalf("no one could set the trial of %s", libraryID)
}

// Until the babies' memories pass their owner review the shared library
// picks none unless it tries them; an administrator turns the trial on.
func TestTheSharedLibraryPicksSpansOnlyOnTrial(t *testing.T) {
	ctx := context.Background()
	service, _ := memoryService(t)
	_, shared := libraries(t, service, namedAlice)
	month := importDay(t, service, namedAlice, shared.ID, 40,
		"IMG_20241003_100000.jpg", "IMG_20241009_110000.jpg", "IMG_20241015_120000.jpg")
	october := photos.SpanRequest{From: "2024-10-01", To: "2024-11-01", AssetIDs: ids(month)}
	if got, err := service.SelectSpan(ctx, namedAlice, october); !errors.Is(err, photos.ErrSpansOff) || got != nil {
		t.Fatalf("not on trial: %+v, %v", got, err)
	}
	// What the caller may ask is checked first.
	assistant := namedAlice
	assistant.Assistant = true
	if _, err := service.SelectSpan(ctx, assistant, october); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("the assistant: %v", err)
	}
	on := true
	if _, err := service.SetSwitches(ctx, namedAlice, shared.ID, photos.LibrarySwitches{MemoryTrial: &on}); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("a member turned the shared library's trial on: %v", err)
	}
	// Asked with no photos it only says whether it picks them.
	probe := photos.SpanRequest{From: october.From, To: october.To}
	if _, err := service.SelectSpan(ctx, namedAlice, probe); !errors.Is(err, photos.ErrSpansOff) {
		t.Fatalf("probed, not on trial: %v", err)
	}
	tryMemories(t, service, shared.ID, true)
	if got, err := service.SelectSpan(ctx, namedAlice, october); err != nil || got == nil || !slices.Equal(got.Picks, ids(month)) {
		t.Fatalf("on trial: %+v, %v", got, err)
	}
	if got, err := service.SelectSpan(ctx, namedAlice, probe); err != nil || got != nil {
		t.Fatalf("probed on trial: %+v, %v", got, err)
	}
	tryMemories(t, service, shared.ID, false)
	if _, err := service.SelectSpan(ctx, namedAlice, october); !errors.Is(err, photos.ErrSpansOff) {
		t.Fatalf("trial off again: %v", err)
	}
}

// A library's trial makes its memories again for today, and while it is off
// the stories of the kinds on trial already made are not shown.
func TestTheTrialRemakesTodayAndHidesItsKindsWhenOff(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	mine, _ := libraries(t, service, namedAlice)
	photosOfDay := importDay(t, service, namedAlice, mine.ID, 10,
		"IMG_20231008_100000.jpg", "IMG_20231008_100500.jpg", "IMG_20231008_101000.jpg", "IMG_20231008_101500.jpg")
	runPass(t, service)
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran != 0 {
		t.Fatalf("a second pass the same day ran %d, %v", ran, err)
	}
	before, err := service.Memories(ctx, namedAlice, "")
	if err != nil || len(before) == 0 {
		t.Fatalf("memories before the trial: %v, %v", before, err)
	}
	tryMemories(t, service, mine.ID, true)
	if until, err := service.Memories(ctx, namedAlice, ""); err != nil || len(until) != len(before) {
		t.Fatalf("until the pass made them again: %v, %v; want the %d made", until, err, len(before))
	}
	if ran, err := service.RunMemories(ctx, nil); err != nil || ran != 1 {
		t.Fatalf("after the trial came on the pass ran %d, %v; want today made again", ran, err)
	}
	day := clock.Now().Format("2006-01-02")
	if err := service.PutStory(ctx, mine.ID, day, "theme:label:test", "theme", ids(photosOfDay)[:3]); err != nil {
		t.Fatal(err)
	}
	shown := func() []string {
		t.Helper()
		listed, err := service.Memories(ctx, namedAlice, "")
		if err != nil {
			t.Fatal(err)
		}
		var kinds []string
		for _, m := range listed {
			kinds = append(kinds, m.Kind)
		}
		return kinds
	}
	if kinds := shown(); !slices.Contains(kinds, "theme") || !slices.Contains(kinds, "on_this_day") {
		t.Fatalf("on trial: %v", kinds)
	}
	tryMemories(t, service, mine.ID, false)
	if kinds := shown(); slices.Contains(kinds, "theme") || !slices.Contains(kinds, "on_this_day") {
		t.Fatalf("trial off: %v", kinds)
	}
	if listed, _ := libraries(t, service, namedAlice); listed.MemoryTrial {
		t.Fatalf("the library lists trial on: %+v", listed)
	}
}
