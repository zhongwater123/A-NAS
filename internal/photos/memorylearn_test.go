package photos_test

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"math"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// The memories' learning pools what every member of a library did with its
// stories (decided 2026-12-14), only that library's, and learns the
// content the members kept from the photos' stored vectors.
func TestTheLearningPoolsTheMembersOfALibrary(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	private, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	// Three days a year ago in the shared library and one in alice's own,
	// twelve photos of twelve hues each, so that no two are near copies.
	day := func(library, date string, variant uint8) {
		for i := range 12 {
			importPhoto(t, service, namedAlice, library, "", fmt.Sprintf("IMG_%s_08%02d00.jpg", date, i), hueJPEG(t, 30*i, variant))
		}
	}
	day(shared.ID, "20251008", 0)
	day(shared.ID, "20251009", 3)
	day(shared.ID, "20251010", 6)
	day(private.ID, "20241008", 9)
	processAll(t, service)
	processAI(t, service, newReadingEmbedder(), &fakeGate{open: true})
	service.SetMemoryLearning(true)

	keyOf := func(p photos.Principal, library string) string {
		t.Helper()
		listed, err := service.Memories(ctx, p, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range listed {
			if m.LibraryID == library {
				return m.Key
			}
		}
		t.Fatalf("no memory of %s for %s: %v", library, p.UserID, memoryKeys(listed))
		return ""
	}
	act := func(p photos.Principal, library, key string, kinds ...string) {
		t.Helper()
		for _, kind := range kinds {
			if _, err := service.RecordMemoryAction(ctx, p, library, key, photos.MemoryAction{Kind: kind}); err != nil {
				t.Fatal(err)
			}
		}
	}

	// Day one: alice watches the shared memory and likes it; bob is shown
	// it and hides it. In her own library alice hides hers.
	runPass(t, service)
	first := keyOf(namedAlice, shared.ID)
	act(namedAlice, shared.ID, first, "shown", "open", "finish", "favorite")
	act(namedBob, shared.ID, first, "shown", "hide")
	act(namedAlice, private.ID, keyOf(namedAlice, private.ID), "shown", "hide")
	learning, _, err := service.MemoryLearning(ctx, shared.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(learning.Arms) != 0 {
		t.Errorf("today's behaviour was learnt before the day ended: %+v", learning.Arms)
	}

	clock.Advance(24 * time.Hour)
	learning, scored, err := service.MemoryLearning(ctx, shared.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := memories.Counts{
		Alpha: memories.OpenedWeight + memories.FinishedWeight + memories.KeptWeight,
		Beta:  memories.UnopenedWeight + memories.HiddenWeight,
	}
	if got := learning.Arms["kind:on_this_day"]; len(learning.Arms) != 1 || got != want {
		t.Errorf("the shared library learnt %+v; want alice's and bob's together, %+v, and nothing of alice's own library", learning.Arms, want)
	}
	if learning.Preference != nil || scored != 0 {
		t.Errorf("a preference from one kept memory: %+v, %d photos scored", learning.Preference, scored)
	}

	// Days two and three: alice keeps those memories too, one as a
	// favourite, one as an album; with 20 and more photos kept, the photos
	// get a preference score, and the next pass runs with it.
	keys := map[string]bool{first: true}
	for _, keep := range []string{"favorite", "album"} {
		runPass(t, service)
		key := keyOf(namedAlice, shared.ID)
		if keys[key] {
			t.Fatalf("%s twice", key)
		}
		keys[key] = true
		act(namedAlice, shared.ID, key, "shown")
		// One photo taken out of each, a negative.
		detail, err := service.Memory(ctx, namedAlice, shared.ID, key)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key,
			photos.MemoryAction{Kind: "remove", AssetID: detail.Assets[0].ID}); err != nil {
			t.Fatal(err)
		}
		if keep == "album" {
			if _, err := service.SaveMemoryAsAlbum(ctx, namedAlice, shared.ID, key, ""); err != nil {
				t.Fatal(err)
			}
		} else {
			act(namedAlice, shared.ID, key, keep)
		}
		clock.Advance(24 * time.Hour)
	}
	learning, scored, err = service.MemoryLearning(ctx, shared.ID)
	if err != nil {
		t.Fatal(err)
	}
	if learning.Preference == nil || scored != 36 || learning.Preference.Negative == nil {
		t.Fatalf("after keeping three memories: preference %+v, %d photos scored", learning.Preference, scored)
	}
	// A kept photo put in the trash turns negative and leaves the pass.
	album, err := service.Albums(ctx, namedAlice, shared.ID)
	if err != nil || len(album) != 1 || album[0].CoverID == "" {
		t.Fatalf("albums %+v, %v", album, err)
	}
	if _, err := service.Trash(ctx, namedAlice, album[0].CoverID); err != nil {
		t.Fatal(err)
	}
	before := learning.Preference.Negative
	learning, scored, err = service.MemoryLearning(ctx, shared.ID)
	if err != nil || learning.Preference == nil || scored != 35 || slices.Equal(learning.Preference.Negative, before) {
		t.Fatalf("after trashing a kept photo: %v, %d photos scored, negative moved %v", err, scored,
			learning.Preference != nil && !slices.Equal(learning.Preference.Negative, before))
	}
	runPass(t, service)
}

// hueJPEG is a photo of one fully saturated hue (degrees), its blue nudged
// by variant.
func hueJPEG(t *testing.T, hue int, variant uint8) []byte {
	t.Helper()
	h := float64(hue%360) / 60
	x := uint8(255 * (1 - math.Abs(math.Mod(h, 2)-1)))
	var r, g, b uint8
	switch int(h) {
	case 0:
		r, g = 255, x
	case 1:
		r, g = x, 255
	case 2:
		g, b = 255, x
	case 3:
		g, b = x, 255
	case 4:
		r, b = x, 255
	default:
		r, b = 255, x
	}
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for px := range 8 {
		for py := range 6 {
			img.Set(px, py, color.RGBA{R: r, G: g, B: b + variant, A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}
