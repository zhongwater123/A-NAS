package media

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

type homeFixture struct {
	tx *sql.Tx
	tb testing.TB
}

func seedHome(tb testing.TB, seed func(homeFixture)) (*Service, accounts.User) {
	tb.Helper()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "media.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	s, err := NewService(store, Options{})
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(s.Close)
	tx, err := store.db.BeginTx(tb.Context(), nil)
	if err != nil {
		tb.Fatal(err)
	}
	defer tx.Rollback()
	data := homeFixture{tx: tx, tb: tb}
	data.exec(`INSERT INTO libraries (id,name,kind,space_id,space_kind,created_by,created_at)
		VALUES ('shared','影视','mixed','space','shared','member','2026-01-01T00:00:00Z')`)
	seed(data)
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	return s, accounts.User{ID: "member", Status: accounts.UserStatusActive}
}

func (f homeFixture) exec(query string, args ...any) {
	f.tb.Helper()
	if _, err := f.tx.ExecContext(f.tb.Context(), query, args...); err != nil {
		f.tb.Fatal(err)
	}
}

func (f homeFixture) video(id, kind, title, date, thumb string) {
	f.tb.Helper()
	f.exec(`INSERT INTO videos (id,library_id,entry_id,kind,title,root_entry,file_name,size_bytes,modified_at,added_at,thumb_entry)
		VALUES (?, 'shared', ?, ?, ?, 'root', ?, 10, '2026-01-01T00:00:00Z', ?, ?)`, id, id, kind, title, id+".mp4", date, thumb)
}

func (f homeFixture) show(id, title, date, backdrop string, episodes int) {
	f.tb.Helper()
	f.exec(`INSERT INTO shows (id,library_id,key,title,added_at,backdrop_entry) VALUES (?, 'shared', ?, ?, ?, ?)`,
		id, id, title, date, backdrop)
	for i := range episodes {
		episodeID := fmt.Sprintf("%s-ep%d", id, i+1)
		f.exec(`INSERT INTO videos (id,library_id,entry_id,kind,title,show_id,season,episode,root_entry,file_name,size_bytes,modified_at,added_at)
			VALUES (?, 'shared', ?, 'episode', '', ?, 1, ?, 'root', ?, 10, '2026-01-01T00:00:00Z', ?)`,
			episodeID, episodeID, id, i+1, episodeID+".mp4", date)
	}
}

func requireHomeIDs(t *testing.T, row string, cards []Title, want []string) {
	t.Helper()
	got := make([]string, 0, len(cards))
	for _, card := range cards {
		got = append(got, card.ID)
	}
	if !slices.Equal(got, want) || cards == nil {
		t.Fatalf("%s = %v (nil=%v), want %v", row, got, cards == nil, want)
	}
}

func TestHomeKeepsCategoryOrderLimitsAndOlderFeatured(t *testing.T) {
	const (
		old   = "2026-01-01T00:00:00Z"
		newer = "2026-01-02T00:00:00Z"
	)
	s, actor := seedHome(t, func(f homeFixture) {
		for i := 24; i >= 1; i-- {
			f.video(fmt.Sprintf("movie-%02d", i), "movie", fmt.Sprintf("影片 %d", i), newer, "")
		}
		f.video("other", "other", "影片 0", newer, "other-art")
		f.show("show-02", "影片 2", newer, "", 1)
		f.show("show-empty", "影片 0", newer, "", 0)
		f.show("show-old", "较早的剧", old, "show-art", 2)
		f.video("continue", "movie", "继续看", old, "movie-art")
		f.exec(`INSERT INTO progress(user_id,video_id,position,duration,played_at,in_history)
			VALUES ('member','continue',10,30,'2026-01-03T00:00:00Z',1)`)
		f.exec(`INSERT INTO favorites(user_id,target_id,created_at) VALUES ('member','show-old','2026-01-04T00:00:00Z')`)
	})
	home, err := s.Home(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	movies := make([]string, 20)
	for i := range movies {
		movies[i] = fmt.Sprintf("movie-%02d", i+1)
	}
	recent := append([]string{"other", "movie-01", "movie-02", "show-02"}, movies[2:18]...)
	requireHomeIDs(t, "recent", home.Recent, recent)
	requireHomeIDs(t, "movies", home.Movies, movies)
	requireHomeIDs(t, "shows", home.Shows, []string{"show-02", "show-old"})
	requireHomeIDs(t, "others", home.Others, []string{"other"})
	requireHomeIDs(t, "continue", home.Continue, []string{"continue"})
	requireHomeIDs(t, "featured", home.Featured, []string{"continue", "show-old"})
	requireHomeIDs(t, "favorites", home.Favorites, []string{"show-old"})
}

func TestHomeFallsBackToOtherArtworkAndKeepsEmptyRows(t *testing.T) {
	s, actor := seedHome(t, func(f homeFixture) {
		f.video("other", "other", "花絮", "2026-01-01T00:00:00Z", "other-art")
	})
	home, err := s.Home(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	requireHomeIDs(t, "featured", home.Featured, []string{"other"})
	requireHomeIDs(t, "movies", home.Movies, nil)
	requireHomeIDs(t, "shows", home.Shows, nil)
	requireHomeIDs(t, "continue", home.Continue, nil)
	requireHomeIDs(t, "favorites", home.Favorites, nil)
}

func BenchmarkHomeCatalog(b *testing.B) {
	for _, count := range []int{30, 2400} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			s, actor := seedHome(b, func(f homeFixture) {
				for i := range count {
					id := fmt.Sprint(i)
					title := fmt.Sprintf("影片 %d", count-i)
					date := fmt.Sprintf("2026-01-%02dT00:00:00Z", 1+i%19)
					image := ""
					if i%23 == 0 {
						image = "art"
					}
					switch i % 10 {
					case 0:
						f.show(id, title, date, image, 8)
					case 1, 2:
						f.video(id, "other", title, date, image)
					default:
						f.video(id, "movie", title, date, image)
					}
				}
			})
			b.ReportAllocs()
			for b.Loop() {
				out, err := s.Home(b.Context(), actor)
				if err != nil || len(out.Recent) != 20 {
					b.Fatalf("recent=%d err=%v", len(out.Recent), err)
				}
			}
		})
	}
}
