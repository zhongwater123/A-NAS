package photos_test

import (
	"bytes"
	"context"
	"image/jpeg"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// renderThumbnails runs the media jobs until none is left, as the photo
// service does in the background.
func renderThumbnails(t *testing.T, service *photos.Service) {
	t.Helper()
	for {
		more, err := service.ProcessMediaJob(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if !more {
			return
		}
	}
}

func screenMemory(t *testing.T, service *photos.Service) *photos.ScreenMemory {
	t.Helper()
	got, err := service.ScreenMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// The public screens show a memory only of a library its owner put on them,
// keep to every member's decisions, leave out faces in the morning, and get
// the cover as a thumbnail; nothing of the screens changes the library.
func TestTheScreensShowOnlyWhatOwnersPutOnThem(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	mine, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	private := importDay(t, service, namedAlice, mine.ID, 10,
		"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg", "IMG_20241008_101500.jpg")
	importDay(t, service, namedBob, shared.ID, 120,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg", "IMG_20231008_090300.jpg")
	renderThumbnails(t, service)
	runPass(t, service)
	clock.Set(time.Date(2026, 10, 8, 15, 0, 0, 0, time.UTC))

	if got := screenMemory(t, service); got != nil {
		t.Fatalf("before any owner allowed it: %+v", got.Memory)
	}
	on, off := true, false
	if _, err := service.SetSwitches(ctx, namedAlice, mine.ID, photos.LibrarySwitches{PublicScreens: &on}); err != nil {
		t.Fatal(err)
	}
	got := screenMemory(t, service)
	if got == nil || got.LibraryID != mine.ID || got.Key != "on_this_day:10-08:2024" || got.Photos != len(private) {
		t.Fatalf("alice's library on the screens: %+v", got)
	}
	if _, err := jpeg.Decode(bytes.NewReader(got.Cover)); err != nil || got.CoverID == "" {
		t.Fatalf("the cover %s is no JPEG: %v", got.CoverID, err)
	}

	// The shared library too: each library's best, the higher score wins.
	admin := namedBob
	admin.Admin = true
	if _, err := service.SetSwitches(ctx, admin, shared.ID, photos.LibrarySwitches{PublicScreens: &on}); err != nil {
		t.Fatal(err)
	}
	both := screenMemory(t, service)
	if both == nil {
		t.Fatal("no memory with both libraries on the screens")
	}
	// A member hiding the shared memory hides it from the screens for all;
	// alice's own decision on hers does the same.
	if both.LibraryID == shared.ID {
		if _, err := service.RecordMemoryAction(ctx, namedBob, shared.ID, both.Key, photos.MemoryAction{Kind: "hide"}); err != nil {
			t.Fatal(err)
		}
		if again := screenMemory(t, service); again == nil || again.LibraryID != mine.ID {
			t.Fatalf("after bob hid the shared memory: %+v", again)
		}
	} else if _, err := service.RecordMemoryAction(ctx, namedAlice, mine.ID, both.Key, photos.MemoryAction{Kind: "hide"}); err != nil {
		t.Fatal(err)
	} else if again := screenMemory(t, service); again == nil || again.LibraryID != shared.ID {
		t.Fatalf("after alice hid hers: %+v", again)
	}

	// Turned off, nothing.
	for _, lib := range []struct {
		p  photos.Principal
		id string
	}{{namedAlice, mine.ID}, {admin, shared.ID}} {
		if _, err := service.SetSwitches(ctx, lib.p, lib.id, photos.LibrarySwitches{PublicScreens: &off}); err != nil {
			t.Fatal(err)
		}
	}
	if got := screenMemory(t, service); got != nil {
		t.Errorf("after the owners took them off: %+v", got.Memory)
	}
}

// In the morning a photo with a face stays off the screens: the cover moves
// to one without, and a memory of faces alone waits for the afternoon.
func TestTheScreensLeaveFacesOutInTheMorning(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	_, shared := libraries(t, service, namedAlice)
	ours := importDay(t, service, namedBob, shared.ID, 120,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg", "IMG_20231008_090300.jpg")
	renderThumbnails(t, service)
	runPass(t, service)
	admin := namedBob
	admin.Admin = true
	on := true
	if _, err := service.SetSwitches(ctx, admin, shared.ID, photos.LibrarySwitches{PublicScreens: &on}); err != nil {
		t.Fatal(err)
	}
	clock.Set(time.Date(2026, 10, 8, 15, 0, 0, 0, time.UTC))
	afternoon := screenMemory(t, service)
	if afternoon == nil {
		t.Fatal("no memory in the afternoon")
	}
	// Faces on the cover and on two others.
	faces := map[string]bool{afternoon.CoverID: true}
	for _, a := range ours {
		if len(faces) < 3 {
			faces[a.ID] = true
		}
	}
	for id := range faces {
		if err := service.AddPersonFace(ctx, id, "person:at-the-table", false); err != nil {
			t.Fatal(err)
		}
	}
	clock.Set(time.Date(2026, 10, 8, photos.MorningFrom+1, 0, 0, 0, time.UTC))
	morning := screenMemory(t, service)
	if morning == nil || faces[morning.CoverID] || morning.Photos != len(ours)-len(faces) {
		t.Fatalf("the morning's memory with %d faces among %d photos: %+v", len(faces), len(ours), morning)
	}
	for _, a := range ours {
		if !faces[a.ID] {
			if err := service.AddPersonFace(ctx, a.ID, "person:at-the-table", false); err != nil {
				t.Fatal(err)
			}
		}
	}
	if got := screenMemory(t, service); got != nil {
		t.Errorf("a memory of faces alone in the morning: %+v", got.Memory)
	}
	clock.Set(time.Date(2026, 10, 8, photos.MorningUntil, 0, 0, 0, time.UTC))
	if got := screenMemory(t, service); got == nil || got.Photos != len(ours) {
		t.Errorf("at %d:00: %+v", photos.MorningUntil, got)
	}
}
