package photos_test

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// The owner review reads the stories on trial each reviewer saw since a
// day, as the app showed them, and only while the library tries them.
func TestTheReviewReadsTheStoriesOnTrialAsTheReviewerSawThem(t *testing.T) {
	ctx := context.Background()
	service, _ := memoryService(t)
	mine, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	day := importDay(t, service, namedAlice, mine.ID, 10,
		"IMG_20231008_100000.jpg", "IMG_20231008_100500.jpg", "IMG_20231008_101000.jpg", "IMG_20231008_101500.jpg")
	ours := importDay(t, service, namedBob, shared.ID, 120,
		"IMG_20230701_090000.jpg", "IMG_20230701_090100.jpg", "IMG_20230701_090200.jpg")
	runPass(t, service)
	since := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	for _, s := range []struct{ library, day, key string }{
		{mine.ID, "2026-10-08", "theme:snow:2023"},
		{mine.ID, "2026-10-01", "theme:sea:2023"},
		{mine.ID, "2026-08-01", "theme:boat:2023"},
	} {
		if err := service.PutStory(ctx, s.library, s.day, s.key, "theme", ids(day)[:3]); err != nil {
			t.Fatal(err)
		}
	}
	if err := service.PutStoryTitle(ctx, mine.ID, "theme:sea:2023", "海边的一天"); err != nil {
		t.Fatal(err)
	}
	if err := service.PutStory(ctx, shared.ID, "2026-10-08", "theme:cake:2023", "theme", ids(ours)); err != nil {
		t.Fatal(err)
	}
	review := func(p photos.Principal, library string) []photos.ReviewMemory {
		t.Helper()
		got, err := service.ReviewMemories(ctx, p, library, since)
		if err != nil {
			t.Fatalf("ReviewMemories(%s, %s): %v", p.UserID, library, err)
		}
		return got
	}

	if got := review(namedAlice, mine.ID); len(got) != 0 {
		t.Fatalf("before the trial: %+v", got)
	}
	tryMemories(t, service, mine.ID, true)
	tryMemories(t, service, shared.ID, true)
	got := review(namedAlice, mine.ID)
	if len(got) != 2 || got[0].Key != "theme:sea:2023" || got[1].Key != "theme:snow:2023" {
		t.Fatalf("on trial: %+v; want the two themes since 09-01, oldest first, and nothing else", got)
	}
	if got[0].Title != "海边的一天" || got[0].TitleSource != "model" {
		t.Fatalf("local AI's title: %q from %q", got[0].Title, got[0].TitleSource)
	}
	if !strings.HasPrefix(got[1].Title, "2023 年的") || got[1].Why != "你拍过不少这类照片" || got[1].TitleSource != "template" {
		t.Fatalf("the template: %q, %q from %q", got[1].Title, got[1].Why, got[1].TitleSource)
	}
	for _, m := range got {
		if len(m.Photos) != 3 || m.Photos[0].ID != m.CoverID {
			t.Fatalf("%s photos: %+v, cover %s", m.Key, m.Photos, m.CoverID)
		}
		for _, p := range m.Photos {
			if len(p.Object) != 64 || p.File != filepath.Join("objects", p.Object[0:2], p.Object[2:4], p.Object) {
				t.Fatalf("%s photo %s: object %q in %q", m.Key, p.ID, p.Object, p.File)
			}
		}
	}

	if got := review(sharedAdmin, shared.ID); len(got) != 1 || got[0].Key != "theme:cake:2023" {
		t.Fatalf("the shared library for an administrator: %+v", got)
	}
	if got := review(namedAlice, shared.ID); len(got) != 0 {
		t.Fatalf("a member who may not switch the shared library's trial reviews it: %+v", got)
	}
	libs, err := service.TrialLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := []photos.TrialLibrary{{ID: mine.ID, Kind: photos.LibraryKindPrivate, Owner: namedAlice.UserID},
		{ID: shared.ID, Kind: photos.LibraryKindShared}}
	if len(libs) != 2 || libs[0] != want[0] || libs[1] != want[1] {
		t.Fatalf("libraries on trial: %+v; want %+v", libs, want)
	}

	tryMemories(t, service, mine.ID, false)
	if got := review(namedAlice, mine.ID); len(got) != 0 {
		t.Fatalf("trial off: %+v", got)
	}
	if libs, err := service.TrialLibraries(ctx); err != nil || len(libs) != 1 || libs[0].ID != shared.ID {
		t.Fatalf("libraries on trial after one stopped: %+v, %v", libs, err)
	}
}
