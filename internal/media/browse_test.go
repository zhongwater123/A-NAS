package media

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func TestTitlesFilterSortAndPage(t *testing.T) {
	service := newCatalog(t)
	seed(service, "libraries", row{"id": "library:second"})
	seed(service, "shows",
		row{"id": "show:season", "title": "漫长的季节", "year": 2023, "rating": 9.4, "genres": `["剧情"]`},
		row{"id": "show:empty", "title": "没有剧集"})
	seed(service, "videos",
		row{"id": "video:alien", "title": "异形", "original_title": "Alien", "year": 1979, "rating": 8.5, "genres": `["科幻","恐怖"]`, "added_at": day(3)},
		row{"id": "video:dune", "title": "沙丘", "year": 2021, "rating": 8, "genres": `["科幻"]`, "added_at": day(5)},
		row{"id": "video:party", "title": "家庭聚会", "kind": "other", "added_at": day(4)},
		row{"id": "video:up", "title": "飞屋环游记", "year": 2009, "rating": 8, "genres": `["动画"]`, "library_id": "library:second"},
		row{"id": "video:trip", "title": "旅行", "kind": "other", "library_id": "library:alice", "added_at": day(2)},
		row{"id": "video:e1", "title": "午夜线索", "kind": "episode", "show_id": "show:season", "season": 1, "episode": 1, "added_at": day(6)})
	seed(service, "progress", row{"user_id": "bob", "video_id": "video:dune", "position": 42})
	seed(service, "favorites", row{"user_id": "bob", "target_id": "video:alien", "created_at": day(7)})
	all := []string{"科幻", "剧情", "动画", "恐怖"}
	for _, tc := range []struct {
		name   string
		actor  accounts.User
		query  TitleQuery
		want   string
		total  int
		genres []string
	}{
		{"everything, newest first", catalogAlice, TitleQuery{}, "show:season video:dune video:party video:alien video:trip video:up", 6, all},
		{"nobody else's library", catalogBob, TitleQuery{Category: "all"}, "show:season video:dune video:party video:alien video:up", 5, all},
		{"films", catalogBob, TitleQuery{Category: "movie"}, "video:dune video:alien video:up", 3, []string{"科幻", "动画", "恐怖"}},
		{"shows", catalogBob, TitleQuery{Category: "show"}, "show:season", 1, []string{"剧情"}},
		{"other videos", catalogBob, TitleQuery{Category: "other"}, "video:party", 1, nil},
		{"a library", catalogBob, TitleQuery{LibraryID: "library:second"}, "video:up", 1, []string{"动画"}},
		{"a library's films", catalogBob, TitleQuery{LibraryID: "library:second", Category: "movie"}, "video:up", 1, []string{"动画"}},
		{"another member's library", catalogBob, TitleQuery{LibraryID: "library:alice", Category: "other"}, "", 0, nil},
		{"a genre, with the others to choose from", catalogBob, TitleQuery{Genre: "科幻"}, "video:dune video:alien", 2, all},
		{"the original title", catalogBob, TitleQuery{Search: " aLIEN "}, "video:alien", 1, []string{"恐怖", "科幻"}},
		{"a file name", catalogBob, TitleQuery{Search: "party.mp4"}, "video:party", 1, nil},
		{"an episode's title", catalogBob, TitleQuery{Search: "午夜"}, "show:season", 1, []string{"剧情"}},
		{"by name", catalogAlice, TitleQuery{Sort: "name"}, "video:up video:party video:trip show:season video:dune video:alien", 6, all},
		{"by year, then name", catalogAlice, TitleQuery{Sort: "year"}, "show:season video:dune video:up video:alien video:party video:trip", 6, all},
		{"by rating, then name", catalogAlice, TitleQuery{Sort: "rating"}, "show:season video:alien video:up video:dune video:party video:trip", 6, all},
		{"a page", catalogAlice, TitleQuery{Offset: 1, Limit: 2}, "video:dune video:party", 6, all},
		{"past the end", catalogAlice, TitleQuery{Offset: 7}, "", 6, all},
	} {
		got := must(service.Titles(t.Context(), tc.actor, tc.query))
		if ids(got.Items) != tc.want || got.Total != tc.total || !slices.Equal(got.Genres, tc.genres) || got.Items == nil || got.Genres == nil {
			t.Errorf("%s: %s of %d, genres %v\nwant %s of %d, genres %v", tc.name, ids(got.Items), got.Total, got.Genres, tc.want, tc.total, tc.genres)
		}
	}
	// The page of one library reads less of the catalog for the same cards.
	films := must(service.Titles(t.Context(), catalogBob, TitleQuery{Category: "movie"})).Items[:2]
	page := must(service.Titles(t.Context(), catalogBob, TitleQuery{LibraryID: "library:shared", Category: "movie"})).Items
	if !reflect.DeepEqual(page, films) || page[0].Progress == nil || page[0].Progress.Position != 42 || !page[1].Favorite {
		t.Errorf("films of a library = %+v\nwant %+v with progress and favorite", page, films)
	}
	_, err := service.Titles(t.Context(), catalogBob, TitleQuery{Category: "music"})
	wantErr(t, "an unknown category", err, ErrInvalid)
	for bounds, want := range map[[3]int][2]int{
		{0, 0, 1000}: {0, 60}, {0, 500, 1000}: {0, 500}, {0, 501, 1000}: {0, 500}, {-5, 10, 20}: {0, 10}, {15, 10, 20}: {15, 20},
	} {
		if start, end := pageBounds(bounds[0], bounds[1], bounds[2]); start != want[0] || end != want[1] {
			t.Errorf("pageBounds(%v) = %d, %d; want %v", bounds, start, end, want)
		}
	}
}

// The start page: what to go on with, the newest of each kind, and a banner
// of titles with a wide image, films and shows before other videos.
func TestHomeKeepsCategoryOrderLimitsAndOlderFeatured(t *testing.T) {
	service := newCatalog(t)
	var newest []string
	for i := 1; i <= 24; i++ {
		id := fmt.Sprintf("video:%02d", i)
		newest = append(newest, id)
		seed(service, "videos", row{"id": id, "title": fmt.Sprintf("影片 %d", i), "added_at": day(9)})
	}
	seed(service, "shows",
		row{"id": "show:new", "title": "影片 2 剧集"},
		row{"id": "show:empty", "title": "影片 0"},
		row{"id": "show:old", "title": "较早的剧", "backdrop_entry": "art"},
		row{"id": "show:done", "title": "看完的剧"})
	seed(service, "videos",
		row{"id": "video:other", "title": "影片 0", "kind": "other", "added_at": day(9), "thumb_entry": "art"},
		row{"id": "video:begun", "title": "继续看", "added_at": day(2), "thumb_entry": "art"},
		row{"id": "video:opened", "title": "刚打开", "added_at": day(2)},
		row{"id": "video:seen", "title": "看完了", "added_at": day(2)},
		row{"id": "video:new1", "kind": "episode", "show_id": "show:new", "episode": 1, "added_at": day(9)},
		row{"id": "video:old1", "kind": "episode", "show_id": "show:old", "episode": 1},
		row{"id": "video:old2", "kind": "episode", "show_id": "show:old", "episode": 2},
		row{"id": "video:old3", "kind": "episode", "show_id": "show:old", "episode": 3},
		row{"id": "video:done1", "kind": "episode", "show_id": "show:done", "episode": 1})
	seed(service, "progress",
		row{"user_id": "bob", "video_id": "video:begun", "position": 10, "played_at": day(10)},
		row{"user_id": "bob", "video_id": "video:opened", "position": 0, "played_at": day(11)},
		row{"user_id": "bob", "video_id": "video:seen", "watched": 1, "played_at": day(12)},
		row{"user_id": "bob", "video_id": "video:old1", "watched": 1, "played_at": day(13)},
		row{"user_id": "bob", "video_id": "video:old2", "watched": 1, "played_at": day(14)},
		row{"user_id": "bob", "video_id": "video:done1", "watched": 1, "played_at": day(15)})
	seed(service, "favorites",
		row{"user_id": "bob", "target_id": "show:old", "created_at": day(3)},
		row{"user_id": "bob", "target_id": "video:begun", "created_at": day(4)})
	home := must(service.Home(t.Context(), catalogBob))
	for _, tc := range []struct {
		name string
		got  []Title
		want string
	}{
		{"continue", home.Continue, "video:old3 video:begun"},
		{"recent", home.Recent, "video:other video:01 video:02 show:new " + strings.Join(newest[2:18], " ")},
		{"movies", home.Movies, strings.Join(newest[:20], " ")},
		{"shows", home.Shows, "show:new show:old show:done"},
		{"others", home.Others, "video:other"},
		{"favorites", home.Favorites, "video:begun show:old"},
		{"featured", home.Featured, "video:old3 video:begun"},
	} {
		if ids(tc.got) != tc.want {
			t.Errorf("%s = %s\nwant %s", tc.name, ids(tc.got), tc.want)
		}
	}
	if home.Libraries != 1 || home.Scanning {
		t.Errorf("libraries = %d, scanning = %v", home.Libraries, home.Scanning)
	}
	change(service, "UPDATE videos SET backdrop_entry = 'art' WHERE kind = 'movie'")
	home = must(service.Home(t.Context(), catalogBob))
	if want := "video:old3 video:begun video:01 video:02 video:03 video:04"; ids(home.Featured) != want {
		t.Errorf("with more to feature: %s, want %s", ids(home.Featured), want)
	}

	// Alone, another video is featured, and an empty row is a list.
	change(service, "DELETE FROM videos WHERE id <> 'video:other'")
	home = must(service.Home(t.Context(), catalogBob))
	if encoded := string(must(json.Marshal(home))); ids(home.Featured) != "video:other" || strings.Contains(encoded, "null") {
		t.Errorf("home of one other video = %s", encoded)
	}
}

// The play button goes on with the episode last played, or the one after it.
func TestAShowGoesOnWhereItWasLeft(t *testing.T) {
	show := &showRow{episodes: []*videoRow{{ID: "1"}, {ID: "2"}, {ID: "3"}}}
	at := func(minute int, watched bool) progressRow {
		return progressRow{Watched: watched, PlayedAt: time.Date(2026, 1, 1, 0, minute, 0, 0, time.UTC)}
	}
	for _, tc := range []struct {
		name     string
		progress map[string]progressRow
		want     string
	}{
		{"never played", nil, "1"},
		{"in the second", map[string]progressRow{"1": at(1, true), "2": at(2, false)}, "2"},
		{"after the first", map[string]progressRow{"1": at(1, true)}, "2"},
		{"after the second, the first left out", map[string]progressRow{"2": at(1, true)}, "3"},
		{"past one already watched", map[string]progressRow{"1": at(2, true), "2": at(1, true)}, "3"},
		{"after the last", map[string]progressRow{"1": at(1, true), "3": at(2, true)}, "2"},
		{"marked watched, not played", map[string]progressRow{"1": {Watched: true}}, "2"},
		{"all watched", map[string]progressRow{"1": at(1, true), "2": at(2, true), "3": at(3, true)}, "1"},
	} {
		if got := (&catalog{progress: tc.progress}).nextEpisode(show); got.ID != tc.want {
			t.Errorf("%s: episode %s, want %s", tc.name, got.ID, tc.want)
		}
	}
}

func TestShowDetailOrdersEpisodesAndKnowsTheirNeighbours(t *testing.T) {
	service := newCatalog(t)
	seed(service, "shows", row{"id": "show:s", "title": "漫长的季节", "original_title": "The Long Season", "year": 2023, "plot": "东北小城",
		"genres": `["剧情"]`, "rating": 9.4, "poster_entry": "art", "nfo": `{"title":"漫长的季节"}`})
	episode := func(id string, season, number, added int, file string) {
		seed(service, "videos", row{"id": "video:" + id, "kind": "episode", "show_id": "show:s", "season": season, "episode": number, "title": "",
			"added_at": day(added), "file_name": file, "entry_id": id, "duration": 60, "frame_state": "none"})
	}
	// Seeded out of order. The two of the same name lie in different folders.
	episode("special", 0, 1, 2, "SP.mp4")
	episode("next", 2, 1, 9, "S2.mp4")
	episode("unnumbered", 1, 0, 2, "访谈.mp4")
	episode("same-b", 1, 2, 2, "02.mp4")
	episode("same-a", 1, 2, 2, "02.mp4")
	episode("first", 1, 1, 2, "01.mp4")
	change(service, "UPDATE videos SET title = '开端', plot = '第一集', thumb_entry = 'art', width = 1920, height = 1080 WHERE id = 'video:first'")
	seed(service, "progress", row{"user_id": "bob", "video_id": "video:first", "watched": 1, "duration": 60, "played_at": day(10)})
	seed(service, "favorites", row{"user_id": "bob", "target_id": "show:s", "created_at": day(3)})
	seed(service, "collections", row{"id": "collection:1", "owner_user_id": "bob", "name": "周末", "created_at": day(1), "updated_at": day(1)},
		row{"id": "collection:2", "owner_user_id": "alice", "name": "别人的", "created_at": day(1), "updated_at": day(1)})
	seed(service, "collection_members", row{"collection_id": "collection:1", "target_id": "show:s", "added_at": day(1)},
		row{"collection_id": "collection:2", "target_id": "show:s", "added_at": day(1)})

	got := must(service.Show(t.Context(), catalogBob, "show:s"))
	played := parseTime(day(10))
	described := func(id string, season, number, added int, title, file string) Episode {
		return Episode{ID: "video:" + id, Season: season, Episode: number, Title: title, Duration: 60, AddedAt: parseTime(day(added)), File: file}
	}
	first := described("first", 1, 1, 2, "开端", "01.mp4")
	first.Plot, first.Artwork, first.Progress = "第一集", Artwork{Backdrop: true, Thumb: true}, &Progress{Duration: 60, Watched: true, PlayedAt: &played}
	second := described("same-a", 1, 2, 2, "第 2 集", "02.mp4")
	want := ShowDetail{
		Title: Title{
			ID: "show:s", Type: TypeShow, LibraryID: "library:shared", Title: "漫长的季节", OriginalTitle: "The Long Season", Year: 2023,
			Genres: []string{"剧情"}, Rating: 9.4, AddedAt: parseTime(day(9)), Resolution: "1080p", Favorite: true,
			Artwork: Artwork{Poster: true, Backdrop: true, Thumb: true, Version: got.Artwork.Version}, Seasons: 3, Episodes: 6, Watched: 1,
		},
		Plot: "东北小城", Next: &second, NamedByNFO: true, Collections: []CollectionRef{{ID: "collection:1", Name: "周末"}},
		SeasonList: []Season{
			{Number: 1, Episodes: []Episode{first, second, described("same-b", 1, 2, 2, "第 2 集", "02.mp4"), described("unnumbered", 1, 0, 2, "访谈", "访谈.mp4")}},
			{Number: 2, Episodes: []Episode{described("next", 2, 1, 9, "第 1 集", "S2.mp4")}},
			{Number: 0, Episodes: []Episode{described("special", 0, 1, 2, "第 1 集", "SP.mp4")}},
		},
	}
	var order []string
	for _, season := range got.SeasonList {
		for i := range season.Episodes {
			season.Episodes[i].Artwork.Version = ""
			order = append(order, season.Episodes[i].ID)
		}
	}
	got.Next.Artwork.Version = ""
	if !reflect.DeepEqual(got, want) {
		t.Errorf("show = %+v\nwant %+v", got, want)
	}
	for i, id := range order {
		detail := must(service.Video(t.Context(), catalogBob, id))
		if neighbours := strings.Join([]string{detail.Previous, id, detail.Next}, " "); !strings.Contains(" "+strings.Join(order, " ")+" ", neighbours) ||
			(detail.Previous == "") != (i == 0) || (detail.Next == "") != (i == len(order)-1) {
			t.Errorf("neighbours are %q in %q", neighbours, order)
		}
	}
	// An episode without a picture or plot of its own shows the show's.
	if detail := must(service.Video(t.Context(), catalogAlice, "video:next")); detail.ShowID != "show:s" || detail.ShowTitle != "漫长的季节" ||
		detail.Season != 2 || detail.Episode != 1 || detail.Title.Title != "第 1 集" || detail.Plot != "东北小城" ||
		!detail.Artwork.Thumb || detail.Artwork.Poster || detail.NamedByNFO {
		t.Errorf("episode = %+v", detail)
	}
	change(service, "UPDATE libraries SET space_kind = 'private', owner_user_id = 'alice' WHERE id = 'library:shared'")
	for _, id := range []string{"show:gone", "show:s"} {
		_, err := service.Show(t.Context(), catalogBob, id)
		wantErr(t, id+" for someone who may not see it", err, ErrNotFound)
	}
}

func TestVideoDetailDescribesTheFileAndItsTracks(t *testing.T) {
	service := newCatalog(t)
	probe := MediaInfo{
		Container: "matroska,webm", Duration: 100, Bitrate: 5000, Video: &VideoStream{Codec: "hevc", Width: 3840, Height: 1600, FrameRate: 24},
		Audio:     []AudioStream{{Index: 1, Codec: "eac3", Channels: 6, Language: "chi", Default: true}, {Index: 2, Codec: "aac", Channels: 2, Title: "导演评论"}},
		Subtitles: []SubtitleStream{{Index: 3, Codec: "subrip", Language: "eng", Forced: true}, {Index: 4, Codec: "hdmv_pgs_subtitle"}, {Index: 5, Codec: "ass"}},
	}
	seed(service, "library_folders", row{"library_id": "library:alice", "entry_id": "root", "position": 0, "name": "电影"})
	seed(service, "videos", row{
		"id": "video:heat", "library_id": "library:alice", "title": "盗火线", "original_title": "Heat", "year": 1995, "genres": `["犯罪"]`, "rating": 8.3,
		"plot": "洛杉矶", "collection": "曼恩", "folder": "Heat (1995)", "file_name": "Heat.mkv", "size_bytes": 5 << 30, "modified_at": day(2), "added_at": day(3),
		"poster_entry": "art", "probe_state": "ready", "frame_state": "none", "duration": 100, "width": 3840, "height": 1600, "hdr": "HDR10",
		"probe": string(must(json.Marshal(probe))), "nfo": `{"title":"盗火线"}`,
		"subtitles": `[{"entryId":"sub","format":"srt","language":"zh-Hans","label":"简体中文"}]`,
	})
	seed(service, "progress", row{"user_id": "alice", "video_id": "video:heat", "position": 42, "duration": 100, "played_at": day(4)})
	seed(service, "favorites", row{"user_id": "alice", "target_id": "video:heat", "created_at": day(4)})
	got, played := must(service.Video(t.Context(), catalogAlice, "video:heat")), parseTime(day(4))
	if want := (VideoDetail{
		Title: Title{
			ID: "video:heat", Type: TypeMovie, LibraryID: "library:alice", Title: "盗火线", OriginalTitle: "Heat", Year: 1995, Genres: []string{"犯罪"},
			Rating: 8.3, AddedAt: parseTime(day(3)), Duration: 100, Resolution: "4K", HDR: "HDR10", Favorite: true,
			Artwork:  Artwork{Poster: true, Version: got.Artwork.Version},
			Progress: &Progress{Position: 42, Duration: 100, PlayedAt: &played},
		},
		Plot: "洛杉矶", File: VideoFile{Name: "Heat.mkv", Folder: "电影/Heat (1995)", SizeBytes: 5 << 30, ModifiedAt: parseTime(day(2))},
		Media:      &MediaSummary{Container: "MKV", VideoCodec: "HEVC", AudioCodec: "E-AC3", Width: 3840, Height: 1600, FrameRate: 24, Bitrate: 5000},
		ProbeState: "ready", Collection: "曼恩", Collections: []CollectionRef{}, NamedByNFO: true,
		Audio: []AudioTrack{
			{Index: 0, Label: "中文 · E-AC3 · 5.1", Language: "chi", Codec: "E-AC3", Channels: 6, Default: true},
			{Index: 1, Label: "导演评论 · AAC · 立体声", Codec: "AAC", Channels: 2},
		},
		Subtitles: []SubtitleTrack{
			{ID: "x0", Label: "简体中文", Language: "zh-Hans", External: true},
			{ID: "s3", Label: "英语", Language: "eng", Default: true},
			{ID: "s5", Label: "内嵌字幕 3"},
		},
	}); !reflect.DeepEqual(got, want) {
		t.Errorf("video = %+v\nwant %+v", got, want)
	}
	for _, id := range []string{"video:gone", "video:heat"} {
		_, err := service.Video(t.Context(), catalogAdmin, id)
		wantErr(t, id+" for someone who may not see it", err, ErrNotFound)
	}
	for size, want := range map[[2]int]string{
		{3800, 0}: "4K", {3799, 2099}: "1080p", {1900, 0}: "1080p", {1899, 1059}: "720p", {1260, 0}: "720p", {1259, 699}: "SD", {0, 0}: "",
	} {
		if got := resolution(size[0], size[1]); got != want {
			t.Errorf("resolution(%v) = %s, want %s", size, got, want)
		}
	}
	for file, want := range map[[2]string]string{
		{"mov,mp4", "a.MOV"}: "MOV", {"mov,mp4", "a.mp4"}: "MP4", {"matroska,webm", "a.webm"}: "WebM", {"avi", "a.avi"}: "AVI", {"ogg", "a"}: "OGG",
	} {
		if got := containerLabel(file[0], file[1]); got != want {
			t.Errorf("containerLabel(%v) = %s, want %s", file, got, want)
		}
	}
}

func TestFolderBrowsePreservesCountsCoversAndScope(t *testing.T) {
	service := newCatalog(t)
	seed(service, "library_folders",
		row{"library_id": "library:shared", "entry_id": "films", "position": 0, "name": "电影", "path": "影视/电影"},
		row{"library_id": "library:shared", "entry_id": "empty", "position": 1, "name": "空", "path": "空", "missing": 1},
		row{"library_id": "library:shared", "entry_id": "other", "position": 2, "name": "其他", "path": "其他"},
		row{"library_id": "library:alice", "entry_id": "hidden", "position": 0, "name": "私人", "path": "私人"})
	in := func(id, root, folder, file string, added int, artwork row) {
		video := row{"id": id, "root_entry": root, "folder": folder, "file_name": file, "added_at": day(added), "frame_state": "none"}
		maps.Copy(video, artwork)
		seed(service, "videos", video)
	}
	in("z", "films", "", "Z.mp4", 5, row{"frame_state": "ready"})
	in("a", "films", "", "A.mp4", 3, nil)
	in("old", "films", "A", "old.mp4", 2, row{"thumb_entry": "art"})
	in("new", "films", "A/深层", "new.mp4", 4, row{"backdrop_entry": "art"})
	in("poster-only", "films", "A", "poster.mp4", 6, row{"poster_entry": "art"})
	in("episode", "films", "A", "a second.mp4", 6, row{"kind": "episode", "episode": 2})
	in("sibling", "films", "AB", "ab.mp4", 1, nil)
	in("elsewhere", "other", "A", "other.mp4", 8, row{"thumb_entry": "art"})
	in("private", "hidden", "A", "private.mp4", 10, row{"library_id": "library:alice", "thumb_entry": "art"})

	root := func(entry, name, path string, videos int, cover string, missing bool) FolderRoot {
		return FolderRoot{LibraryID: "library:shared", LibraryName: "library:shared", EntryID: entry, Name: name, Path: path, Videos: videos, Cover: cover, Missing: missing}
	}
	films, empty := root("films", "电影", "影视/电影", 7, "z", false), root("empty", "空", "空", 0, "", true)
	roots := []FolderRoot{films, empty, root("other", "其他", "其他", 1, "elsewhere", false)}
	if got := must(service.FolderRoots(t.Context(), catalogBob)); !slices.Equal(got, roots) {
		t.Errorf("roots = %+v\nwant %+v", got, roots)
	}
	for _, tc := range []struct {
		entry, path string
		want        FolderListing
		videos      string
	}{
		{"films", "", FolderListing{Root: films, Folders: []Folder{{Name: "A", Path: "A", Videos: 4, Cover: "new"}, {Name: "AB", Path: "AB", Videos: 1}}}, "a z"},
		{"films", "/A/", FolderListing{Root: films, Path: "A", Folders: []Folder{{Name: "深层", Path: "A/深层", Videos: 1, Cover: "new"}}}, "old poster-only episode"},
		{"empty", "", FolderListing{Root: empty, Folders: []Folder{}}, ""},
	} {
		got := must(service.Folder(t.Context(), catalogBob, tc.entry, tc.path))
		videos := got.Videos
		got.Videos = nil
		if !reflect.DeepEqual(got, tc.want) || ids(videos) != tc.videos || videos == nil {
			t.Errorf("folder %q of %s = %+v with %s\nwant %+v with %s", tc.path, tc.entry, got, ids(videos), tc.want, tc.videos)
		}
	}
	for entry, path := range map[string]string{"films": "B", "hidden": ""} {
		_, err := service.Folder(t.Context(), catalogBob, entry, path)
		wantErr(t, "folder "+path+" of "+entry, err, ErrNotFound)
	}
}
