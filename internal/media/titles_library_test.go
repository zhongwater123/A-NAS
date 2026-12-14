package media

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

const selectedTitlesLibrary = "library:titles-selected"

var titlesViewer = accounts.User{ID: "user:titles-viewer", Role: accounts.RoleMember, Status: accounts.UserStatusActive}
var pagedTitles = TitleQuery{Category: "movie", LibraryID: selectedTitlesLibrary, Genre: "科幻", Search: "影片", Sort: "name", Offset: 13, Limit: 40}

// Each library owns its shows and episodes, even when their names match.
func titlesLibraryFixture(t testing.TB, otherVideos int) *Service {
	t.Helper()
	ctx := t.Context()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "titles.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	tx, err := store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := tx.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	seed := func(id string, count int, genres string) {
		exec(`INSERT INTO libraries(id,name,kind,space_id,space_kind,created_by,created_at)
VALUES(?,?,'mixed','space:titles','shared','user:titles-viewer','2026-12-01T00:00:00Z')`, id, id)
		exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
INSERT INTO shows(id,library_id,key,title,genres,added_at)
SELECT ? || ':show:' || i, ?, 'series' || i, '剧集' || i, '["连续剧"]','2026-12-01T00:00:00Z' FROM n`, (count+11)/12, id, id)
		exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
INSERT INTO videos(id,library_id,entry_id,kind,show_id,season,episode,title,episode_title,year,genres,root_entry,file_name,size_bytes,modified_at,added_at,thumb_entry)
SELECT ? || ':video:' || i, ?, 'entry:' || i, CASE WHEN i % 4 = 0 THEN 'episode' ELSE 'movie' END,
 CASE WHEN i % 4 = 0 THEN ? || ':show:' || ((i-1)/12+1) ELSE NULL END,
 1, i % 12 + 1, CASE WHEN i = 4 THEN '午夜单集线索' ELSE '影片' || i END, '合成单集' || i, 2000 + i%20, ?,
 'root', 'synthetic-' || i || '.mkv', 3000000, '2026-12-01T00:00:00Z',
 strftime('%Y-%m-%dT%H:%M:%SZ','2026-12-01 00:00:00','+'||i||' seconds'), CASE WHEN i = 4 THEN 'synthetic-still' ELSE '' END
FROM n`, count, id, id, id, genres)
	}
	seed(selectedTitlesLibrary, 300, `["科幻","剧情"]`)
	if otherVideos > 0 {
		for i := 1; i <= 3; i++ {
			seed(fmt.Sprintf("library:titles-other-%d", i), otherVideos/3, `["纪录片"]`)
		}
	}
	exec(`INSERT INTO progress(user_id,video_id,position,duration,played_at,in_history)
VALUES (?,?,42,300,'2026-12-02T00:00:00Z',1)`, titlesViewer.ID, selectedTitlesLibrary+":video:1")
	exec(`INSERT INTO progress(user_id,video_id,position,duration,watched,played_at,in_history)
VALUES (?,?,300,300,1,'2026-12-02T00:00:00Z',1)`, titlesViewer.ID, selectedTitlesLibrary+":video:4")
	exec(`INSERT INTO favorites(user_id,target_id,created_at)
VALUES (?,?,'2026-12-02T00:00:00Z'),(?,?,'2026-12-02T00:00:00Z')`,
		titlesViewer.ID, selectedTitlesLibrary+":video:1", titlesViewer.ID, selectedTitlesLibrary+":show:1")
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	service, err := NewService(store, Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	return service
}

func TestLibraryTitlesUnaffectedByOtherLibraries(t *testing.T) {
	few := titlesLibraryFixture(t, 0)
	many := titlesLibraryFixture(t, 2700)
	showSearch := TitleQuery{LibraryID: selectedTitlesLibrary, Category: "show", Search: "午夜单集线索", Sort: "added"}
	for _, test := range []struct {
		name        string
		query       TitleQuery
		total, page int
	}{
		{"paged-movies", pagedTitles, 225, 40},
		{"episode-match", showSearch, 1, 1},
		{"progress-and-favorite", TitleQuery{LibraryID: selectedTitlesLibrary, Category: "movie", Search: "synthetic-1.mkv"}, 1, 1},
		{"end-of-page", TitleQuery{LibraryID: selectedTitlesLibrary, Category: "movie", Sort: "rating", Offset: 500, Limit: 1}, 225, 0},
		{"removed-library", TitleQuery{LibraryID: "library:removed", Category: "all"}, 0, 0},
		{"removed-movie-library", TitleQuery{LibraryID: "library:removed", Category: "movie"}, 0, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			want, err := few.Titles(t.Context(), titlesViewer, test.query)
			if err != nil {
				t.Fatal(err)
			}
			got, err := many.Titles(t.Context(), titlesViewer, test.query)
			if err != nil || !reflect.DeepEqual(want, got) {
				t.Fatalf("selected list changed with unrelated libraries: %v (totals %d and %d)", err, want.Total, got.Total)
			}
			if got.Total != test.total || len(got.Items) != test.page || got.Items == nil || got.Genres == nil {
				t.Fatalf("total=%d page=%d items=%v genres=%v", got.Total, len(got.Items), got.Items != nil, got.Genres)
			}
			for _, title := range got.Items {
				if test.query.Category == "movie" && title.Type != TypeMovie {
					t.Fatalf("movie category returned %q", title.Type)
				}
				if title.LibraryID != selectedTitlesLibrary {
					t.Fatalf("got unrelated title %q", title.ID)
				}
			}
			switch test.name {
			case "paged-movies":
				if !reflect.DeepEqual(got.Genres, []string{"剧情", "科幻"}) || got.Items[0].ID != selectedTitlesLibrary+":video:18" {
					t.Fatalf("unexpected genre ordering or page start: %v, %s", got.Genres, got.Items[0].ID)
				}
			case "episode-match":
				show := got.Items[0]
				if show.ID != selectedTitlesLibrary+":show:1" || show.Episodes != 3 || show.Watched != 1 || !show.Artwork.Thumb || !show.Favorite {
					t.Fatalf("incorrect episode-derived card: %+v", show)
				}
			case "progress-and-favorite":
				title := got.Items[0]
				if !title.Favorite || title.Progress == nil || title.Progress.Position != 42 {
					t.Fatalf("incorrect movie card: %+v", title)
				}
			}
			data, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("result SHA-256 %x", sha256.Sum256(data))
		})
	}
	t.Run("all-libraries", func(t *testing.T) {
		showSearch.LibraryID = ""
		got, err := many.Titles(t.Context(), titlesViewer, showSearch)
		if err != nil || got.Total != 4 || len(got.Items) != 4 {
			t.Fatalf("all-library episode search: total=%d page=%d err=%v", got.Total, len(got.Items), err)
		}
		libraries := make(map[string]bool)
		for _, title := range got.Items {
			libraries[title.LibraryID] = true
		}
		if len(libraries) != 4 || !libraries[selectedTitlesLibrary] {
			t.Fatalf("incomplete all-library search: %v", libraries)
		}
		data, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("result SHA-256 %x", sha256.Sum256(data))
	})
}

var pagedOtherTitles = TitleQuery{Category: "other", LibraryID: selectedTitlesLibrary, Genre: "家庭", Search: "影片", Sort: "name", Offset: 5, Limit: 9}

// Add regular standalone videos without changing the default/show fixture.
func otherTitlesFixture(t testing.TB, otherVideos int) *Service {
	t.Helper()
	service := titlesLibraryFixture(t, otherVideos)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := service.store.db.ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE videos SET kind='other', genres=CASE WHEN library_id=? THEN '["家庭"]' ELSE '["户外"]' END
WHERE kind='movie' AND year % 5 = 0`, selectedTitlesLibrary)
	exec(`INSERT INTO progress(user_id,video_id,position,duration,played_at,in_history)
VALUES (?,?,45,300,'2026-12-02T00:00:00Z',1)`, titlesViewer.ID, selectedTitlesLibrary+":video:5")
	exec(`INSERT INTO favorites(user_id,target_id,created_at)
VALUES (?,?,'2026-12-02T00:00:00Z')`, titlesViewer.ID, selectedTitlesLibrary+":video:5")
	return service
}

func TestOtherLibraryTitlesUnaffectedByOtherLibraries(t *testing.T) {
	few := otherTitlesFixture(t, 0)
	many := otherTitlesFixture(t, 2700)
	for _, test := range []struct {
		name        string
		query       TitleQuery
		total, page int
	}{
		{"paged-other", pagedOtherTitles, 45, 9},
		{"other-progress-and-favorite", TitleQuery{LibraryID: selectedTitlesLibrary, Category: "other", Search: "synthetic-5.mkv"}, 1, 1},
		{"removed-other-library", TitleQuery{LibraryID: "library:removed", Category: "other"}, 0, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			want, err := few.Titles(t.Context(), titlesViewer, test.query)
			if err != nil {
				t.Fatal(err)
			}
			got, err := many.Titles(t.Context(), titlesViewer, test.query)
			if err != nil || !reflect.DeepEqual(want, got) {
				t.Fatalf("other category changed with unrelated libraries: %v (totals %d and %d)", err, want.Total, got.Total)
			}
			if got.Total != test.total || len(got.Items) != test.page || got.Items == nil || got.Genres == nil {
				t.Fatalf("total=%d page=%d items=%v genres=%v", got.Total, len(got.Items), got.Items != nil, got.Genres)
			}
			for _, title := range got.Items {
				if title.Type != TypeOther || title.LibraryID != selectedTitlesLibrary {
					t.Fatalf("other category returned type %q from library %q", title.Type, title.LibraryID)
				}
			}
			switch test.name {
			case "paged-other":
				if !reflect.DeepEqual(got.Genres, []string{"家庭"}) || got.Items[0].ID != selectedTitlesLibrary+":video:35" {
					t.Fatalf("unexpected genre or page start: %v, %s", got.Genres, got.Items[0].ID)
				}
			case "other-progress-and-favorite":
				title := got.Items[0]
				if !title.Favorite || title.Progress == nil || title.Progress.Position != 45 {
					t.Fatalf("incorrect standalone video card: %+v", title)
				}
			}
			data, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("result SHA-256 %x", sha256.Sum256(data))
		})
	}
}

func BenchmarkMediaTitlesByLibrary(b *testing.B) {
	for _, test := range []struct {
		name        string
		otherVideos int
		all, other  bool
	}{
		{name: "selected300_others0"},
		{name: "selected300_others2700", otherVideos: 2700},
		{name: "selected300_others11700", otherVideos: 11700},
		{name: "other_selected300_others0", other: true},
		{name: "other_selected300_others2700", otherVideos: 2700, other: true},
		{name: "other_selected300_others11700", otherVideos: 11700, other: true},
		{name: "all12000", otherVideos: 11700, all: true},
	} {
		b.Run(test.name, func(b *testing.B) {
			query, total, page := pagedTitles, 225, 40
			fixture := titlesLibraryFixture
			if test.other {
				fixture = otherTitlesFixture
				query, total, page = pagedOtherTitles, 45, 9
			}
			if test.all {
				query.LibraryID = ""
			}
			service := fixture(b, test.otherVideos)
			b.ReportAllocs()
			for b.Loop() {
				got, err := service.Titles(b.Context(), titlesViewer, query)
				if err != nil || got.Total != total || len(got.Items) != page {
					b.Fatalf("total=%d page=%d err=%v", got.Total, len(got.Items), err)
				}
			}
		})
	}
}

func TestEpisodeNavigationWithDuplicateNames(t *testing.T) {
	s := titlesLibraryFixture(t, 36)
	ctx := t.Context()
	// Two roots can contain identically named copies of the same episode.
	_, err := s.store.db.ExecContext(ctx, `UPDATE videos SET episode=5, file_name='S01E05.mkv', root_entry=entry_id, thumb_entry=entry_id
WHERE show_id=? AND episode IN (5,9)`, selectedTitlesLibrary+":show:1")
	if err != nil {
		t.Fatal(err)
	}
	show, err := s.Show(ctx, titlesViewer, selectedTitlesLibrary+":show:1")
	if err != nil {
		t.Fatal(err)
	}
	if len(show.SeasonList) != 1 || len(show.SeasonList[0].Episodes) != 3 {
		t.Fatalf("unexpected seasons: %+v", show.SeasonList)
	}
	episodes := show.SeasonList[0].Episodes
	if episodes[1].ID != selectedTitlesLibrary+":video:4" || episodes[2].ID != selectedTitlesLibrary+":video:8" {
		t.Fatalf("duplicate source order: %+v", episodes)
	}
	full, err := s.loadCatalog(ctx, titlesViewer)
	if err != nil {
		t.Fatal(err)
	}
	if want := full.shows[show.ID].artwork(); show.Artwork != want {
		t.Fatalf("show artwork %+v, full catalog %+v", show.Artwork, want)
	}
	for i, episode := range episodes {
		video, err := s.Video(ctx, titlesViewer, episode.ID)
		if err != nil {
			t.Fatal(err)
		}
		var previous, next string
		if i > 0 {
			previous = episodes[i-1].ID
		}
		if i+1 < len(episodes) {
			next = episodes[i+1].ID
		}
		if video.Previous != previous || video.Next != next {
			t.Errorf("%s: neighbors (%q,%q), want (%q,%q)", episode.ID, video.Previous, video.Next, previous, next)
		}
	}
}
