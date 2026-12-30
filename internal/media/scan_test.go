package media

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitetest"
)

// longAgo is when the files of a scan test were last changed.
var longAgo = time.Date(2020, 5, 1, 12, 0, 0, 0, time.UTC)

func (e *testEnv) writeOld(t *testing.T, relative, contents string) {
	t.Helper()
	e.write(t, e.shared, relative, contents)
	noErr(t, os.Chtimes(e.path(e.shared, relative), longAgo, longAgo))
}

// A mixed library tells films, episodes and other videos apart by names,
// folders and NFO files, and gives each the artwork and subtitles beside it.
func TestMixedLibraryRecognisesFilmsShowsAndOtherVideos(t *testing.T) {
	env := newTestEnv(t, nil)
	for name, contents := range map[string]string{
		// A film alone in its folder takes the folder's artwork and movie.nfo.
		"电影/流浪地球2 (2023)/流浪地球2.2160p.WEB-DL.mkv": "video",
		"电影/流浪地球2 (2023)/poster.jpg":             "poster",
		"电影/流浪地球2 (2023)/fanart.jpg":             "fanart",
		"电影/流浪地球2 (2023)/movie.nfo": `<movie><title>流浪地球 II</title><originaltitle>The Wandering Earth II</originaltitle>
<year>2022</year><plot>太阳即将毁灭。</plot><genre>科幻</genre><rating>8.3</rating><set><name>流浪地球系列</name></set></movie>`,
		"电影/沙丘 (2021)/movie.mkv": "video",
		// Two films in one folder have only the files that carry their name.
		"电影/poster.jpg":              "whose?",
		"电影/movie.nfo":               "<movie><title>whose?</title></movie>",
		"电影/Heat.1995.mkv":           "video",
		"电影/Heat.1995-poster.jpg":    "poster",
		"电影/Heat.1995-thumb.jpg":     "thumb",
		"电影/Heat.1995.en.srt":        "text",
		"电影/Heat.1995.chs.ass":       "text",
		"电影/Heat.1995.vtt":           "text",
		"电影/Heat.1995b.srt":          "another film's",
		"电影/Inception (2010).f4v":    "video",
		"剧集/漫长的季节 (2023)/poster.jpg": "poster",
		"剧集/漫长的季节 (2023)/fanart.jpg": "fanart",
		"剧集/漫长的季节 (2023)/tvshow.nfo": `<tvshow><title>漫长的季节</title><year>2022</year><plot>东北小城</plot>
<genre>剧情</genre><rating>9.4</rating></tvshow>`,
		"剧集/漫长的季节 (2023)/Season 1/S01E01 - Long Season.mp4":       "video",
		"剧集/漫长的季节 (2023)/Season 1/S01E01 - Long Season-thumb.jpg": "still",
		"剧集/漫长的季节 (2023)/Season 1/02.mp4":                         "video",
		"剧集/漫长的季节 (2023)/漫长的季节 花絮.mp4":                            "video",
		"剧集/漫长的季节 (2023)/漫长的季节 花絮.nfo":                            "<episodedetails><title>花絮</title><season>0</season><episode>3</episode></episodedetails>",
		"剧集/庆余年 第二季/[字幕组] 庆余年 第05集.mkv":                           "video",
		// Nothing names the season.
		"剧集/繁花 第05集.mkv": "video",
		// A file that names another show than its folder is that show's.
		"下载/Friends.S02E05.mkv":      "video",
		"家庭/VID_20240501_123456.mp4": "video",
		"家庭/.hidden/skip.mp4":        "video",
		"家庭/@eaDir/skip.mp4":         "video",
		"家庭/#recycle/skip.mp4":       "video",
		"家庭/._VID_1.mp4":             "video",
		"家庭/notes.txt":               "not a video",
	} {
		env.writeOld(t, "影视/"+name, contents)
	}
	env.library(t, env.admin, env.shared, LibraryMixed, "影视")
	paths := map[string]string{}
	for _, entry := range must(env.files.Tree(env.ctx, env.admin, env.shared.ID, "")) {
		paths[entry.ID] = strings.TrimPrefix(entry.Path, "影视/")
	}

	c := must(env.media.loadCatalog(env.ctx, env.alice))
	shows, showTitles := map[string]showRow{}, map[string]string{}
	for id, show := range c.shows {
		showTitles[id] = show.Title
		shows[show.Title] = showRow{
			Title: show.Title, Year: show.Year, Plot: show.Plot, Genres: show.Genres, Rating: show.Rating,
			Poster: paths[show.Poster], Backdrop: paths[show.Backdrop],
		}
	}
	videos := map[string]videoRow{}
	for _, stored := range c.order {
		video := *stored
		if !video.Added.Equal(longAgo) || !video.Modified.Equal(longAgo) || video.Size != 5 || paths[video.RootEntry] != "影视" ||
			video.ProbeState != "pending" || video.FrameState != "pending" || paths[video.EntryID] != video.Folder+"/"+video.FileName {
			t.Errorf("%s: stored as %+v", video.FileName, video)
		}
		for i, subtitle := range video.Subtitles {
			video.Subtitles[i].EntryID = paths[subtitle.EntryID]
		}
		videos[paths[video.EntryID]] = videoRow{
			Kind: video.Kind, ShowID: showTitles[video.ShowID], Season: video.Season, Episode: video.Episode, Title: video.Title,
			EpisodeTitle: video.EpisodeTitle, Original: video.Original, Year: video.Year, Plot: video.Plot, Genres: video.Genres,
			Rating: video.Rating, Collection: video.Collection, Subtitles: video.Subtitles,
			Poster: paths[video.Poster], Backdrop: paths[video.Backdrop], Thumb: paths[video.Thumb],
		}
	}
	for path, want := range map[string]videoRow{
		"电影/流浪地球2 (2023)/流浪地球2.2160p.WEB-DL.mkv": {
			Kind: TypeMovie, Title: "流浪地球 II", Original: "The Wandering Earth II", Year: 2022, Plot: "太阳即将毁灭。", Genres: []string{"科幻"},
			Rating: 8.3, Collection: "流浪地球系列", Poster: "电影/流浪地球2 (2023)/poster.jpg", Backdrop: "电影/流浪地球2 (2023)/fanart.jpg",
		},
		"电影/沙丘 (2021)/movie.mkv": {Kind: TypeMovie, Title: "沙丘", Year: 2021},
		"电影/Heat.1995.mkv": {
			Kind: TypeMovie, Title: "Heat", Year: 1995, Poster: "电影/Heat.1995-poster.jpg", Thumb: "电影/Heat.1995-thumb.jpg",
			Subtitles: []externalSubtitle{
				{EntryID: "电影/Heat.1995.chs.ass", Format: "ass", Language: "zh-Hans", Label: "简体中文"},
				{EntryID: "电影/Heat.1995.en.srt", Format: "srt", Language: "en", Label: "English"},
				{EntryID: "电影/Heat.1995.vtt", Format: "webvtt", Label: "外挂字幕"},
			},
		},
		"电影/Inception (2010).f4v": {Kind: TypeMovie, Title: "Inception", Year: 2010},
		"剧集/漫长的季节 (2023)/Season 1/S01E01 - Long Season.mp4": {
			Kind: TypeEpisode, ShowID: "漫长的季节", Season: 1, Episode: 1, Title: "Long Season", EpisodeTitle: "Long Season",
			Thumb: "剧集/漫长的季节 (2023)/Season 1/S01E01 - Long Season-thumb.jpg",
		},
		"剧集/漫长的季节 (2023)/Season 1/02.mp4": {Kind: TypeEpisode, ShowID: "漫长的季节", Season: 1, Episode: 2},
		"剧集/漫长的季节 (2023)/漫长的季节 花絮.mp4":    {Kind: TypeEpisode, ShowID: "漫长的季节", Episode: 3, Title: "花絮"},
		"剧集/庆余年 第二季/[字幕组] 庆余年 第05集.mkv":   {Kind: TypeEpisode, ShowID: "庆余年", Season: 2, Episode: 5},
		"剧集/繁花 第05集.mkv":                  {Kind: TypeEpisode, ShowID: "繁花", Season: 1, Episode: 5},
		"下载/Friends.S02E05.mkv":           {Kind: TypeEpisode, ShowID: "Friends", Season: 2, Episode: 5},
		"家庭/VID_20240501_123456.mp4":      {Kind: TypeOther, Title: "VID_20240501_123456"},
	} {
		// Printed, no genres are the same as an empty list of them.
		if got, want := fmt.Sprintf("%+v", videos[path]), fmt.Sprintf("%+v", want); got != want {
			t.Errorf("%s:\n%s\nwant %s", path, got, want)
		}
		delete(videos, path)
	}
	if len(videos) != 0 {
		t.Errorf("also in the library: %v", slices.Collect(maps.Keys(videos)))
	}
	if want := map[string]showRow{
		"漫长的季节": {
			Title: "漫长的季节", Year: 2022, Plot: "东北小城", Genres: []string{"剧情"}, Rating: 9.4,
			Poster: "剧集/漫长的季节 (2023)/poster.jpg", Backdrop: "剧集/漫长的季节 (2023)/fanart.jpg",
		},
		"庆余年":     {Title: "庆余年", Genres: []string{}},
		"繁花":      {Title: "繁花", Genres: []string{}},
		"Friends": {Title: "Friends", Genres: []string{}},
	}; !reflect.DeepEqual(shows, want) {
		t.Errorf("shows = %+v\nwant %+v", shows, want)
	}
}

// A later scan follows each file: a renamed or moved one keeps what the
// family did with it, a changed one is read again, and a removed one is
// forgotten.
func TestRescanKeepsRenamedVideosAndDropsRemovedOnes(t *testing.T) {
	env := newTestEnv(t, &fakeProcessor{})
	for _, name := range []string{"Inception (2010)", "Up (2009)", "Heat (1995)"} {
		env.writeOld(t, "电影/"+name+".mkv", video("matroska,webm", "h264", "aac", 1080, 100))
	}
	env.writeOld(t, "电影/Heat (1995).nfo", "<movie><title>盗火线</title></movie>")
	noErr(t, os.MkdirAll(env.path(env.shared, "新片/科幻"), 0o755))
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影", "新片")
	env.media.processPending(env.ctx)
	first := env.titles(env.alice)
	inception, up, heat := first["Inception"].ID, first["Up"].ID, first["盗火线"].ID
	must(env.media.SaveProgress(env.ctx, env.alice, inception, 60, 0))
	collection := must(env.media.CreateCollection(env.ctx, env.alice, "周末", []string{inception, up}))
	noErr(t, env.media.SetFavorite(env.ctx, env.alice, up, true))
	upCache := env.cache(t, up)

	noErr(t, os.Rename(env.path(env.shared, "电影/Inception (2010).mkv"), env.path(env.shared, "新片/科幻/盗梦空间.2011.mkv")))
	// As long as it was before.
	env.write(t, env.shared, "电影/Heat (1995).mkv", video("matroska,webm", "hevc", "aac", 1080, 100))
	// Added before the other is removed, whose inode it could get.
	env.writeOld(t, "电影/Alien (1979).mkv", "video")
	noErr(t, os.Remove(env.path(env.shared, "电影/Up (2009).mkv")))
	// An NFO file that did not change is not read again.
	env.media.files = hooked{Files: env.files, open: func(string) error { return errors.New("read again") }}
	env.scan(t, library)
	env.media.files = env.files

	titles := env.titles(env.alice)
	renamed, changed, added := titles["盗梦空间"], titles["盗火线"], titles["Alien"]
	if len(titles) != 3 || renamed.ID != inception || renamed.Year != 2011 || renamed.Duration != 100 || renamed.Progress == nil || renamed.Progress.Position != 60 {
		t.Errorf("titles = %+v; want the renamed film with its progress", titles)
	}
	if folder := must(env.media.Video(env.ctx, env.alice, inception)).File.Folder; folder != "新片/科幻" {
		t.Errorf("the film moved to another folder is shown in %q", folder)
	}
	// What was there at the first scan is as old as its file, what comes
	// later is new. The NFO names no year, the file does.
	if changed.ID != heat || changed.Year != 1995 || !changed.AddedAt.Equal(longAgo) || !added.AddedAt.After(longAgo) {
		t.Errorf("changed film = %+v, added film = %+v", changed, added)
	}
	pending := map[string]bool{}
	for _, video := range must(env.media.pendingVideos(env.ctx, library.ID)) {
		pending[video.id] = video.probe == "pending" && video.frame == "pending"
	}
	if want := map[string]bool{heat: true, added.ID: true}; !maps.Equal(pending, want) {
		t.Errorf("to read again: %v, want the changed and the added film: %v", pending, want)
	}
	if n := count(env.media, "SELECT COUNT(*) FROM favorites"); n != 0 {
		t.Errorf("%d favorites of the removed film left", n)
	}
	if got := ids(must(env.media.CollectionDetail(env.ctx, env.alice, collection.ID)).Items); got != inception {
		t.Errorf("collection = %q, want the renamed film only", got)
	}
	wantFiles(t, "of the removed film", false, upCache...)

	env.write(t, env.shared, "电影/Heat (1995).nfo", "<movie><title>Heat</title></movie>")
	env.scan(t, library)
	if env.titles(env.alice)["Heat"].ID != heat {
		t.Errorf("titles = %+v; want the changed NFO's title", env.titles(env.alice))
	}
	noErr(t, errors.Join(os.RemoveAll(env.path(env.shared, "电影")), os.RemoveAll(env.path(env.shared, "新片"))))
	env.scan(t, library)
	if gone := must(env.media.GetLibrary(env.ctx, env.admin, library.ID)); !gone.Folders[0].Missing || gone.Counts != (LibraryCounts{}) || gone.Scan.Error != "" {
		t.Errorf("library whose folder is gone = %+v", gone)
	}
}

// A scan that cannot read one of its folders changes nothing at all: only a
// folder that is confirmed to be gone takes its titles with it.
func TestScanForgetsTitlesOnlyOfAFolderThatIsGone(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/Moon (2009).mkv", "video")
	env.write(t, env.shared, "搬家/Arrival (2016).mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影", "搬家")
	arrival := env.titles(env.bob)["Arrival"].ID
	must(env.media.SaveProgress(env.ctx, env.bob, arrival, 42, 200))
	before := env.titles(env.bob)
	env.write(t, env.shared, "电影/Interstellar (2014).mkv", "video")
	noErr(t, os.Rename(env.path(env.shared, "搬家"), env.path(env.shared, "新家")))
	// While a change through the Web is under way, the file service cannot
	// look for a folder that SMB moved, and must not say that it is gone.
	var unresolved error
	env.disk.mkdir = func() {
		_, unresolved = env.files.Tree(env.ctx, env.admin, env.shared.ID, library.Folders[1].EntryID)
	}
	must(env.files.CreateDirectory(env.ctx, env.admin, env.shared.ID, "", "新文件夹"))
	env.disk.mkdir = nil
	if !files.IsLocationUnresolved(unresolved) {
		t.Fatalf("listing the moved folder: %v, want an unresolved location", unresolved)
	}
	failing := func(answer error) error {
		env.media.files = hooked{Files: env.files, tree: func(directoryID string) error {
			if directoryID == library.Folders[1].EntryID {
				return answer
			}
			return nil
		}}
		defer func() { env.media.files = env.files }()
		return env.media.Scan(env.ctx, env.admin, library.ID)
	}
	for _, tc := range []struct {
		answer  error
		message string
	}{
		{unresolved, "有文件夹的位置暂未确认，稍后会自动重试"},
		{files.ErrVolumeUnavailable, "数据卷暂时不可用"},
		{files.ErrForbidden, "没有读取这些文件夹的权限"},
		{errors.New("disk failure"), "扫描失败，稍后会自动重试"},
	} {
		wantErr(t, tc.message, failing(tc.answer), tc.answer)
		described := must(env.media.GetLibrary(env.ctx, env.bob, library.ID))
		if described.Scan.Error != tc.message || described.Folders[1].Missing || !reflect.DeepEqual(env.titles(env.bob), before) {
			t.Errorf("%v: scan %+v, folders %+v, titles %+v; want nothing changed", tc.answer, described.Scan, described.Folders, env.titles(env.bob))
		}
	}

	env.scan(t, library)
	described, titles := must(env.media.GetLibrary(env.ctx, env.bob, library.ID)), env.titles(env.bob)
	if described.Scan.Error != "" || described.Folders[1].Name != "新家" || described.Folders[1].Path != "新家" ||
		len(titles) != 3 || !reflect.DeepEqual(titles["Arrival"], before["Arrival"]) {
		t.Errorf("after a full scan: %+v, titles %+v; want the moved folder's film as it was and the new one", described, titles)
	}
	noErr(t, failing(files.ErrNotFound))
	described, titles = must(env.media.GetLibrary(env.ctx, env.bob, library.ID)), env.titles(env.bob)
	if described.Folders[0].Missing || !described.Folders[1].Missing || len(titles) != 2 || titles["Arrival"].ID != "" ||
		count(env.media, "SELECT COUNT(*) FROM progress") != 0 {
		t.Errorf("with a folder gone: folders %+v, titles %+v", described.Folders, titles)
	}
	env.scan(t, library)
	if described = must(env.media.GetLibrary(env.ctx, env.bob, library.ID)); described.Folders[1].Missing || described.Counts.Movies != 3 {
		t.Errorf("with the folder back: %+v", described)
	}
}

// A library cannot be made of folders one inside the other, but one can be
// moved into another later. Its videos are then found twice and count once, as
// what they were before the move.
func TestScanCountsAVideoOnceWhenItsFolderMovesIntoAnother(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "剧集/漫长的季节/S01E01.mkv", "video")
	env.write(t, env.shared, "动画/S01E01.mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryShows, "剧集", "动画")
	before := env.titles(env.bob)
	noErr(t, os.Rename(env.path(env.shared, "动画"), env.path(env.shared, "剧集/动画")))
	env.scan(t, library)
	if titles := env.titles(env.bob); !reflect.DeepEqual(titles, before) {
		t.Errorf("after the move: %+v\nwant %+v", titles, before)
	}

	env.write(t, env.shared, "剧集/动画/S01E02.mkv", "video")
	env.scan(t, library)
	described, titles := must(env.media.GetLibrary(env.ctx, env.bob, library.ID)), env.titles(env.bob)
	if described.Scan.Error != "" || described.Counts.Shows != 2 || described.Counts.Episodes != 3 ||
		titles["动画"].ID != before["动画"].ID {
		t.Errorf("with a new episode: %+v, titles %+v; want it in the show there was: %+v", described, titles, before)
	}
	if n := count(env.media, "SELECT COUNT(*) FROM videos WHERE folder = '' AND root_entry = '"+library.Folders[1].EntryID+"'"); n != 2 {
		t.Errorf("%d episodes belong to the moved folder, want 2", n)
	}
}

// The cache keeps the frames, subtitles and artwork of the titles there are,
// and a file being written; the rest goes, such as what work under way wrote
// after its video was deleted. A read of the catalog that fails part way, as
// on a failing disk, removes neither a file nor a title: what was not read
// could still be there (#269).
func TestOnlyWhatIsKnownToBeGoneIsRemoved(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
	env.write(t, env.shared, "电影/Heat (1995)-poster.jpg", "poster")
	env.write(t, env.shared, "动画/Up (2009).mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影", "动画")
	before := env.titles(env.bob)
	artwork := func(entryID string) string {
		return filepath.Join(env.media.cacheDir, "artwork", cacheName(entryID)+"--poster-1.jpg")
	}
	cached := env.cache(t, before["Heat"].ID)
	// Temporary files are named like the file they become, after a dot.
	temporary := func(path, suffix string) string {
		return filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+suffix)
	}
	stay := append(cached, artwork(env.entry(t, env.shared, "电影/Heat (1995)-poster.jpg")), temporary(cached[0], "123"),
		artwork("entry:backdrop"), artwork("entry:thumb"), artwork("entry:show"), artwork("entry:show-backdrop"))
	crashed := temporary(cached[1], "456")
	gone := append(env.cache(t, "video:GONE"), artwork("entry:gone"), crashed)
	for _, path := range slices.Concat(stay, gone) {
		noErr(t, os.WriteFile(path, []byte("cached"), 0o600))
	}
	if old := time.Now().Add(-2 * time.Hour); os.Chtimes(crashed, old, old) != nil {
		t.Fatal("could not age the temporary file")
	}
	cut := func(query string, after int) *Service {
		store := must(openSQLite(sqlitetest.Register(query, after), env.catalog))
		t.Cleanup(func() { _ = store.Close() })
		service := must(NewService(store, Options{Files: env.files, CacheDir: env.media.cacheDir}))
		t.Cleanup(service.Close)
		return service
	}

	err := cut("SELECT entry_id FROM library_folders", 1).Scan(env.ctx, env.admin, library.ID)
	wantErr(t, "scan of a cut list of folders", err, sqlitetest.ErrCut)
	if titles := env.titles(env.bob); !reflect.DeepEqual(titles, before) {
		t.Errorf("titles after it = %+v, want %+v", titles, before)
	}
	change(env.media, "UPDATE videos SET backdrop_entry = 'entry:backdrop', thumb_entry = 'entry:thumb' WHERE id = ?", before["Heat"].ID)
	seed(env.media, "shows", row{"id": "show:s", "library_id": library.ID, "poster_entry": "entry:show", "backdrop_entry": "entry:show-backdrop"})
	for _, query := range []string{"SELECT poster_entry FROM videos", "SELECT id FROM videos"} {
		cut(query, 0).pruneCache(env.ctx)
		wantFiles(t, "after a cut read", true, slices.Concat(stay, gone)...)
	}
	env.media.pruneCache(env.ctx)
	wantFiles(t, "after a prune", true, stay...)
	wantFiles(t, "after a prune", false, gone...)
}
