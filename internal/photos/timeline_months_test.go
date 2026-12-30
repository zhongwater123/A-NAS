package photos

import (
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func newMonthService(t testing.TB) *Service {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "photos"), Options{Location: time.UTC, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func newMonthLibrary(t testing.TB, s *Service, userID string) (Principal, library) {
	t.Helper()
	member := Principal{UserID: userID}
	lib, ok, err := s.ownLibrary(t.Context(), member)
	if err != nil || !ok {
		t.Fatalf("fixture library: %t %v", ok, err)
	}
	return member, lib
}

// monthAsset is a photo captured at a time or, when imported is set, one
// without a capture time that was imported then.
type monthAsset struct {
	id                       string
	at                       time.Time
	imported, video, trashed bool
}

func seedMonths(t *testing.T, s *Service, lib library, assets []monthAsset) {
	t.Helper()
	ctx := t.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	run := func(query string, args ...any) {
		t.Helper()
		if _, err := tx.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	for _, a := range assets {
		object := lib.id + a.id
		imported, media := formatTime(a.at.AddDate(1, 0, 0)), "image/jpeg"
		if a.video {
			media = "video/mp4"
		}
		run("INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,10,?,?)", object, media, imported)
		run("INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at,taken_at) VALUES(?,?,?,?,?,?,?)",
			a.id, lib.id, object, a.id, lib.ownerUserID, imported, formatTime(a.at))
		if a.video {
			run("INSERT INTO videos(object_id,duration,info) VALUES(?,1,'{}')", object)
		}
		if a.imported {
			run("UPDATE assets SET imported_at = taken_at, taken_at = NULL WHERE id = ?", a.id)
		}
		if a.trashed {
			run("UPDATE assets SET trashed_at = ?1, trashed_by = uploaded_by, purge_after = ?1 WHERE id = ?2", imported, a.id)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// Counting in ranges is only faster: it gives what reading every row gives,
// and each month then lists as many photos as were counted.
func TestTimelineMonthRangesAgreeWithScan(t *testing.T) {
	s := newMonthService(t)
	_, other := newMonthLibrary(t, s, "another member")
	seedMonths(t, s, other, []monthAsset{{id: "another's", at: time.Date(2010, 5, 1, 0, 0, 0, 0, time.UTC)}})
	for _, zone := range []string{"UTC", "Asia/Kathmandu", "America/Goose_Bay", "Pacific/Apia"} {
		t.Run(zone, func(t *testing.T) {
			ctx := t.Context()
			location, err := time.LoadLocation(zone)
			if err != nil {
				t.Fatal(err)
			}
			s.location = location
			member, lib := newMonthLibrary(t, s, zone)
			// Three years with the clock changes of both zones, a photo on
			// each side of every month's start and one within the month. The
			// very first, the only one of its month, is in the trash.
			var assets []monthAsset
			for month := range 36 {
				start := time.Date(2009, time.Month(1+month), 1, 0, 0, 0, 0, location)
				for i, at := range []time.Time{start.Add(-time.Nanosecond), start, start.AddDate(0, 0, 14)} {
					n := 3*month + i
					assets = append(assets, monthAsset{id: fmt.Sprintf("%s-%03d", zone, n), at: at,
						imported: n%4 == 0, video: n%5 == 0, trashed: n%13 == 0})
				}
			}
			seedMonths(t, s, lib, assets)

			want, err := s.timelineMonthsByScan(ctx, member, lib.id)
			if err != nil || len(want) != 36 {
				t.Fatalf("scanned %d months, %v; want 36", len(want), err)
			}
			if got, handled, err := s.timelineMonthsByRange(ctx, member, lib.id); err != nil || !handled || !slices.Equal(got, want) {
				t.Fatalf("counted in ranges = %v, %t, %v; want %v", got, handled, err, want)
			}
			for _, month := range want {
				page, err := s.TimelineInMonth(ctx, member, lib.id, month.Month, "", 0)
				if err != nil || len(page.Assets) != month.Photos {
					t.Errorf("%s lists %d, %v; counted %d", month.Month, len(page.Assets), err, month.Photos)
				}
			}
		})
	}
}

// In Goose Bay the clocks went back at one minute past midnight on 1 November
// 2009, so October came back for an hour. It is still one month.
func TestAMonthThatComesBackIsCountedAndListedOnce(t *testing.T) {
	location, err := time.LoadLocation("America/Goose_Bay")
	if err != nil {
		t.Fatal(err)
	}
	s := newMonthService(t)
	s.location = location
	member, lib := newMonthLibrary(t, s, "member")
	november := time.Date(2009, 11, 1, 3, 0, 0, 0, time.UTC)
	seedMonths(t, s, lib, []monthAsset{
		{id: "october", at: november.Add(-time.Nanosecond)},
		{id: "november", at: november},
		{id: "october again", at: november.Add(time.Minute), video: true},
		{id: "november again", at: november.Add(time.Hour)},
	})
	want := []TimelineMonth{{Month: "2009-11", Photos: 2}, {Month: "2009-10", Photos: 2, Videos: 1}}
	for _, minimum := range []int{1, 5} { // in ranges, then by scan
		t.Cleanup(SetMinTimelineRangeAssets(minimum))
		if got, err := s.TimelineMonths(t.Context(), member, lib.id); err != nil || !slices.Equal(got, want) {
			t.Errorf("months = %v, %v; want %v", got, err, want)
		}
	}
	for month, want := range map[string][]string{"2009-11": {"november again", "november"}, "2009-10": {"october again", "october"}} {
		var ids []string
		for cursor, more := "", true; more; more = cursor != "" {
			page, err := s.TimelineInMonth(t.Context(), member, lib.id, month, cursor, 1)
			if err != nil || len(page.Assets) != 1 {
				t.Fatalf("%s after %v = %+v, %v", month, ids, page, err)
			}
			ids, cursor = append(ids, page.Assets[0].ID), page.Next
		}
		if !slices.Equal(ids, want) {
			t.Errorf("%s in pages of one = %v, want %v", month, ids, want)
		}
	}
}

// What ranges cannot count, or not within their budget, is left to the scan
// as a whole: no month is missing and a broken time is still reported.
func TestTimelineMonthsLeaveToTheScanWhatRangesCannotCount(t *testing.T) {
	t.Cleanup(SetMinTimelineRangeAssets(1))
	s := newMonthService(t)
	april := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)
	monthly := func(count int) (assets []monthAsset, months []TimelineMonth) {
		for i := range count {
			at := april.AddDate(0, -i, 5)
			assets = append(assets, monthAsset{id: fmt.Sprintf("%d-%03d", count, i), at: at})
			months = append(months, TimelineMonth{Month: at.Format(monthLayout), Photos: 1})
		}
		return assets, months
	}
	atBudget, budgetMonths := monthly(maxTimelineMonthRanges)
	pastBudget, allMonths := monthly(maxTimelineMonthRanges + 1)
	around := func(middle string) []monthAsset {
		return []monthAsset{{id: middle + "-", at: april}, {id: middle, at: april.AddDate(0, 0, 5)}, {id: middle + "+", at: april.AddDate(0, 0, 9)}}
	}
	for _, tc := range []struct {
		name     string
		location *time.Location
		assets   []monthAsset
		change   string
		want     []TimelineMonth // nil for an error
		ranges   bool
	}{
		{name: "empty library", want: []TimelineMonth{}, ranges: true},
		{name: "months at the budget", assets: atBudget, want: budgetMonths, ranges: true},
		{name: "months past the budget", assets: pastBudget, want: allMonths},
		{name: "blob time", assets: around("blob"), change: "UPDATE assets SET taken_at = CAST(taken_at AS BLOB) WHERE id = 'blob+'",
			want: []TimelineMonth{{Month: "2026-04", Photos: 3}}},
		{name: "broken time", assets: around("broken"), change: "UPDATE assets SET taken_at = '2026-04-06T24:00:00.000000000Z' WHERE id = 'broken'"},
		// The local month starts in UTC year -1, which no stored time can say.
		{name: "start before year zero", location: time.FixedZone("UTC+14", 14*3600),
			assets: []monthAsset{{id: "zero", at: time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC)}}, want: []TimelineMonth{{Month: "0000-01", Photos: 1}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s.location = time.UTC
			if tc.location != nil {
				s.location = tc.location
			}
			member, lib := newMonthLibrary(t, s, tc.name)
			seedMonths(t, s, lib, tc.assets)
			if tc.change != "" {
				if _, err := s.db.ExecContext(t.Context(), tc.change); err != nil {
					t.Fatal(err)
				}
			}
			if partial, handled, err := s.timelineMonthsByRange(t.Context(), member, lib.id); err != nil || handled != tc.ranges || !handled && partial != nil {
				t.Fatalf("counted in ranges = %v, %t, %v; want %t", partial, handled, err, tc.ranges)
			}
			got, err := s.TimelineMonths(t.Context(), member, lib.id)
			if (err != nil) != (tc.want == nil) || (got == nil) != (tc.want == nil) || !slices.Equal(got, tc.want) {
				t.Fatalf("months = %v, %v; want %v", got, err, tc.want)
			}
		})
	}
}

// A small library, and an assistant's view that may leave out most of a large
// one, are read row by row.
func TestTimelineMonthRangesStartAtTheMinimum(t *testing.T) {
	t.Cleanup(SetMinTimelineRangeAssets(2))
	s := newMonthService(t)
	member, lib := newMonthLibrary(t, s, "member")
	uses := func(p Principal) bool {
		t.Helper()
		ranges, err := s.prefersTimelineMonthRanges(t.Context(), p, lib.id)
		if err != nil {
			t.Fatal(err)
		}
		return ranges
	}
	seedMonths(t, s, lib, []monthAsset{{id: "one", at: time.Unix(0, 0)}})
	below := uses(member)
	seedMonths(t, s, lib, []monthAsset{{id: "two", at: time.Unix(1, 0)}})
	if at, assistant := uses(member), uses(Principal{UserID: member.UserID, Assistant: true}); below || !at || assistant {
		t.Fatalf("ranges with 1 asset = %t, with 2 = %t, for the assistant = %t; want only with 2", below, at, assistant)
	}
}

func BenchmarkTimelineMonthSummary(b *testing.B) {
	location, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		b.Fatal(err)
	}
	for _, fixture := range []struct {
		name                string
		count, secondsApart int
	}{
		{"40-sparse", 40, 8035200},
		{"1000", 1000, 1578},
		{"10000", 10000, 1578},
		{"10000-in-120-months", 10000, 31556},
		{"100000", 100000, 1578},
		{"24000-long-span", 24000, 15780},
	} {
		b.Run(fixture.name, func(b *testing.B) {
			ctx := b.Context()
			s := newMonthService(b)
			s.location = location
			member, lib := newMonthLibrary(b, s, "member")
			const seq = `WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<?-1) `
			if _, err := s.db.ExecContext(ctx, seq+`INSERT INTO objects(id,size_bytes,media_type,created_at)
SELECT printf('%064x',v),10,CASE WHEN v%50=0 THEN 'video/mp4' ELSE 'image/jpeg' END,'2022-01-01T00:00:00.000000000Z' FROM n`, fixture.count); err != nil {
				b.Fatal(err)
			}
			if _, err := s.db.ExecContext(ctx, seq+`INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at)
SELECT printf('asset:%06d',v),?,printf('%064x',v),printf('photo-%06d.jpg',v),?,
strftime('%Y-%m-%dT%H:%M:%S.000000000Z','2022-01-01',printf('+%d seconds',v*?)) FROM n`,
				fixture.count, lib.id, member.UserID, fixture.secondsApart); err != nil {
				b.Fatal(err)
			}
			if _, err := s.db.ExecContext(ctx, "INSERT INTO videos(object_id,duration,info) SELECT id,1,'{}' FROM objects WHERE media_type = 'video/mp4'"); err != nil {
				b.Fatal(err)
			}
			for name, count := range map[string]func() ([]TimelineMonth, error){
				"scan":   func() ([]TimelineMonth, error) { return s.timelineMonthsByScan(ctx, member, lib.id) },
				"public": func() ([]TimelineMonth, error) { return s.TimelineMonths(ctx, member, lib.id) },
			} {
				b.Run(name, func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						if _, err := count(); err != nil {
							b.Fatal(err)
						}
					}
				})
			}
		})
	}
}
