package photos_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// The reminder: today's best memory in the day's hours only, the same one
// all day, none for a member who turned it off; and the public screens'
// switch, which only the library's owner (an administrator for the shared
// one) sets, and which an exit asks for.
func TestTheReminderAndThePublicScreensSwitch(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	mine, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	importDay(t, service, namedAlice, mine.ID, 10,
		"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg", "IMG_20241008_101500.jpg")
	runPass(t, service)

	// 05:00: too early.
	if got, err := service.MemoryReminder(ctx, namedAlice); err != nil || got != nil {
		t.Fatalf("at 05:00: %+v, %v", got, err)
	}
	clock.Set(time.Date(2026, 10, 8, 9, 30, 0, 0, time.UTC))
	first, err := service.MemoryReminder(ctx, namedAlice)
	if err != nil || first == nil || first.Key != "on_this_day:10-08:2024" {
		t.Fatalf("at 09:30: %+v, %v", first, err)
	}
	clock.Set(time.Date(2026, 10, 8, 20, 59, 0, 0, time.UTC))
	if again, err := service.MemoryReminder(ctx, namedAlice); err != nil || again == nil || again.Key != first.Key {
		t.Errorf("later the same day: %+v, %v", again, err)
	}
	clock.Set(time.Date(2026, 10, 8, 21, 0, 0, 0, time.UTC))
	if late, err := service.MemoryReminder(ctx, namedAlice); err != nil || late != nil {
		t.Errorf("at 21:00: %+v, %v", late, err)
	}
	// Bob reads no memory of alice's library, so gets none.
	clock.Set(time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC))
	if got, err := service.MemoryReminder(ctx, namedBob); err != nil || got != nil {
		t.Errorf("bob: %+v, %v", got, err)
	}
	// Off, no reminder; the setting is alice's own.
	if settings, err := service.MemorySettingsOf(ctx, namedAlice); err != nil || !settings.Reminders {
		t.Fatalf("default settings %+v, %v", settings, err)
	}
	if _, err := service.SetMemorySettings(ctx, namedAlice, photos.MemorySettings{Reminders: false}); err != nil {
		t.Fatal(err)
	}
	if got, err := service.MemoryReminder(ctx, namedAlice); err != nil || got != nil {
		t.Errorf("turned off: %+v, %v", got, err)
	}
	if settings, err := service.MemorySettingsOf(ctx, namedBob); err != nil || !settings.Reminders {
		t.Errorf("bob's settings %+v, %v", settings, err)
	}
	assistant := namedAlice
	assistant.Assistant = true
	if _, err := service.MemorySettingsOf(ctx, assistant); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("the assistant read the settings: %v", err)
	}

	// The public screens: off until the owner turns them on.
	if listed, err := service.SurfaceMemories(ctx, namedAlice, "", photos.SurfaceCompanion); err != nil || len(listed) != 0 {
		t.Fatalf("on the companion before the owner allowed it: %v, %v", memoryKeys(listed), err)
	}
	on := true
	if _, err := service.SetSwitches(ctx, namedBob, mine.ID, photos.LibrarySwitches{PublicScreens: &on}); err == nil {
		t.Error("bob put alice's library on the public screens")
	}
	if _, err := service.SetSwitches(ctx, namedBob, shared.ID, photos.LibrarySwitches{PublicScreens: &on}); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("a member who is no administrator set the shared library's: %v", err)
	}
	lib, err := service.SetSwitches(ctx, namedAlice, mine.ID, photos.LibrarySwitches{PublicScreens: &on})
	if err != nil || !lib.PublicScreens {
		t.Fatalf("alice turning hers on: %+v, %v", lib, err)
	}
	if listed, err := service.SurfaceMemories(ctx, namedAlice, "", photos.SurfaceCompanion); err != nil || len(listed) != 1 {
		t.Errorf("on the companion once allowed: %v, %v", memoryKeys(listed), err)
	}
	// The year's memories hold today's; another year has none.
	if year, err := service.YearMemories(ctx, namedAlice, 2026); err != nil || len(year) != 1 || year[0].Key != first.Key {
		t.Errorf("2026: %v, %v", memoryKeys(year), err)
	}
	if year, err := service.YearMemories(ctx, namedAlice, 2025); err != nil || len(year) != 0 {
		t.Errorf("2025: %v, %v", memoryKeys(year), err)
	}
	if _, err := service.SurfaceMemories(ctx, namedAlice, "", "screensaver"); !errors.Is(err, photos.ErrInvalidMemorySurface) {
		t.Errorf("an unknown surface: %v", err)
	}
}
