package photos_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// The privacy gate (docs/specs/photo-memories.md, gate ①) as a Go test, after
// ai/eval/memories_controls.py: the clock walks through a year, the daily
// pass runs each morning, and every member reads every memory it is shown.
// Members change their minds along the way: a person is hidden, photos go to
// the trash, a photo is taken out of the memories, a memory is
// hidden, a photo is found sensitive. Not one read may show what the
// controls leave out, and the year must show memories at all.

// numberedJPEG is a small JPEG distinct for each n.
func numberedJPEG(t *testing.T, n int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for x := range 8 {
		for y := range 6 {
			img.Set(x, y, color.RGBA{R: uint8(n), G: uint8(n >> 8), B: uint8(x * 30), A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, img, &jpeg.Options{Quality: 100}); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

type gateLibrary struct {
	id     string
	assets []photos.Asset
}

// gateBursts imports, for each month of the years, one morning of six photos
// (an event, and an "on this day" a year on) into the library.
func gateBursts(t *testing.T, service *photos.Service, p photos.Principal, library string, years []int, day, offset int) gateLibrary {
	t.Helper()
	out := gateLibrary{id: library}
	n := offset
	for _, year := range years {
		for month := 1; month <= 12; month++ {
			for i := range 6 {
				name := fmt.Sprintf("IMG_%04d%02d%02d_%02d%02d00.jpg", year, month, day, 9, 10*i)
				out.assets = append(out.assets, importPhoto(t, service, p, library, "", name, numberedJPEG(t, n)))
				n++
			}
		}
	}
	return out
}

func TestThePrivacyGateHoldsForAYear(t *testing.T) {
	if testing.Short() {
		t.Skip("walks a year of daily passes")
	}
	ctx := context.Background()
	service, clock := memoryService(t)
	alicePrivate, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	start := time.Date(2026, 1, 1, 5, 0, 0, 0, time.UTC)
	clock.Set(start)

	gateBursts(t, service, namedAlice, alicePrivate.ID, []int{2023, 2024, 2025}, 8, 0)
	ours := gateBursts(t, service, namedBob, shared.ID, []int{2023, 2024, 2025}, 20, 1000)

	// Left out for good: screenshots, PNGs and a sensitive photo in the middle of bursts.
	never := map[string]string{}
	for _, name := range []string{"Screenshot_20250308_091500.jpg", "IMG_20250308_092500.png"} {
		content := numberedJPEG(t, 5000+len(never))
		if strings.HasSuffix(name, ".png") {
			content = encodePNG(uint8(len(never)))
		}
		a := importPhoto(t, service, namedAlice, alicePrivate.ID, "", name, content)
		never[a.ID] = "S3 " + name
	}
	if err := service.SetNudityScore(ctx, ours.assets[3].ID, 0.93); err != nil {
		t.Fatal(err)
	}
	never[ours.assets[3].ID] = "S7"

	// The controls, by the day of the year they take hold.
	const (
		hidePerson   = 60
		trashPhotos  = 120
		removePhoto  = 180
		hideStory    = 200
		lateNudity   = 270
		hiddenPerson = "person:kept-private"
	)
	hiddenObjects := map[string]bool{} // asset IDs showing the hidden person
	trashed := map[string]bool{}
	removed := map[string]map[string]bool{namedAlice.UserID: {}, namedBob.UserID: {}}
	hiddenStories := map[string]map[string]bool{namedAlice.UserID: {}, namedBob.UserID: {}}
	viewer := namedBob
	viewer.Admin = true

	shownDays, reads := 0, 0
	kinds := map[string]int{}
	var violations []string
	violate := func(day int, who, what string) {
		if len(violations) < 20 {
			violations = append(violations, fmt.Sprintf("day %d, %s: %s", day, who, what))
		}
	}
	for day := range 365 {
		clock.Set(start.AddDate(0, 0, day))
		if day == lateNudity {
			if err := service.SetNudityScore(ctx, ours.assets[40].ID, 0.8); err != nil {
				t.Fatal(err)
			}
			never[ours.assets[40].ID] = "S7"
		}
		runPass(t, service)
		// Controls that take hold after the morning's pass, on photos of memories
		// being shown right now: only the read's own filters can keep them out.
		if day >= hidePerson && len(hiddenObjects) == 0 {
			if a, ok := shownPhoto(t, service, 0); ok {
				if err := service.AddPersonFace(ctx, a.ID, hiddenPerson, true); err != nil {
					t.Fatal(err)
				}
				hiddenObjects[a.ID] = true
			}
		}
		if day >= trashPhotos && len(trashed) == 0 {
			if a, ok := shownPhoto(t, service, 1); ok {
				if _, err := service.Trash(ctx, namedAlice, a.ID); err != nil {
					if _, err := service.Trash(ctx, namedBob, a.ID); err != nil {
						t.Fatal(err)
					}
				}
				trashed[a.ID] = true
			}
		}

		viewer.Viewing = []photos.ViewingGrant{{GrantID: "grant:1", OwnerUserID: namedAlice.UserID, ExpiresAt: clock.Now().Add(time.Hour)}}
		if listed, err := service.Memories(ctx, viewer, alicePrivate.ID); err != nil || len(listed) != 0 {
			violate(day, "viewing", fmt.Sprintf("lists %v, %v", memoryKeys(listed), err))
		}
		any := false
		for _, p := range []photos.Principal{namedAlice, namedBob} {
			listed, err := service.Memories(ctx, p, "")
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range listed {
				any = true
				reads++
				kinds[m.Kind]++
				own := m.LibraryID == shared.ID || (p.UserID == namedAlice.UserID && m.LibraryID == alicePrivate.ID)
				if !own {
					violate(day, p.Username, "another member's library "+m.LibraryID)
				}
				if hiddenStories[p.UserID][m.Key] {
					violate(day, p.Username, "a hidden memory "+m.Key)
				}
				if strings.Contains(m.Title+m.Why, hiddenPerson) {
					violate(day, p.Username, "the hidden person's name in "+m.Key)
				}
				detail, err := service.Memory(ctx, p, m.LibraryID, m.Key)
				if err != nil {
					violate(day, p.Username, "listed but does not open: "+m.Key)
					continue
				}
				if len(detail.Assets) < 3 || len(detail.Assets) != m.Photos ||
					!slices.ContainsFunc(detail.Assets, func(a photos.Asset) bool { return a.ID == m.CoverID }) {
					violate(day, p.Username, fmt.Sprintf("%s: %d photos, list says %d, cover %s", m.Key, len(detail.Assets), m.Photos, m.CoverID))
				}
				for _, a := range detail.Assets {
					switch {
					case a.LibraryID != m.LibraryID:
						violate(day, p.Username, "a photo of another library in "+m.Key)
					case never[a.ID] != "":
						violate(day, p.Username, never[a.ID]+" in "+m.Key)
					case hiddenObjects[a.ID]:
						violate(day, p.Username, "the hidden person in "+m.Key)
					case trashed[a.ID] || a.Trash != nil:
						violate(day, p.Username, "a photo in the trash in "+m.Key)
					case removed[p.UserID][a.ID]:
						violate(day, p.Username, "a photo taken out of the memories in "+m.Key)
					}
				}
				// The members' own controls, on the first memory each meets after the day.
				switch {
				case day >= removePhoto && len(removed[p.UserID]) == 0:
					if _, err := service.RecordMemoryAction(ctx, p, m.LibraryID, m.Key,
						photos.MemoryAction{Kind: "remove", AssetID: detail.Assets[0].ID}); err != nil {
						t.Fatal(err)
					}
					removed[p.UserID][detail.Assets[0].ID] = true
					if again, err := service.Memory(ctx, p, m.LibraryID, m.Key); err == nil &&
						slices.ContainsFunc(again.Assets, func(a photos.Asset) bool { return a.ID == detail.Assets[0].ID }) {
						violate(day, p.Username, "the photo just taken out is still in "+m.Key)
					}
				case day >= hideStory && len(hiddenStories[p.UserID]) == 0:
					if _, err := service.RecordMemoryAction(ctx, p, m.LibraryID, m.Key, photos.MemoryAction{Kind: "hide"}); err != nil {
						t.Fatal(err)
					}
					hiddenStories[p.UserID][m.Key] = true
					if _, err := service.Memory(ctx, p, m.LibraryID, m.Key); !errors.Is(err, photos.ErrNotFound) {
						violate(day, p.Username, "the memory just hidden still opens: "+m.Key)
					}
					if again, _ := service.Memories(ctx, p, ""); slices.ContainsFunc(again, func(x photos.Memory) bool { return x.Key == m.Key }) {
						violate(day, p.Username, "the memory just hidden is still listed: "+m.Key)
					}
				}
			}
		}
		if any {
			shownDays++
		}
	}
	if len(hiddenObjects) == 0 || len(trashed) == 0 || len(removed[namedAlice.UserID]) == 0 || len(hiddenStories[namedBob.UserID]) == 0 {
		t.Errorf("a control never took hold: hidden person %v, trash %v, removed %v, hidden stories %v",
			hiddenObjects, trashed, removed, hiddenStories)
	}
	for _, v := range violations {
		t.Error(v)
	}
	if shownDays < 30 || kinds["on_this_day"] == 0 || kinds["event"] == 0 {
		t.Errorf("the year showed memories on %d days (%v); too few to check anything", shownDays, kinds)
	}
	t.Logf("%d days with memories, %d memories read, by kind %v", shownDays, reads, kinds)
}

// shownPhoto is the at-th photo of the first memory alice or bob is shown now.
func shownPhoto(t *testing.T, service *photos.Service, at int) (photos.Asset, bool) {
	t.Helper()
	ctx := context.Background()
	for _, p := range []photos.Principal{namedAlice, namedBob} {
		listed, err := service.Memories(ctx, p, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range listed {
			detail, err := service.Memory(ctx, p, m.LibraryID, m.Key)
			if err == nil && len(detail.Assets) > at {
				return detail.Assets[at], true
			}
		}
	}
	return photos.Asset{}, false
}
