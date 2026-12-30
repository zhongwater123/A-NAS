package photos

import (
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestTimelineCursorContinuesWithinAnEqualTimestamp(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "photos"), Options{
		DisableCapacityReserve: true,
		Location:               time.UTC,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	member := Principal{UserID: "timeline-member"}
	own, ok, err := s.ownLibrary(ctx, member)
	if err != nil || !ok {
		t.Fatalf("own library: %t %v", ok, err)
	}
	other, ok, err := s.ownLibrary(ctx, Principal{UserID: "other-member"})
	if err != nil || !ok {
		t.Fatalf("other library: %t %v", ok, err)
	}
	tie := formatTime(time.Date(2026, 2, 5, 0, 0, 0, 0, time.UTC))
	older := formatTime(time.Date(2026, 2, 2, 0, 0, 0, 0, time.UTC))
	later := formatTime(time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC))
	for _, row := range []struct {
		id, library, imported string
		taken                 any
	}{
		{"a", own.id, older, nil},
		{"b", own.id, tie, nil},
		{"c", own.id, later, tie},
		{"d", own.id, tie, nil},
		{"x", other.id, tie, nil},
	} {
		if _, err := s.db.ExecContext(ctx, "INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,10,'image/jpeg',?)",
			row.id, older); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.ExecContext(ctx, "INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at,taken_at) VALUES(?,?,?,?,?,?,?)",
			row.id, row.library, row.id, row.id+".jpg", member.UserID, row.imported, row.taken); err != nil {
			t.Fatal(err)
		}
	}
	for _, listing := range []struct {
		name string
		next func(string) (Page, error)
	}{
		{"timeline", func(cursor string) (Page, error) { return s.Timeline(ctx, member, own.id, cursor, 2) }},
		{"month", func(cursor string) (Page, error) { return s.TimelineInMonth(ctx, member, own.id, "2026-02", cursor, 2) }},
	} {
		t.Run(listing.name, func(t *testing.T) {
			first, err := listing.next("")
			if err != nil || first.Next == "" {
				t.Fatalf("first page: %+v %v", first, err)
			}
			second, err := listing.next(first.Next)
			if err != nil || second.Next != "" {
				t.Fatalf("second page: %+v %v", second, err)
			}
			var ids []string
			for _, p := range []Page{first, second} {
				for _, asset := range p.Assets {
					ids = append(ids, asset.ID)
				}
			}
			if !slices.Equal(ids, []string{"d", "c", "b", "a"}) {
				t.Fatalf("paged ids = %v, want [d c b a]", ids)
			}
		})
	}
}
func BenchmarkTimelineWithLargeHistory(b *testing.B) {
	ctx := b.Context()
	s, err := Open(filepath.Join(b.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })
	member := Principal{UserID: "synthetic-member"}
	lib, ok, err := s.ownLibrary(ctx, member)
	if err != nil || !ok {
		b.Fatalf("fixture library: %v %v", ok, err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer tx.Rollback()
	const seq = `WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<99999) `
	stamp := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	if _, err := tx.ExecContext(ctx, seq+`INSERT INTO objects(id,size_bytes,media_type,created_at)
SELECT printf('%064x',v),10,'image/jpeg',? FROM n`, formatTime(stamp)); err != nil {
		b.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, seq+`INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at)
SELECT printf('asset:%06d',v),?,printf('%064x',v),printf('photo-%06d.jpg',v),?,
strftime('%Y-%m-%dT%H:%M:%S.000000000Z','2026-01-02',printf('+%d seconds',v/4)) FROM n`, lib.id, member.UserID); err != nil {
		b.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}

	for _, anchor := range []int{99950, 49000, 1000} {
		b.Run(fmt.Sprint(anchor), func(b *testing.B) {
			cursor := encodeCursor(formatTime(stamp.Add(time.Duration(anchor/4)*time.Second)), fmt.Sprintf("asset:%06d", anchor))
			want := fmt.Sprintf("asset:%06d", anchor-1)
			b.ReportAllocs()
			for b.Loop() {
				page, err := s.Timeline(ctx, member, lib.id, cursor, 50)
				if err != nil || len(page.Assets) != 50 || page.Assets[0].ID != want || page.Next == "" {
					b.Fatalf("want page beginning %s: %d entries, %v", want, len(page.Assets), err)
				}
			}
		})
	}
}
