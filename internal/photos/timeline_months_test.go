package photos

import (
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestTimelineMonthRangesAgreeWithScan(t *testing.T) {
	for _, zone := range []string{"UTC", "Asia/Shanghai", "Asia/Kathmandu", "America/New_York", "America/Goose_Bay", "Pacific/Apia"} {
		t.Run(zone, func(t *testing.T) {
			loc, err := time.LoadLocation(zone)
			if err != nil {
				t.Fatal(err)
			}
			ctx := t.Context()
			s, member, lib := newMonthRangeFixture(t, loc)
			other, ok, err := s.ownLibrary(ctx, Principal{UserID: "other-timeline-member"})
			if err != nil || !ok {
				t.Fatalf("other library: %t %v", ok, err)
			}
			first := time.Date(2009, 1, 1, 0, 0, 0, 0, time.UTC)
			for i := range 300 {
				// Spread captures over multiple years. Some dates sit right at
				// the local monthly edge despite a fractional UTC offset.
				at := first.AddDate(0, i/6, i%6-3).Add(time.Duration(i%24)*time.Hour + time.Duration(i%60)*time.Minute)
				seedMonthAsset(t, s, lib.id, member.UserID, fmt.Sprintf("own-%03d", i),
					at, i%9 == 0, i%13 == 0, i%3 == 0)
			}
			seedMonthAsset(t, s, other.id, other.ownerUserID, "different-library", first.AddDate(18, 0, 0), false, false, true)
			for _, viewer := range []Principal{member, {UserID: member.UserID, Assistant: true}} {
				want, err := s.timelineMonthsByScan(ctx, viewer, lib.id)
				if err != nil {
					t.Fatal(err)
				}
				actual, handled, err := s.timelineMonthsByRange(ctx, viewer, lib.id)
				if err != nil || !handled || !slices.Equal(actual, want) {
					t.Fatalf("timeline month counts for assistant=%t differ: actual %v want %v, handled %t, err %v",
						viewer.Assistant, actual, want, handled, err)
				}
				actual, err = s.TimelineMonths(ctx, viewer, lib.id)
				if err != nil || !slices.Equal(actual, want) {
					t.Fatalf("public month counts for assistant=%t differ: actual %v want %v, err %v", viewer.Assistant, actual, want, err)
				}
			}
		})
	}
}

func TestTimelineMonthRangesPreserveMonthOrderAcrossOffsetChange(t *testing.T) {
	// On this rollback November briefly became October again.
	loc, err := time.LoadLocation("America/Goose_Bay")
	if err != nil {
		t.Fatal(err)
	}
	s, member, lib := newMonthRangeFixture(t, loc)
	midnight := time.Date(2009, 11, 1, 3, 0, 0, 0, time.UTC)
	for i, delta := range []time.Duration{-time.Nanosecond, 0, time.Minute, time.Hour} {
		seedMonthAsset(t, s, lib.id, member.UserID, fmt.Sprintf("transition-%d", i),
			midnight.Add(delta), i == 2, false, i != 1)
	}
	want := []TimelineMonth{{Month: "2009-11", Photos: 2}, {Month: "2009-10", Photos: 2, Videos: 1}}
	for month, ids := range map[string][]string{
		"2009-11": {"transition-3", "transition-1"},
		"2009-10": {"transition-2", "transition-0"},
	} {
		cursor := ""
		var names []string
		for range 4 {
			page, err := s.TimelineInMonth(t.Context(), member, lib.id, month, cursor, 1)
			if err != nil {
				t.Fatal(err)
			}
			for _, asset := range page.Assets {
				names = append(names, asset.ID)
			}
			cursor = page.Next
			if cursor == "" {
				break
			}
		}
		if !slices.Equal(names, ids) || cursor != "" {
			t.Errorf("%s pages = %v, want %v", month, names, ids)
		}
	}
	if scanned, err := s.timelineMonthsByScan(t.Context(), member, lib.id); err != nil || !slices.Equal(scanned, want) {
		t.Errorf("scanned months = %v, %v; want %v", scanned, err, want)
	}
	got, handled, err := s.timelineMonthsByRange(t.Context(), member, lib.id)
	if err != nil || !handled || !slices.Equal(got, want) {
		t.Fatalf("transition months = %v, %t, %v; want %v", got, handled, err, want)
	}
}

func TestTimelineMonthRangesFallBackAtOutOfRangeBoundary(t *testing.T) {
	s, member, lib := newMonthRangeFixture(t, time.FixedZone("UTC+14", 14*3600))
	got, err := s.TimelineMonths(t.Context(), member, lib.id)
	if err != nil || got == nil || len(got) != 0 {
		t.Fatalf("empty months = %v, %v", got, err)
	}
	// The local month starts in UTC year -1, which cannot be used as a
	// fixed-width catalog boundary, even though the asset date is valid.
	seedMonthAsset(t, s, lib.id, member.UserID, "early",
		time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC), false, false, true)
	if _, handled, err := s.timelineMonthsByRange(t.Context(), member, lib.id); err != nil || handled {
		t.Fatalf("extreme boundary should fall back: handled %t, err %v", handled, err)
	}
	got, err = s.TimelineMonths(t.Context(), member, lib.id)
	if err != nil || !slices.Equal(got, []TimelineMonth{{Month: "0000-01", Photos: 1}}) {
		t.Fatalf("extreme month = %v, %v", got, err)
	}
}

// newMonthRangeFixture opens a service that counts months in ranges from 256
// assets on, so that small fixtures reach them through TimelineMonths too.
func newMonthRangeFixture(t *testing.T, location *time.Location) (*Service, Principal, library) {
	t.Helper()
	t.Cleanup(SetMinTimelineRangeAssets(256))
	s, err := Open(filepath.Join(t.TempDir(), "photos"), Options{Location: location, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	member := Principal{UserID: "synthetic-timeline-owner"}
	lib, ok, err := s.ownLibrary(t.Context(), member)
	if err != nil || !ok {
		t.Fatalf("fixture library: %t %v", ok, err)
	}
	return s, member, lib
}

func seedMonthAsset(t *testing.T, s *Service, lib, owner, id string, at time.Time, video, trashed, hasCapture bool) {
	t.Helper()
	ctx := t.Context()
	imported := formatTime(at)
	var capture, trashedAt, trashedBy, purgeAt any
	if hasCapture {
		capture = imported
		imported = formatTime(at.AddDate(1, 0, 0))
	}
	if trashed {
		trashedAt, trashedBy, purgeAt = imported, owner, formatTime(at.AddDate(2, 0, 0))
	}
	media := "image/jpeg"
	if video {
		media = "video/mp4"
	}
	if _, err := s.db.ExecContext(ctx, "INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,10,?,?)", id, media, imported); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at,taken_at,trashed_at,trashed_by,purge_after)
VALUES(?,?,?,?,?,?,?,?,?,?)`, id, lib, id, id, owner, imported, capture, trashedAt, trashedBy, purgeAt); err != nil {
		t.Fatal(err)
	}
	if video {
		if _, err := s.db.ExecContext(ctx, "INSERT INTO videos(object_id,duration,info) VALUES(?,1,'{}')", id); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTimelineMonthRangesStartAtTheMinimum(t *testing.T) {
	s, member, lib := newMonthRangeFixture(t, time.UTC)
	t.Cleanup(SetMinTimelineRangeAssets(3))
	for i := range 3 {
		if ranges, err := s.prefersTimelineMonthRanges(t.Context(), member, lib.id); err != nil || ranges {
			t.Fatalf("%d assets counted in ranges = %t, %v", i, ranges, err)
		}
		seedMonthAsset(t, s, lib.id, member.UserID, fmt.Sprintf("asset-%d", i),
			time.Date(2026, 4, 1+i, 0, 0, 0, 0, time.UTC), false, false, true)
	}
	if ranges, err := s.prefersTimelineMonthRanges(t.Context(), member, lib.id); err != nil || !ranges {
		t.Fatalf("at the minimum, counted in ranges = %t, %v", ranges, err)
	}
	if ranges, err := s.prefersTimelineMonthRanges(t.Context(), Principal{UserID: member.UserID, Assistant: true}, lib.id); err != nil || ranges {
		t.Fatalf("the assistant's view counted in ranges = %t, %v", ranges, err)
	}
}

func TestTimelineMonthRangesKeepReportingBadCatalogTimestamps(t *testing.T) {
	s, member, lib := newMonthRangeFixture(t, time.UTC)
	first := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)
	for i, id := range []string{"early", "bad-clock", "latest"} {
		seedMonthAsset(t, s, lib.id, member.UserID, id, first.AddDate(0, 0, i*5), false, false, true)
	}
	if _, err := s.db.ExecContext(t.Context(),
		"UPDATE assets SET taken_at = '2026-04-06T24:00:00.000000000Z' WHERE id = 'bad-clock'"); err != nil {
		t.Fatal(err)
	}
	if _, handled, err := s.timelineMonthsByRange(t.Context(), member, lib.id); err != nil || handled {
		t.Fatalf("bad clock should fall back: handled %t, err %v", handled, err)
	}
	// Now force the public entry point onto the range path. The fallback
	// must still report the malformed clock rather than silently count it.
	if _, err := s.db.ExecContext(t.Context(), `WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<255)
INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at)
SELECT printf('extra:%03d',v),library_id,object_id,name,uploaded_by,imported_at FROM n CROSS JOIN assets WHERE assets.id = 'early'`); err != nil {
		t.Fatal(err)
	}
	if ranges, err := s.prefersTimelineMonthRanges(t.Context(), member, lib.id); err != nil || !ranges {
		t.Fatalf("dense fixture did not take range path: %t, %v", ranges, err)
	}
	if _, err := s.TimelineMonths(t.Context(), member, lib.id); err == nil {
		t.Fatal("counting hid the bad timestamp between valid dates")
	}
}

func TestTimelineMonthRangesFallBackForBlobCatalogClock(t *testing.T) {
	s, member, lib := newMonthRangeFixture(t, time.UTC)
	seedMonthAsset(t, s, lib.id, member.UserID, "plain-clock",
		time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC), false, false, true)
	seedMonthAsset(t, s, lib.id, member.UserID, "blob-clock",
		time.Date(2026, 4, 10, 0, 0, 0, 0, time.UTC), false, false, true)
	if _, err := s.db.ExecContext(t.Context(),
		"UPDATE assets SET taken_at = CAST(taken_at AS BLOB) WHERE id = 'blob-clock'"); err != nil {
		t.Fatal(err)
	}
	if _, handled, err := s.timelineMonthsByRange(t.Context(), member, lib.id); err != nil || handled {
		t.Fatalf("blob clock should fall back: handled %t, err %v", handled, err)
	}
	if got, err := s.TimelineMonths(t.Context(), member, lib.id); err != nil ||
		!slices.Equal(got, []TimelineMonth{{Month: "2026-04", Photos: 2}}) {
		t.Fatalf("fallback months = %v, %v", got, err)
	}
}

func TestTimelineMonthRangesRespectBudgetWithoutReturningPartialMonths(t *testing.T) {
	s, member, lib := newMonthRangeFixture(t, time.UTC)
	day := time.Date(2010, 1, 12, 12, 0, 0, 0, time.UTC)
	for i := range maxTimelineMonthRanges {
		at := day.AddDate(0, i, 0)
		seedMonthAsset(t, s, lib.id, member.UserID, fmt.Sprintf("month-%03d", i), at, false, false, true)
		// Reach the production range probe before exercising its fallback.
		seedMonthAsset(t, s, lib.id, member.UserID, fmt.Sprintf("second-%03d", i), at.AddDate(0, 0, 1), false, false, true)
	}
	ctx := t.Context()
	if got, handled, err := s.timelineMonthsByRange(ctx, member, lib.id); err != nil || !handled || len(got) != maxTimelineMonthRanges {
		t.Fatalf("at budget: %d months, handled=%t, err=%v", len(got), handled, err)
	}

	seedMonthAsset(t, s, lib.id, member.UserID, "later-month", day.AddDate(0, maxTimelineMonthRanges, 0), true, false, true)
	if got, handled, err := s.timelineMonthsByRange(ctx, member, lib.id); err != nil || handled || got != nil {
		t.Fatalf("past budget: %d months, handled=%t, err=%v", len(got), handled, err)
	}
	// The production entry point must still return the entire scan, not
	// any subset of the 160 bands discovered before the budget ran out.
	want, err := s.timelineMonthsByScan(ctx, member, lib.id)
	if err != nil || len(want) != maxTimelineMonthRanges+1 || want[0].Photos != 1 || want[0].Videos != 1 {
		t.Fatalf("scan after fallback: %d months, err=%v", len(want), err)
	}
	if useRanges, err := s.prefersTimelineMonthRanges(ctx, member, lib.id); err != nil || !useRanges {
		t.Fatalf("dense fixture did not take range path: %t, %v", useRanges, err)
	}
	if got, err := s.TimelineMonths(ctx, member, lib.id); err != nil || !slices.Equal(got, want) {
		t.Fatalf("public fallback: %d months, err=%v; want the entire %d-month scan", len(got), err, len(want))
	}
}
