package media

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func BenchmarkMediaDetails(b *testing.B) {
	for _, unrelated := range []int{10, 3000} {
		b.Run(fmt.Sprintf("unrelated-%d", unrelated), func(b *testing.B) {
			ctx := b.Context()
			store, err := OpenSQLite(filepath.Join(b.TempDir(), "media.db"))
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = store.Close() })
			const seed = `
INSERT INTO libraries(id,name,kind,space_id,space_kind,created_by,created_at)
VALUES ('library','合成影视库','mixed','shared-space','shared','viewer','2026-01-01T00:00:00Z');
INSERT INTO shows(id,library_id,key,title,plot,added_at)
VALUES ('target-show','library','target-show','合成剧集','剧情','2026-01-01T00:00:00Z');
INSERT INTO videos(id,library_id,entry_id,kind,show_id,season,episode,title,root_entry,folder,file_name,size_bytes,modified_at,added_at,thumb_entry)
VALUES
 ('target-film','library','film','movie',NULL,0,0,'合成电影','root','','film.mp4',1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',''),
 ('target-episode','library','ep1','episode','target-show',1,1,'第一集','root','','ep1.mp4',1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',''),
 ('next-episode','library','ep2','episode','target-show',1,2,'第二集','root','','ep2.mp4',1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','thumbnail');
`
			if _, err := store.db.ExecContext(ctx, seed); err != nil {
				b.Fatal(err)
			}
			const more = `
WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ?)
INSERT INTO videos(id,library_id,entry_id,kind,title,root_entry,folder,file_name,size_bytes,modified_at,added_at,genres)
SELECT printf('other-%d',n),'library',printf('file-%d',n),'movie','无关电影','root','影片','film.mp4',1,
 '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','["剧情"]' FROM ids;
`
			if _, err := store.db.ExecContext(ctx, more, unrelated); err != nil {
				b.Fatal(err)
			}
			if _, err := store.db.ExecContext(ctx, `
INSERT INTO progress(user_id,video_id,position,duration)
SELECT 'viewer',id,10,100 FROM videos;
INSERT INTO favorites(user_id,target_id,created_at)
SELECT 'viewer',id,'2026-01-01T00:00:00Z' FROM videos;
`); err != nil {
				b.Fatal(err)
			}
			service := &Service{store: store}
			viewer := accounts.User{ID: "viewer", Status: accounts.UserStatusActive}
			b.Run("show", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					detail, err := service.Show(ctx, viewer, "target-show")
					if err != nil || detail.Episodes != 2 {
						b.Fatalf("show = %+v, %v", detail, err)
					}
				}
			})
			for _, id := range []string{"target-film", "target-episode"} {
				b.Run(id, func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						detail, err := service.Video(ctx, viewer, id)
						if err != nil || detail.ID != id || !detail.Favorite || detail.Progress == nil {
							b.Fatalf("video = %+v, %v", detail, err)
						}
					}
				})
			}
		})
	}
}
