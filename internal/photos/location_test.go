package photos_test

import (
	"context"
	"math"
	"testing"
)

// Import keeps where a photo was taken; a camera without a fix and a phone
// that zeroed the GPS leave no location (docs/architecture/photo-memories.md#地点).
func TestImportKeepsWhereAPhotoWasTaken(t *testing.T) {
	ctx := context.Background()
	service := shanghaiService(t)
	private, _ := libraries(t, service, alice)
	located := importPhoto(t, service, alice, private.ID, "", "located.jpg",
		gpsJPEG(t, [3]uint32{36, 4, 1}, "N", [3]uint32{120, 22, 59}, "E", 1250))
	south := importPhoto(t, service, alice, private.ID, "", "south.jpg",
		gpsJPEG(t, [3]uint32{33, 51, 0}, "S", [3]uint32{151, 12, 36}, "E", 0))
	plain := importPhoto(t, service, alice, private.ID, "", "plain.jpg", jpegBytes(t))

	for _, tc := range []struct {
		id       string
		lat, lon float64
	}{
		{located.ID, 36 + 4.0/60 + 1.0/3600, 120 + 22.0/60 + 59.0/3600},
		{south.ID, -(33 + 51.0/60), 151 + 12.0/60 + 36.0/3600},
	} {
		lat, lon, ok, err := service.AssetLocation(ctx, tc.id)
		if err != nil || !ok || math.Abs(lat-tc.lat) > 1e-6 || math.Abs(lon-tc.lon) > 1e-6 {
			t.Errorf("AssetLocation(%s) = %v, %v, %v, %v; want %v, %v", tc.id, lat, lon, ok, err, tc.lat, tc.lon)
		}
	}
	if _, _, ok, err := service.AssetLocation(ctx, plain.ID); err != nil || ok {
		t.Errorf("a photo without GPS: located = %v, %v", ok, err)
	}
}

// Photos imported before the Catalog kept locations get them from the hourly
// backfill; a missing original is marked read without one, and the next
// round has nothing left to do.
func TestBackfillReadsTheLocationsOfOlderPhotos(t *testing.T) {
	ctx := context.Background()
	service := shanghaiService(t)
	private, _ := libraries(t, service, alice)
	older := importPhoto(t, service, alice, private.ID, "", "older.jpg",
		gpsJPEG(t, [3]uint32{36, 4, 1}, "N", [3]uint32{120, 22, 59}, "E", 0))
	gone := importPhoto(t, service, alice, private.ID, "", "gone.jpg",
		gpsJPEG(t, [3]uint32{10, 0, 0}, "N", [3]uint32{20, 0, 0}, "E", 0))
	if err := service.ForgetLocation(ctx, older.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := service.ForgetLocation(ctx, gone.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, _ := service.AssetLocation(ctx, older.ID); ok {
		t.Fatal("the location was not forgotten")
	}
	if read, err := service.BackfillLocations(ctx, 1); err != nil || read != 1 {
		t.Fatalf("BackfillLocations(1) = %d, %v; want one photo a batch", read, err)
	}
	if read, err := service.BackfillLocations(ctx, 10); err != nil || read != 1 {
		t.Fatalf("second batch = %d, %v; want the other photo", read, err)
	}
	if read, err := service.BackfillLocations(ctx, 10); err != nil || read != 0 {
		t.Fatalf("third batch = %d, %v; want nothing left", read, err)
	}
	if lat, _, ok, err := service.AssetLocation(ctx, older.ID); err != nil || !ok || math.Abs(lat-36.0669) > 1e-3 {
		t.Errorf("older photo after the backfill: %v, %v, %v", lat, ok, err)
	}
	if _, _, ok, err := service.AssetLocation(ctx, gone.ID); err != nil || ok {
		t.Errorf("missing original after the backfill: located = %v, %v", ok, err)
	}
}
