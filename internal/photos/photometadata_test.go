package photos_test

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// A member, and their AI assistant, read everything a photo's original
// records about it, where it was taken among it. Android zeroes every GPS
// value of a photo it hands a browser: such a photo says that its place was
// removed, and a camera without a fix is not taken for one.
func TestAPhotosMetadataComesFromItsOriginal(t *testing.T) {
	ctx := t.Context()
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	gps := func(latitude []uint32, north string, longitude []uint32, east string, centimetres uint32) []tiffTag {
		return []tiffTag{{id: 0x0000, kind: 1, count: 4, value: []byte{2, 3, 0, 0}},
			asciiTag(0x0001, north), rationalTag(0x0002, latitude...), asciiTag(0x0003, east), rationalTag(0x0004, longitude...),
			{id: 0x0005, kind: 1, count: 1, value: []byte{0}}, rationalTag(0x0006, centimetres, 100)}
	}
	for _, tc := range []struct {
		name    string
		gps     []tiffTag
		place   string
		removed bool
	}{
		{name: "Qingdao", gps: gps([]uint32{36, 1, 4, 1, 1, 1}, "N", []uint32{120, 1, 22, 1, 59, 1}, "E", 1250), place: "36.067 120.383 at 12.5"},
		{name: "Sydney", gps: gps([]uint32{33, 1, 52, 1, 0, 1}, "S", []uint32{151, 1, 13, 1, 0, 1}, "E", 0), place: "-33.867 151.217"},
		{name: "no fix", gps: gps([]uint32{0, 1, 0, 1, 0, 1}, "S", []uint32{0, 1, 0, 1, 0, 1}, "W", 0)},
		{name: "no GPS"},
		{name: "removed", gps: zeroedGPS(), removed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asset := importPhoto(t, service, alice, private.ID, "", tc.name+".jpg", withEXIF(jpegBytes(t), exifTags{
				ifd0: []tiffTag{asciiTag(0x010f, "Xiaomi"), asciiTag(0x0110, "Xiaomi Civi 4 Pro")},
				exif: []tiffTag{asciiTag(0x9003, "2026:08:06 19:34:55")}, gps: tc.gps,
			}))
			if stored := details(t, service, alice, asset.ID); asset.LocationRemoved != tc.removed || stored.LocationRemoved != tc.removed {
				t.Errorf("location removed = %t, stored %t; want %t", asset.LocationRemoved, stored.LocationRemoved, tc.removed)
			}
			metadata, err := service.Metadata(ctx, alice, asset.ID)
			if err != nil {
				t.Fatalf("Metadata() error = %v", err)
			}
			place := ""
			if at := metadata.Location; at != nil {
				if place = fmt.Sprintf("%.3f %.3f", at.Latitude, at.Longitude); at.Altitude != nil {
					place += fmt.Sprintf(" at %.1f", *at.Altitude)
				}
			}
			if place != tc.place {
				t.Errorf("taken at %q, want %q", place, tc.place)
			}
			exif := string(metadata.EXIF)
			if !strings.Contains(exif, "Xiaomi Civi 4 Pro") || !strings.Contains(exif, `"exif"`) || strings.Contains(exif, `"gps"`) == tc.removed {
				t.Errorf("exif = %s; want the camera, the capture time and the GPS tags unless they were zeroed", exif)
			}
			assistant := photos.Principal{UserID: alice.UserID, Assistant: true}
			if same, err := service.Metadata(ctx, assistant, asset.ID); err != nil || !reflect.DeepEqual(same, metadata) {
				t.Errorf("the assistant reads %+v, %v; want what alice does", same, err)
			}
			if _, err := service.Metadata(ctx, bob, asset.ID); !errors.Is(err, photos.ErrNotFound) {
				t.Errorf("Metadata() for bob = %v, want ErrNotFound", err)
			}
		})
	}
	plain := importPhoto(t, service, alice, private.ID, "", "plain.png", encodePNG(9))
	if none, err := service.Metadata(ctx, alice, plain.ID); err != nil || !reflect.DeepEqual(none, photos.Metadata{}) {
		t.Errorf("Metadata() of a photo without EXIF = %+v, %v", none, err)
	}
}
