package photos

import (
	"path/filepath"
	"testing"
)

func BenchmarkAlbumPhotoPage(b *testing.B) {
	ctx := b.Context()
	s, err := Open(filepath.Join(b.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })
	p := Principal{UserID: "synthetic-member"}
	l, ok, err := s.ownLibrary(ctx, p)
	if err != nil || !ok {
		b.Fatalf("fixture: %t %v", ok, err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer tx.Rollback()
	const seq = `WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<?) `
	const at = "2026-08-20T00:00:00.000000000Z"
	if _, err = tx.ExecContext(ctx, seq+`INSERT INTO objects(id,size_bytes,media_type,created_at)
SELECT printf('%064x',v),10,'image/jpeg',? FROM n`, 49999, at); err != nil {
		b.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, seq+`INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at)
SELECT printf('asset:%06d',v),?,printf('%064x',v),printf('photo-%06d.jpg',v),?,
strftime('%Y-%m-%dT%H:%M:%S.000000000Z','2023-01-01',printf('+%d seconds',v/4)) FROM n`, 49999, l.id, p.UserID); err != nil {
		b.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, seq+`INSERT INTO albums(id,library_id,name,created_by,created_at)
SELECT printf('album:%03d',v),?,printf('album-%03d',v),?,? FROM n`, 25, l.id, p.UserID, at); err != nil {
		b.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, seq+`INSERT INTO album_assets(album_id,asset_id,added_by,added_at)
SELECT printf('album:%03d',v%25),printf('asset:%06d',v),?,? FROM n`, 49999, p.UserID, at); err != nil {
		b.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO albums(id,library_id,name,created_by,created_at) VALUES('all-history',?,'all-history',?,?)", l.id, p.UserID, at); err != nil {
		b.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO album_assets(album_id,asset_id,added_by,added_at)
SELECT 'all-history',id,?,? FROM assets WHERE library_id=?`, p.UserID, at, l.id); err != nil {
		b.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		b.Fatal(err)
	}
	for _, album := range []string{"album:024", "all-history"} {
		b.Run(album, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				page, err := s.AlbumPhotos(ctx, p, album, "", 50)
				if err != nil || len(page.Assets) != 50 || page.Next == "" || page.Assets[0].ID != "asset:049999" {
					b.Fatalf("wrong page: count %d, err %v", len(page.Assets), err)
				}
			}
		})
	}
}
