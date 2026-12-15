package photos

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func BenchmarkTimelineMonthSummary(b *testing.B) {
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
		n := fixture.count
		b.Run(fixture.name, func(b *testing.B) {
			ctx := b.Context()
			loc, err := time.LoadLocation("Asia/Shanghai")
			if err != nil {
				b.Fatal(err)
			}
			s, err := Open(filepath.Join(b.TempDir(), "photos"), Options{Location: loc, DisableCapacityReserve: true})
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = s.Close() })
			principal := Principal{UserID: "synthetic-owner"}
			lib, ok, err := s.ownLibrary(ctx, principal)
			if err != nil || !ok {
				b.Fatalf("own: %t, %v", ok, err)
			}
			tx, err := s.db.BeginTx(ctx, nil)
			if err != nil {
				b.Fatal(err)
			}
			defer tx.Rollback()
			const seq = `WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<?) `
			if _, err = tx.ExecContext(ctx, seq+`INSERT INTO objects(id,size_bytes,media_type,created_at)
SELECT printf('%064x',v),10,CASE WHEN v%50=0 THEN 'video/mp4' ELSE 'image/jpeg' END,'2022-01-01T00:00:00.000000000Z' FROM n`, n-1); err != nil {
				b.Fatal(err)
			}
			if _, err = tx.ExecContext(ctx, seq+`INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at)
SELECT printf('asset:%06d',v),?,printf('%064x',v),printf('photo-%06d.jpg',v),?,
strftime('%Y-%m-%dT%H:%M:%S.000000000Z','2022-01-01',printf('+%d seconds',v*?)) FROM n`, n-1, lib.id, principal.UserID, fixture.secondsApart); err != nil {
				b.Fatal(err)
			}
			if _, err = tx.ExecContext(ctx, seq+`INSERT INTO videos(object_id,duration,info)
SELECT printf('%064x',v),1,'{}' FROM n WHERE v%50=0`, n-1); err != nil {
				b.Fatal(err)
			}
			if err = tx.Commit(); err != nil {
				b.Fatal(err)
			}
			want, err := s.timelineMonthsByScan(ctx, principal, lib.id)
			if err != nil {
				b.Fatal(err)
			}
			if got, err := s.TimelineMonths(ctx, principal, lib.id); err != nil || !slices.Equal(want, got) {
				b.Fatalf("mismatch: %v %v vs %v", got, err, want)
			}
			b.Run("scan", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					visible, err := s.visibleLibrary(ctx, s.db, principal, lib.id)
					if err != nil {
						b.Fatal(err)
					}
					if _, err := s.timelineMonthsByScan(ctx, principal, visible.id); err != nil {
						b.Fatal(err)
					}
				}
			})
			b.Run("ranges", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if _, err := s.TimelineMonths(ctx, principal, lib.id); err != nil {
						b.Fatal(err)
					}
				}
			})
		})
	}
}
