package photos_test

import (
	"context"
	"encoding/base64"
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// Months follow the device's time zone, the one capture times without an
// offset are read in, so a timeline's month sections match its day sections.
func TestTimelineCountsAndListsMonthsInTheDeviceTimeZone(t *testing.T) {
	ctx := context.Background()
	shanghai := time.FixedZone("CST", 8*3600)
	service := openPhotos(t, newCatalogRoot(t), photos.Options{Now: newClock().Now, DisableCapacityReserve: true, Location: shanghai})
	private, _ := libraries(t, service, alice)
	photo := func(name, taken string) photos.Asset {
		return importPhoto(t, service, alice, private.ID, "", name, exifJPEG(t, 8, 8, 1, taken, ""))
	}
	// Early on 1 May in Shanghai is still 30 April in UTC.
	photo("may.jpg", "2026:05:01 07:00:00")
	photo("april.jpg", "2026:04:30 23:30:00")
	photo("march.jpg", "2026:03:15 12:00:00")
	photo("march-2.jpg", "2026:03:20 12:00:00")
	trashed := photo("trashed.jpg", "2026:03:16 12:00:00")
	if _, err := service.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	// Without a capture time a photo counts in the month it was imported.
	importPhoto(t, service, alice, private.ID, "", "plain.png", encodePNG(30))

	months, err := service.TimelineMonths(ctx, alice, private.ID)
	want := []photos.TimelineMonth{{Month: "2026-10", Photos: 1}, {Month: "2026-05", Photos: 1}, {Month: "2026-04", Photos: 1}, {Month: "2026-03", Photos: 2}}
	if err != nil || !slices.Equal(months, want) {
		t.Fatalf("TimelineMonths() = %v, %v; want %v", months, err, want)
	}
	for month, want := range map[string][]string{"2026-05": {"may.jpg"}, "2026-04": {"april.jpg"}, "2026-03": {"march-2.jpg", "march.jpg"}, "2026-01": {}} {
		page, err := service.TimelineInMonth(ctx, alice, private.ID, month, "", 0)
		if got := names(page.Assets); err != nil || !slices.Equal(got, want) {
			t.Fatalf("TimelineInMonth(%s) = %v, %v; want %v", month, got, err, want)
		}
	}
	for _, month := range []string{"2026-13", "2026-5", "May", "2026-03-01"} {
		if _, err := service.TimelineInMonth(ctx, alice, private.ID, month, "", 0); !errors.Is(err, photos.ErrInvalidMonth) {
			t.Fatalf("TimelineInMonth(%q) error = %v, want ErrInvalidMonth", month, err)
		}
	}
}

func TestTimelinePagesNewestFirst(t *testing.T) {
	ctx := context.Background()
	service, c, _ := newService(t)
	private, shared := libraries(t, service, alice)
	photo := func(content []byte) string {
		return importPhoto(t, service, alice, private.ID, "", "p.png", content).ID
	}
	older := photo(encodePNG(1))
	c.Advance(time.Minute)
	tie := c.Now()
	same := []string{photo(encodePNG(2)), photo(encodePNG(3))}
	if _, err := service.Trash(ctx, alice, photo(encodePNG(4))); err != nil {
		t.Fatal(err)
	}
	importPhoto(t, service, alice, shared.ID, "", "elsewhere.png", encodePNG(5))
	c.Advance(31 * 24 * time.Hour)
	// The time a photo was taken places it, not when it was imported.
	same = append(same, photo(exifJPEG(t, 8, 8, 1, tie.Format("2006:01:02 15:04:05"), "+00:00")))
	newest := photo(encodePNG(6))
	slices.Sort(same)

	for name, tc := range map[string]struct {
		page func(string) (photos.Page, error)
		want [][]string
	}{
		"timeline": {func(cursor string) (photos.Page, error) { return service.Timeline(ctx, alice, private.ID, cursor, 2) },
			[][]string{{newest, same[2]}, {same[1], same[0]}, {older}}},
		"month": {func(cursor string) (photos.Page, error) {
			return service.TimelineInMonth(ctx, alice, private.ID, "2026-10", cursor, 2)
		}, [][]string{{same[2], same[1]}, {same[0], older}}},
	} {
		if got := pagedIDs(t, tc.page); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s = %v, want %v", name, got, tc.want)
		}
		for _, cursor := range []string{"not a cursor", "no newline", "p.png\nphoto:1"} {
			if cursor != "not a cursor" {
				cursor = base64.RawURLEncoding.EncodeToString([]byte(cursor))
			}
			if _, err := tc.page(cursor); !errors.Is(err, photos.ErrInvalidCursor) {
				t.Errorf("%s from cursor %q = %v, want ErrInvalidCursor", name, cursor, err)
			}
		}
	}
}
