package media

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/imagetest"
	"github.com/zhongwater123/A-NAS/internal/mediaplay"
)

type testEnv struct {
	ctx      context.Context
	accounts *accounts.Service
	files    *files.Service
	media    *Service
	catalog  string // the media catalog's path
	volume   string
	admin    accounts.User
	alice    accounts.User
	bob      accounts.User
	shared   accounts.Space
	private  map[string]accounts.Space
	// clock ticks a second per read until a test sets it; background scans
	// read it too.
	clock *clocktest.Clock
}

type acceptingCredentials struct{}

func (acceptingCredentials) SetCredential(context.Context, accounts.CredentialRequest) error {
	return nil
}
func (acceptingCredentials) DisableCredential(context.Context, string) error { return nil }

// fakeProcessor reads the MediaInfo a test wrote into the "video" file.
type fakeProcessor struct {
	streams []StreamOptions
}

func (p *fakeProcessor) Probe(_ context.Context, file *os.File) (MediaInfo, error) {
	data, _ := io.ReadAll(file)
	var info MediaInfo
	if err := json.Unmarshal(data, &info); err != nil || info.Container == "" {
		return MediaInfo{}, ErrUnreadable
	}
	return info, nil
}

func (p *fakeProcessor) Frame(context.Context, *os.File, float64, int) ([]byte, error) {
	return []byte("jpeg"), nil
}

func (p *fakeProcessor) Subtitle(_ context.Context, file *os.File, source SubtitleSource) ([]byte, error) {
	data, _ := io.ReadAll(file)
	return []byte("WEBVTT\n\n" + source.Charset + ":" + string(data)), nil
}

func (p *fakeProcessor) Stream(_ context.Context, _ *os.File, options StreamOptions) (io.ReadCloser, error) {
	p.streams = append(p.streams, options)
	return io.NopCloser(strings.NewReader("fmp4")), nil
}

func newTestEnv(t *testing.T, processor Processor) *testEnv {
	t.Helper()
	ctx := context.Background()
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatalf("open account store: %v", err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	accountService := accounts.NewService(accountStore, acceptingCredentials{}, accounts.Options{})
	admin, err := accountService.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatalf("setup administrator: %v", err)
	}
	alice, err := accountService.CreateMember(ctx, admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	bob, err := accountService.CreateMember(ctx, admin, "bob", "bob password for testing")
	if err != nil {
		t.Fatalf("create bob: %v", err)
	}
	catalog, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatalf("open file catalog: %v", err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	volume := filepath.Join(t.TempDir(), "volume")
	fileService := files.NewLocalService(catalog, volume, accountService, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	mediaCatalog := filepath.Join(t.TempDir(), "media.db")
	store, err := OpenSQLite(mediaCatalog)
	if err != nil {
		t.Fatalf("open media store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	clock := clocktest.Ticking(time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC), time.Second)
	service, err := NewService(store, Options{
		Files: fileService, Spaces: accountService, Processor: processor, CacheDir: filepath.Join(t.TempDir(), "cache"),
		Now: clock.Now, ChangeDelay: 10 * time.Millisecond, StreamWait: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService() error = %v", err)
	}
	t.Cleanup(service.Close)
	env := &testEnv{ctx: ctx, accounts: accountService, files: fileService, media: service, catalog: mediaCatalog, volume: volume, admin: admin, alice: alice, bob: bob, private: map[string]accounts.Space{}, clock: clock}
	for _, user := range []accounts.User{admin, alice, bob} {
		spaces, err := accountService.ListSpaces(ctx, user)
		if err != nil {
			t.Fatalf("list spaces: %v", err)
		}
		for _, space := range spaces {
			if space.Kind == accounts.SpaceKindShared {
				env.shared = space
			} else if space.OwnerUserID == user.ID {
				env.private[user.ID] = space
			}
		}
	}
	return env
}

func (e *testEnv) spaceRoot(space accounts.Space) string {
	if space.Kind == accounts.SpaceKindShared {
		return filepath.Join(e.volume, "spaces", "shared")
	}
	return filepath.Join(e.volume, "spaces", "private", space.Name)
}

// write creates a file below a space, as SMB would.
func (e *testEnv) write(t *testing.T, space accounts.Space, relative string, contents string) {
	t.Helper()
	target := filepath.Join(e.spaceRoot(space), filepath.FromSlash(relative))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}

func video(container, videoCodec, audioCodec string, height int, duration float64) string {
	info := MediaInfo{Container: container, Duration: duration, Video: &VideoStream{Codec: videoCodec, Width: height * 16 / 9, Height: height, PixelFormat: "yuv420p"}}
	if audioCodec != "" {
		info.Audio = []AudioStream{{Index: 1, Codec: audioCodec, Channels: 6, Language: "chi", Default: true}}
	}
	encoded, _ := json.Marshal(info)
	return string(encoded)
}

// folder returns the entry ID of a directory in a space.
func (e *testEnv) folder(t *testing.T, actor accounts.User, space accounts.Space, relative string) string {
	t.Helper()
	tree, err := e.files.Tree(e.ctx, actor, space.ID, "")
	if err != nil {
		t.Fatalf("Tree() error = %v", err)
	}
	for _, entry := range tree {
		if entry.Path == relative && entry.Kind == files.EntryKindDirectory {
			return entry.ID
		}
	}
	t.Fatalf("folder %s not found", relative)
	return ""
}

func (e *testEnv) library(t *testing.T, actor accounts.User, space accounts.Space, kind LibraryKind, folders ...string) Library {
	t.Helper()
	var ids []string
	for _, folder := range folders {
		ids = append(ids, e.folder(t, actor, space, folder))
	}
	library, err := e.media.CreateLibrary(e.ctx, actor, LibraryInput{Name: "影视", Kind: kind, SpaceID: space.ID, FolderIDs: ids})
	if err != nil {
		t.Fatalf("CreateLibrary() error = %v", err)
	}
	// CreateLibrary also scans in the background. On a slow machine that scan
	// can start after Scan below returned and pick up files the test writes
	// next, so let it finish first.
	e.media.background.Wait()
	if err := e.media.Scan(e.ctx, actor, library.ID); err != nil {
		t.Fatalf("Scan() error = %v", err)
	}
	return library
}

func titlesOf(page TitleResults) map[string]Title {
	byTitle := map[string]Title{}
	for _, title := range page.Items {
		byTitle[title.Title] = title
	}
	return byTitle
}

func TestMixedLibraryRecognisesFilmsShowsAndOtherVideos(t *testing.T) {
	env := newTestEnv(t, nil)
	shared := env.shared
	env.write(t, shared, "影视/电影/流浪地球2 (2023)/流浪地球2.2023.2160p.WEB-DL.mkv", "video")
	env.write(t, shared, "影视/电影/流浪地球2 (2023)/poster.jpg", "poster")
	env.write(t, shared, "影视/电影/流浪地球2 (2023)/movie.nfo", `<movie><title>流浪地球2</title><plot>太阳即将毁灭。</plot><genre>科幻</genre><set><name>流浪地球系列</name></set></movie>`)
	env.write(t, shared, "影视/电影/流浪地球 (2019)/The.Wandering.Earth.2019.1080p.mkv", "video")
	env.write(t, shared, "影视/电影/流浪地球 (2019)/The.Wandering.Earth.2019.1080p.chs.srt", "1\n00:00:01,000 --> 00:00:02,000\n你好\n")
	env.write(t, shared, "影视/电影/流浪地球 (2019)/The.Wandering.Earth.2019.1080p.en.srt", "1\n")
	env.write(t, shared, "影视/电影/流浪地球 (2019)/movie.nfo", `<movie><title>流浪地球</title><set>流浪地球系列</set><genre>科幻</genre></movie>`)
	env.write(t, shared, "影视/剧集/漫长的季节/Season 1/S01E02.mp4", "video")
	env.write(t, shared, "影视/剧集/漫长的季节/Season 1/S01E01.mp4", "video")
	env.write(t, shared, "影视/剧集/漫长的季节/poster.jpg", "poster")
	env.write(t, shared, "影视/剧集/漫长的季节/tvshow.nfo", `<tvshow><title>漫长的季节</title><year>2023</year><plot>东北小城</plot></tvshow>`)
	env.write(t, shared, "影视/剧集/繁花/[字幕组] 繁花 第06集.mkv", "video")
	env.write(t, shared, "影视/剧集/繁花/[字幕组] 繁花 第05集.mkv", "video")
	env.write(t, shared, "影视/家庭/VID_20240501_123456.mp4", "video")
	env.write(t, shared, "影视/家庭/VID_20080808_200000.f4v", "video")
	env.write(t, shared, "影视/家庭/.hidden/skip.mp4", "video")
	env.write(t, shared, "影视/家庭/notes.txt", "not a video")
	env.library(t, env.admin, shared, LibraryMixed, "影视")

	movies, err := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie", Sort: "name"})
	if err != nil {
		t.Fatalf("Titles(movie) error = %v", err)
	}
	if movies.Total != 2 {
		t.Fatalf("movies = %+v", movies.Items)
	}
	byTitle := titlesOf(movies)
	sequel, original := byTitle["流浪地球2"], byTitle["流浪地球"]
	if sequel.Year != 2023 || !sequel.Artwork.Poster || original.Year != 2019 || original.Artwork.Poster {
		t.Fatalf("films = %+v / %+v", sequel, original)
	}
	shows, err := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "show"})
	if err != nil {
		t.Fatalf("Titles(show) error = %v", err)
	}
	byShow := titlesOf(shows)
	season, ok := byShow["漫长的季节"]
	if !ok || season.Episodes != 2 || season.Year != 2023 || !season.Artwork.Poster {
		t.Fatalf("shows = %+v", shows.Items)
	}
	blossoms, ok := byShow["繁花"]
	if !ok || blossoms.Episodes != 2 {
		t.Fatalf("shows = %+v", shows.Items)
	}
	detail, err := env.media.Show(env.ctx, env.alice, blossoms.ID)
	if err != nil {
		t.Fatalf("Show() error = %v", err)
	}
	if len(detail.SeasonList) != 1 || detail.SeasonList[0].Number != 1 || detail.SeasonList[0].Episodes[0].Episode != 5 || detail.Next == nil || detail.Next.Episode != 5 {
		t.Fatalf("show detail = %+v", detail)
	}
	first, next := detail.SeasonList[0].Episodes[0], detail.SeasonList[0].Episodes[1]
	if _, err := env.media.store.db.ExecContext(env.ctx, "UPDATE videos SET thumb_entry = ? WHERE id = ?", "fixture-thumbnail", next.ID); err != nil {
		t.Fatal(err)
	}
	if err := env.media.SetFavorite(env.ctx, env.alice, blossoms.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := env.media.SaveProgress(env.ctx, env.alice, first.ID, 96, 100); err != nil {
		t.Fatal(err)
	}
	detail, err = env.media.Show(env.ctx, env.alice, blossoms.ID)
	if err != nil || !detail.Favorite || !detail.Artwork.Thumb || detail.Watched != 1 || detail.Next == nil || detail.Next.ID != next.ID {
		t.Fatalf("show with saved progress = %+v, %v", detail, err)
	}
	unwatched, err := env.media.Show(env.ctx, env.bob, blossoms.ID)
	if err != nil || unwatched.Favorite || unwatched.Watched != 0 || unwatched.Next == nil || unwatched.Next.ID != first.ID {
		t.Fatalf("show for another member = %+v, %v", unwatched, err)
	}
	episode, err := env.media.Video(env.ctx, env.alice, first.ID)
	if err != nil || !episode.Artwork.Thumb || episode.ShowID != blossoms.ID || episode.Next != next.ID || episode.Progress == nil || !episode.Progress.Watched {
		t.Fatalf("episode detail = %+v, %v", episode, err)
	}
	following, err := env.media.Video(env.ctx, env.alice, next.ID)
	if err != nil || following.Previous != first.ID {
		t.Fatalf("following episode = %+v, %v", following, err)
	}
	others, err := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "other", Sort: "name"})
	if err != nil || others.Total != 2 || others.Items[0].Title != "VID_20080808_200000" || others.Items[1].Title != "VID_20240501_123456" {
		t.Fatalf("others = %+v, %v", others, err)
	}
	search, err := env.media.Titles(env.ctx, env.alice, TitleQuery{Search: "季节"})
	if err != nil || search.Total != 1 || search.Items[0].Type != TypeShow {
		t.Fatalf("search = %+v, %v", search, err)
	}
	if len(movies.Genres) != 1 || movies.Genres[0] != "科幻" {
		t.Fatalf("genres = %v", movies.Genres)
	}

	film, err := env.media.Video(env.ctx, env.alice, original.ID)
	if err != nil {
		t.Fatalf("Video() error = %v", err)
	}
	if len(film.Subtitles) != 2 || film.Subtitles[0].Label != "简体中文" || film.Subtitles[1].Language != "en" || film.Collection != "流浪地球系列" {
		t.Fatalf("film detail = %+v", film)
	}
	if film.File.Folder != "影视/电影/流浪地球 (2019)" {
		t.Fatalf("folder = %q", film.File.Folder)
	}
	collections, err := env.media.Collections(env.ctx, env.bob)
	if err != nil || len(collections) != 1 || !collections[0].Automatic || collections[0].Count != 2 {
		t.Fatalf("collections = %+v, %v", collections, err)
	}
	set, err := env.media.CollectionDetail(env.ctx, env.bob, collections[0].ID)
	if err != nil || set.Items[0].Title != "流浪地球" {
		t.Fatalf("set = %+v, %v", set, err)
	}
}

func TestLibrariesFollowSpaceVisibilityAndDoNotOverlap(t *testing.T) {
	env := newTestEnv(t, nil)
	alicePrivate := env.private[env.alice.ID]
	env.write(t, alicePrivate, "我的视频/旅行.mp4", "video")
	env.write(t, env.shared, "电影/Inception (2010).mkv", "video")
	env.write(t, env.shared, "电影/动画/Up (2009).mkv", "video")

	mine := env.library(t, env.alice, alicePrivate, LibraryOther, "我的视频")
	shared := env.library(t, env.admin, env.shared, LibraryMovies, "电影")

	for _, check := range []struct {
		user accounts.User
		want []string
	}{{env.alice, []string{mine.ID, shared.ID}}, {env.bob, []string{shared.ID}}, {env.admin, []string{shared.ID}}} {
		libraries, err := env.media.ListLibraries(env.ctx, check.user)
		if err != nil {
			t.Fatalf("ListLibraries() error = %v", err)
		}
		var got []string
		for _, library := range libraries {
			got = append(got, library.ID)
			if library.ID == shared.ID && library.CanManage != (check.user.ID == env.admin.ID) {
				t.Fatalf("%s CanManage = %v", check.user.Username, library.CanManage)
			}
		}
		sort.Strings(got)
		sort.Strings(check.want)
		if strings.Join(got, ",") != strings.Join(check.want, ",") {
			t.Fatalf("%s sees %v, want %v", check.user.Username, got, check.want)
		}
	}
	others, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "other"})
	if others.Total != 0 {
		t.Fatalf("bob sees alice's videos: %+v", others.Items)
	}
	travel, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "other"})
	if travel.Total != 1 {
		t.Fatalf("alice's videos = %+v", travel.Items)
	}
	if _, err := env.media.Video(env.ctx, env.admin, travel.Items[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("admin reads alice's video: %v", err)
	}
	if _, err := env.media.Artwork(env.ctx, env.bob, travel.Items[0].ID, "thumb"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob reads alice's artwork: %v", err)
	}

	_, err := env.media.CreateLibrary(env.ctx, env.bob, LibraryInput{Name: "共享", Kind: LibraryMovies, SpaceID: env.shared.ID, FolderIDs: []string{env.folder(t, env.bob, env.shared, "电影")}})
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("member created a shared library: %v", err)
	}
	if err := env.media.DeleteLibrary(env.ctx, env.bob, shared.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member deleted a shared library: %v", err)
	}
	_, err = env.media.CreateLibrary(env.ctx, env.admin, LibraryInput{Name: "动画", Kind: LibraryMovies, SpaceID: env.shared.ID, FolderIDs: []string{env.folder(t, env.admin, env.shared, "电影/动画")}})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("overlapping library: %v", err)
	}
	_, err = env.media.CreateLibrary(env.ctx, env.alice, LibraryInput{Name: "偷看", Kind: LibraryMovies, SpaceID: env.private[env.bob.ID].ID, FolderIDs: []string{"file:missing"}})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("library in another member's space: %v", err)
	}

	if err := env.media.DeleteLibrary(env.ctx, env.admin, shared.ID); err != nil {
		t.Fatalf("DeleteLibrary() error = %v", err)
	}
	if _, err := os.Stat(filepath.Join(env.spaceRoot(env.shared), "电影", "Inception (2010).mkv")); err != nil {
		t.Fatalf("deleting the library touched the file: %v", err)
	}
	movies, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie"})
	if movies.Total != 0 {
		t.Fatalf("films after delete = %+v", movies.Items)
	}
}

func TestProgressHistoryFavoritesAndCollectionsArePerUser(t *testing.T) {
	env := newTestEnv(t, &fakeProcessor{})
	env.write(t, env.shared, "剧集/漫长的季节/S01E01.mp4", video("mov,mp4,m4a,3gp,3g2,mj2", "h264", "aac", 1080, 3000))
	env.write(t, env.shared, "剧集/漫长的季节/S01E02.mp4", video("mov,mp4,m4a,3gp,3g2,mj2", "h264", "aac", 1080, 3000))
	env.write(t, env.shared, "电影/Inception (2010).mkv", video("matroska,webm", "h264", "ac3", 2160, 8880))
	env.library(t, env.admin, env.shared, LibraryMixed, "剧集", "电影")
	env.media.processPending(withSessions(t, env))

	movies, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie"})
	if movies.Total != 1 || movies.Items[0].Duration != 8880 || movies.Items[0].Resolution != "4K" || !movies.Items[0].Artwork.Backdrop {
		t.Fatalf("film after processing = %+v", movies.Items)
	}
	film := movies.Items[0].ID
	if _, err := env.media.SaveProgress(env.ctx, env.alice, film, 1200, 0); err != nil {
		t.Fatalf("SaveProgress() error = %v", err)
	}
	shows, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "show"})
	show, err := env.media.Show(env.ctx, env.alice, shows.Items[0].ID)
	if err != nil {
		t.Fatalf("Show() error = %v", err)
	}
	first, second := show.SeasonList[0].Episodes[0], show.SeasonList[0].Episodes[1]
	// Watching 95% of the first episode finishes it; the next one is up.
	if progress, err := env.media.SaveProgress(env.ctx, env.alice, first.ID, 2850, 3000); err != nil || !progress.Watched || progress.Position != 0 {
		t.Fatalf("SaveProgress(episode) = %+v, %v", progress, err)
	}
	home, err := env.media.Home(env.ctx, env.alice)
	if err != nil {
		t.Fatalf("Home() error = %v", err)
	}
	if len(home.Continue) != 2 || home.Continue[0].ID != second.ID || home.Continue[1].ID != film || len(home.Featured) == 0 {
		t.Fatalf("continue watching = %+v", home.Continue)
	}
	bobHome, _ := env.media.Home(env.ctx, env.bob)
	if len(bobHome.Continue) != 0 {
		t.Fatalf("bob continues alice's videos: %+v", bobHome.Continue)
	}

	history, _ := env.media.History(env.ctx, env.alice, 0, 0)
	if history.Total != 2 || history.Items[0].ID != first.ID || history.Items[0].ShowTitle != "漫长的季节" {
		t.Fatalf("history = %+v", history.Items)
	}
	if err := env.media.RemoveFromHistory(env.ctx, env.alice, first.ID); err != nil {
		t.Fatalf("RemoveFromHistory() error = %v", err)
	}
	if history, _ := env.media.History(env.ctx, env.alice, 0, 0); history.Total != 1 {
		t.Fatalf("history after removal = %+v", history.Items)
	}
	if detail, _ := env.media.Show(env.ctx, env.alice, show.ID); detail.Watched != 1 {
		t.Fatalf("removing from history forgot the watched mark: %+v", detail.Title)
	}

	if err := env.media.SetFavorite(env.ctx, env.alice, show.ID, true); err != nil {
		t.Fatalf("SetFavorite() error = %v", err)
	}
	if favorites, _ := env.media.Favorites(env.ctx, env.alice); favorites.Total != 1 || favorites.Items[0].Type != TypeShow || !favorites.Items[0].Favorite {
		t.Fatalf("favorites = %+v", favorites.Items)
	}
	if favorites, _ := env.media.Favorites(env.ctx, env.bob); favorites.Total != 0 {
		t.Fatalf("bob's favorites = %+v", favorites.Items)
	}

	collection, err := env.media.CreateCollection(env.ctx, env.alice, "周末片单", []string{film})
	if err != nil {
		t.Fatalf("CreateCollection() error = %v", err)
	}
	if err := env.media.AddToCollection(env.ctx, env.alice, collection.ID, []string{show.ID}); err != nil {
		t.Fatalf("AddToCollection() error = %v", err)
	}
	detail, err := env.media.CollectionDetail(env.ctx, env.alice, collection.ID)
	if err != nil || len(detail.Items) != 2 || detail.Items[0].ID != film {
		t.Fatalf("collection = %+v, %v", detail, err)
	}
	if _, err := env.media.CollectionDetail(env.ctx, env.bob, collection.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob opened alice's collection: %v", err)
	}
	if err := env.media.RenameCollection(env.ctx, env.bob, collection.ID, "抢走"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob renamed alice's collection: %v", err)
	}
	if err := env.media.RemoveFromCollection(env.ctx, env.alice, collection.ID, film); err != nil {
		t.Fatalf("RemoveFromCollection() error = %v", err)
	}
	if err := env.media.SetWatched(env.ctx, env.alice, show.ID, true); err != nil {
		t.Fatalf("SetWatched(show) error = %v", err)
	}
	if detail, _ := env.media.Show(env.ctx, env.alice, show.ID); detail.Watched != 2 {
		t.Fatalf("watched episodes = %d", detail.Watched)
	}
}

func withSessions(t *testing.T, env *testEnv) context.Context {
	t.Helper()
	session, err := env.accounts.Authenticate(env.ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatalf("Authenticate() error = %v", err)
	}
	env.media.sessions = func(context.Context) []accounts.Session { return []accounts.Session{session} }
	return env.ctx
}

func TestRescanKeepsRenamedVideosAndDropsRemovedOnes(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/Inception (2010).mkv", "video")
	env.write(t, env.shared, "电影/Up (2009).mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	movies, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie", Sort: "name"})
	byTitle := titlesOf(movies)
	inception, up := byTitle["Inception"], byTitle["Up"]
	if _, err := env.media.SaveProgress(env.ctx, env.alice, inception.ID, 600, 0); err != nil {
		t.Fatal(err)
	}
	if err := env.media.SetFavorite(env.ctx, env.alice, up.ID, true); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(env.spaceRoot(env.shared), "电影")
	if err := os.Rename(filepath.Join(root, "Inception (2010).mkv"), filepath.Join(root, "Inception.2010.1080p.mkv")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "Up (2009).mkv")); err != nil {
		t.Fatal(err)
	}
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("Scan() error = %v", err)
	}
	movies, _ = env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie"})
	if movies.Total != 1 || movies.Items[0].ID != inception.ID || movies.Items[0].Progress == nil || movies.Items[0].Progress.Position != 600 {
		t.Fatalf("films after rescan = %+v", movies.Items)
	}
	if favorites, _ := env.media.Favorites(env.ctx, env.alice); favorites.Total != 0 {
		t.Fatalf("favorite of a removed film survived: %+v", favorites.Items)
	}
	if err := os.RemoveAll(root); err != nil {
		t.Fatal(err)
	}
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("Scan() after removing the folder error = %v", err)
	}
	described, _ := env.media.GetLibrary(env.ctx, env.admin, library.ID)
	if !described.Folders[0].Missing || described.Counts.Movies != 0 {
		t.Fatalf("library after its folder went away = %+v", described)
	}
}

// How a video plays is decided in internal/mediaplay; the media center
// describes the video and tells the viewer why the original does not play.
func TestPlaybackExplainsWhyTheOriginalDoesNotPlay(t *testing.T) {
	mp4, mkv := "mov,mp4,m4a,3gp,3g2,mj2", "matroska,webm"
	h264 := &VideoStream{Codec: "h264", Height: 1080, PixelFormat: "yuv420p"}
	aac := []AudioStream{{Codec: "aac", Default: true}}
	ac3 := []AudioStream{{Codec: "ac3", Default: true}, {Codec: "aac"}}
	cases := []struct {
		info    MediaInfo
		file    string
		caps    Capabilities
		audio   int
		quality string
		mode    string
		reason  string
	}{
		{MediaInfo{Container: mp4, Video: h264, Audio: aac}, "a.mp4", Capabilities{}, -1, QualityOriginal, ModeDirect, ""},
		{MediaInfo{Container: mkv, Video: h264, Audio: aac}, "a.mkv", Capabilities{}, -1, QualityOriginal, ModeRemux, "浏览器不支持此封装格式，正在转换封装"},
		{MediaInfo{Container: mkv, Video: h264, Audio: ac3}, "a.mkv", Capabilities{Matroska: true}, -1, QualityOriginal, ModeRemux, "浏览器无法播放 AC3 音频，正在转换音频"},
		{MediaInfo{Container: mp4, Video: h264, Audio: ac3}, "a.mp4", Capabilities{AC3: true}, 1, QualityOriginal, ModeRemux, "切换音轨需要转换封装"},
		{MediaInfo{Container: "avi", Video: &VideoStream{Codec: "mpeg4", Height: 480}}, "a.avi", Capabilities{}, -1, QualityOriginal, ModeTranscode, "浏览器无法解码此视频，正在实时转码"},
		{MediaInfo{Container: mp4, Video: h264, Audio: aac}, "a.mp4", Capabilities{}, -1, "720p", ModeTranscode, "已切换到 720p"},
		{MediaInfo{Container: mp4, Video: &VideoStream{Codec: "hevc"}, Audio: aac}, "clip.3GP", Capabilities{HEVC: true}, -1, QualityOriginal, ModeRemux, "浏览器不支持此封装格式，正在转换封装"},
		{MediaInfo{Container: mp4, Video: &VideoStream{Codec: "hevc"}, Audio: aac}, "clip.3g2", Capabilities{HEVC: true}, -1, QualityOriginal, ModeRemux, "浏览器不支持此封装格式，正在转换封装"},
		{MediaInfo{Container: mkv, Video: h264, Audio: []AudioStream{{Default: true}}}, "a.mkv", Capabilities{Matroska: true}, -1, QualityOriginal, ModeRemux, "浏览器无法播放此音频，正在转换音频"},
	}
	for _, test := range cases {
		source, choice := playSource(test.info, test.file), playChoice(test.audio, test.quality)
		decision := mediaplay.Decide(source, test.caps, choice)
		if got := reason(decision, source, choice); decision.Mode != test.mode || got != test.reason {
			t.Errorf("%s %+v: %s %q, want %s %q", test.file, test.info, decision.Mode, got, test.mode, test.reason)
		}
	}
	// Converting the original keeps its size up to 2160 lines.
	film := MediaInfo{Container: "avi", Video: &VideoStream{Codec: "mpeg4", Height: 2160}}
	if stream := mediaplay.Decide(playSource(film, "a.avi"), Capabilities{}, playChoice(-1, QualityOriginal)).Stream; stream.Height != 2160 || stream.MaxBitrate != 0 {
		t.Errorf("converting the original = %+v", stream)
	}
	if got := availableQualities(MediaInfo{Video: &VideoStream{Height: 1080}}); strings.Join(got, ",") != "original,720p,480p" {
		t.Errorf("qualities for 1080p = %v", got)
	}
}

// A subtitle file added or replaced after another was watched is the one the
// player gets: the video's own time does not change with it.
func TestSubtitlesFollowTheirOwnFiles(t *testing.T) {
	env := newTestEnv(t, &fakeProcessor{})
	env.write(t, env.shared, "电影/Heat (1995).mkv", video("matroska,webm", "h264", "aac", 1080, 10200))
	env.write(t, env.shared, "电影/Heat (1995).en.srt", "first")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.media.processPending(withSessions(t, env))
	movies, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
	id := movies.Items[0].ID
	read := func(want string) {
		t.Helper()
		if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
			t.Fatal(err)
		}
		data, err := env.media.Subtitle(env.ctx, env.bob, id, "x0")
		if err != nil || !strings.HasSuffix(string(data), want) {
			t.Fatalf("Subtitle() = %q, %v; want %q", data, err, want)
		}
	}
	read("first")
	// An earlier name takes the first place in the list.
	// Replacing a file in place can keep both its size and the whole second.
	const path = "电影/Heat (1995).chs.srt"
	second := time.Now().Truncate(time.Second)
	for i, text := range []string{"added", "other"} {
		env.write(t, env.shared, path, text)
		stamp := second.Add(time.Duration(i+1) * 100 * time.Millisecond)
		if err := os.Chtimes(filepath.Join(env.spaceRoot(env.shared), path), stamp, stamp); err != nil {
			t.Fatal(err)
		}
		read(text)
	}
}

func TestStreamsSubtitlesAndArtworkGoThroughTheProcessor(t *testing.T) {
	processor := &fakeProcessor{}
	env := newTestEnv(t, processor)
	env.write(t, env.shared, "电影/Heat (1995).mkv", video("matroska,webm", "h264", "ac3", 1080, 10200))
	gbk := string([]byte{'1', '\n', 0xc4, 0xe3, 0xba, 0xc3})
	env.write(t, env.shared, "电影/Heat (1995).chs.srt", gbk)
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.media.processPending(withSessions(t, env))
	movies, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
	id := movies.Items[0].ID

	playback, err := env.media.Playback(env.ctx, env.bob, id, Capabilities{Matroska: true}, -1, "")
	if err != nil || playback.Mode != ModeRemux || !strings.Contains(playback.Reason, "AC3") {
		t.Fatalf("Playback() = %+v, %v", playback, err)
	}
	stream, err := env.media.Stream(env.ctx, env.bob, id, StreamRequest{Mode: ModeRemux, Start: 120, Audio: -1, Caps: Capabilities{Matroska: true}})
	if err != nil {
		t.Fatalf("Stream() error = %v", err)
	}
	if data, _ := io.ReadAll(stream); string(data) != "fmp4" {
		t.Fatalf("stream = %q", data)
	}
	_ = stream.Close()
	if options := processor.streams[0]; options.Start != 120 || !options.CopyVideo || options.CopyAudio {
		t.Fatalf("stream options = %+v", options)
	}
	if _, err := env.media.Stream(env.ctx, env.bob, id, StreamRequest{Start: 99999}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Stream() past the end: %v", err)
	}
	data, err := env.media.Subtitle(env.ctx, env.bob, id, "x0")
	if err != nil || !bytes.HasPrefix(data, []byte("WEBVTT\n\nGB18030:")) {
		t.Fatalf("Subtitle() = %q, %v", data, err)
	}
	if _, err := env.media.Subtitle(env.ctx, env.bob, id, "x9"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing subtitle: %v", err)
	}
	image, err := env.media.Artwork(env.ctx, env.bob, id, "backdrop")
	if err != nil {
		t.Fatalf("Artwork() error = %v", err)
	}
	contents, _ := io.ReadAll(image.File)
	_ = image.File.Close()
	if string(contents) != "jpeg" {
		t.Fatalf("frame = %q", contents)
	}
	if _, err := env.media.Artwork(env.ctx, env.bob, id, "poster"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("poster without one: %v", err)
	}
}

// postered scans a movie library holding a film for each poster and returns
// the films' title IDs by title.
func postered(t *testing.T, env *testEnv, posters map[string][]byte) map[string]string {
	t.Helper()
	for name, poster := range posters {
		env.write(t, env.shared, "电影/"+name+".mkv", "video")
		env.write(t, env.shared, "电影/"+name+"-poster.jpg", string(poster))
	}
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	movies, err := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
	if err != nil || movies.Total != len(posters) {
		t.Fatalf("Titles() = %+v, %v", movies.Items, err)
	}
	ids := map[string]string{}
	for _, movie := range movies.Items {
		if !movie.Artwork.Poster {
			t.Fatalf("%s has no poster", movie.Title)
		}
		ids[movie.Title] = movie.ID
	}
	return ids
}

func jpegPoster(t *testing.T, width, height int) []byte {
	t.Helper()
	var poster bytes.Buffer
	if err := jpeg.Encode(&poster, image.NewGray(image.Rect(0, 0, width, height)), nil); err != nil {
		t.Fatal(err)
	}
	return poster.Bytes()
}

func waitUntil(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !done(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func TestArtworkWithAPixelOutsideThePaletteIsNotFound(t *testing.T) {
	panics := imagetest.LoggedPanics(t)
	env := newTestEnv(t, nil)
	id := postered(t, env, map[string][]byte{"Heat (1995)": imagetest.OutsidePalettePicture()})["Heat"]
	if _, err := env.media.Artwork(env.ctx, env.bob, id, "poster"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Artwork() error = %v, want ErrNotFound", err)
	}
	if logged := panics(); len(logged) != 0 {
		t.Errorf("logged %+v, want no panic", logged)
	}
}

func TestArtworkTheDecoderPanicsOnIsNotFound(t *testing.T) {
	panics := imagetest.LoggedPanics(t)
	env := newTestEnv(t, nil)
	id := postered(t, env, map[string][]byte{"Heat (1995)": imagetest.PanickingPicture()})["Heat"]
	if _, err := env.media.Artwork(env.ctx, env.bob, id, "poster"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Artwork() error = %v, want ErrNotFound", err)
	}
	imagetest.RequirePanicLogged(t, panics(), "media artwork", "Heat", "电影")
	// The panicking decode gave its pixels back.
	if !env.media.decoding.TryAcquire(maxArtworkPixels) {
		t.Fatal("the decode budget is still held after the panic")
	}
	env.media.decoding.Release(maxArtworkPixels)

	// The version is remembered: the file now holds a good picture, but
	// until the catalog sees the change it is not read again.
	env.write(t, env.shared, "电影/Heat (1995)-poster.jpg", string(jpegPoster(t, 60, 90)))
	if _, err := env.media.Artwork(env.ctx, env.bob, id, "poster"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Artwork() of a version remembered as undecodable = %v, want ErrNotFound", err)
	}
	// A new version is decoded.
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(filepath.Join(env.spaceRoot(env.shared), "电影", "Heat (1995)-poster.jpg"), later, later); err != nil {
		t.Fatal(err)
	}
	if _, err := env.files.Tree(env.ctx, env.admin, env.shared.ID, env.folder(t, env.admin, env.shared, "电影")); err != nil {
		t.Fatal(err)
	}
	served, err := env.media.Artwork(env.ctx, env.bob, id, "poster")
	if err != nil {
		t.Fatalf("Artwork() of the replaced picture = %v", err)
	}
	_ = served.File.Close()

	// A restart forgets what could not be decoded, in case the decoder or
	// this code has been fixed.
	restarted, err := NewService(env.media.store, Options{Files: env.files, Spaces: env.accounts, CacheDir: env.media.cacheDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	cached, err := os.ReadDir(filepath.Join(env.media.cacheDir, "artwork"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range cached {
		if strings.Contains(entry.Name(), "--undecodable-") {
			t.Fatalf("%s is still in the cache after a restart", entry.Name())
		}
	}
}

func TestArtworkDecodesShareAPixelBudget(t *testing.T) {
	env := newTestEnv(t, nil)
	ids := postered(t, env, map[string][]byte{
		"Heat (1995)":  imagetest.HeldPicture(6000, 5000), // 30 MP
		"Up (2009)":    imagetest.HeldPicture(6000, 5000),
		"Alien (1979)": imagetest.HeldPicture(4000, 2500), // 10 MP
	})
	results := make(chan error, len(ids))
	request := func(title string) {
		go func() {
			served, err := env.media.Artwork(env.ctx, env.bob, ids[title], "poster")
			if err == nil {
				_ = served.File.Close()
			}
			results <- err
		}()
	}

	request("Heat")
	waitUntil(t, "Heat to decode", func() bool { return imagetest.HeldDecoding() == 1 })
	// 60 MP do not fit: Up waits for Heat.
	request("Up")
	waitUntil(t, "Up to wait", func() bool { return env.media.decodeWaiting.Load() == 1 })
	if decoding := imagetest.HeldDecoding(); decoding != 1 {
		t.Fatalf("%d posters decode at once, want 1 of the two 30 MP ones", decoding)
	}
	imagetest.ReleaseHeld()
	waitUntil(t, "Up to decode", func() bool { return env.media.decodeWaiting.Load() == 0 && imagetest.HeldDecoding() == 1 })
	// 40 MP fit: Alien decodes beside Up.
	request("Alien")
	waitUntil(t, "Alien to decode beside Up", func() bool { return imagetest.HeldDecoding() == 2 })
	imagetest.ReleaseHeld()
	imagetest.ReleaseHeld()
	for range len(ids) {
		if err := <-results; err != nil {
			t.Fatalf("Artwork() = %v", err)
		}
	}
	if !env.media.decoding.TryAcquire(maxArtworkPixels) {
		t.Fatal("the decodes did not give their pixels back")
	}
}

func TestArtworkWaitsEndWithTheirRequestsAndAreBounded(t *testing.T) {
	env := newTestEnv(t, nil)
	id := postered(t, env, map[string][]byte{"Heat (1995)": jpegPoster(t, 60, 90)})["Heat"]
	env.media.maxDecodeWaiting = 2
	if !env.media.decoding.TryAcquire(maxArtworkPixels) {
		t.Fatal("the decode budget is not free")
	}
	waiting, cancel := context.WithCancel(env.ctx)
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := env.media.Artwork(waiting, env.bob, id, "poster")
			results <- err
		}()
	}
	waitUntil(t, "two requests to wait", func() bool { return env.media.decodeWaiting.Load() == 2 })
	if _, err := env.media.Artwork(env.ctx, env.bob, id, "poster"); !errors.Is(err, ErrBusy) {
		t.Fatalf("Artwork() with the queue full = %v, want ErrBusy", err)
	}
	cancel()
	for range 2 {
		if err := <-results; !errors.Is(err, context.Canceled) {
			t.Fatalf("Artwork() whose request ended while waiting = %v, want context.Canceled", err)
		}
	}
	env.media.decoding.Release(maxArtworkPixels)

	served, err := env.media.Artwork(env.ctx, env.bob, id, "poster")
	if err != nil {
		t.Fatalf("Artwork() with the budget free = %v", err)
	}
	_ = served.File.Close()
	// A cached poster is not decoded, so it needs no budget.
	if !env.media.decoding.TryAcquire(maxArtworkPixels) {
		t.Fatal("the decode did not give its pixels back")
	}
	served, err = env.media.Artwork(env.ctx, env.bob, id, "poster")
	if err != nil {
		t.Fatalf("cached Artwork() with no budget free = %v", err)
	}
	_ = served.File.Close()
	env.media.decoding.Release(maxArtworkPixels)
}

func TestWebChangesRescanTheLibrariesOfTheirSpace(t *testing.T) {
	env := newTestEnv(t, nil)
	alicePrivate := env.private[env.alice.ID]
	env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
	env.write(t, alicePrivate, "我的视频/旅行.mp4", "video")
	shared := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.library(t, env.alice, alicePrivate, LibraryOther, "我的视频")
	env.write(t, env.shared, "电影/Up (2009).mkv", "video")
	env.write(t, alicePrivate, "我的视频/生日.mp4", "video")

	// A member uploaded to the shared space through the Web.
	env.media.SpaceChanged(env.ctx, env.alice, env.shared.ID)
	deadline := time.Now().Add(5 * time.Second)
	for {
		movies, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
		if movies.Total == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the shared library was not rescanned: %+v", movies.Items)
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	if others, _ := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "other"}); others.Total != 1 {
		t.Fatalf("a library in another space was rescanned: %+v", others.Items)
	}

	library, err := env.media.Rescan(env.ctx, env.admin, shared.ID)
	if err != nil || library.ID != shared.ID || library.Name != shared.Name {
		t.Fatalf("Rescan() = %+v, %v", library, err)
	}
	if _, err := env.media.Rescan(env.ctx, env.bob, shared.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member rescanned a shared library: %v", err)
	}
}

func TestRenamingAVideoRenamesItsFilesAndKeepsItsProgress(t *testing.T) {
	env := newTestEnv(t, nil)
	old := "超凡蜘蛛侠2.The.Amazing.Spider-Man.2.2014.1080p"
	env.write(t, env.shared, "电影/"+old+".mkv", "video")
	env.write(t, env.shared, "电影/"+old+".chs.srt", "1\n00:00:01,000 --> 00:00:02,000\n你好\n")
	env.write(t, env.shared, "电影/"+old+"-poster.jpg", "poster")
	env.write(t, env.shared, "电影/"+old+".part2.mkv", "another video")
	env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	movies, err := env.media.Titles(env.ctx, env.alice, TitleQuery{Category: "movie"})
	if err != nil || movies.Total == 0 {
		t.Fatalf("Titles() = %+v, %v", movies, err)
	}
	var id string
	for _, title := range movies.Items {
		video, _ := env.media.Video(env.ctx, env.alice, title.ID)
		if video.File.Name == old+".mkv" {
			id = title.ID
		}
	}
	if id == "" {
		t.Fatalf("the film is not listed: %+v", movies.Items)
	}
	if _, err := env.media.SaveProgress(env.ctx, env.alice, id, 600, 7000); err != nil {
		t.Fatal(err)
	}

	if _, err := env.media.RenameVideo(env.ctx, env.alice, id, "Heat (1995).mkv"); !errors.Is(err, files.ErrConflict) {
		t.Fatalf("renaming onto another film error = %v, want files.ErrConflict", err)
	}
	if _, err := env.media.RenameVideo(env.ctx, env.alice, id, "超凡蜘蛛侠2.txt"); !errors.Is(err, ErrVideoExtension) || !errors.Is(err, ErrInvalid) {
		t.Fatalf("renaming without a video extension error = %v, want ErrVideoExtension", err)
	}
	// The file manager's rules for new names apply, also to the files
	// renamed with it (#222).
	for name, want := range map[string]error{"超凡蜘蛛侠2: 决战.mkv": files.ErrNameNotPortable, "a/b.mkv": files.ErrInvalidName, ".hidden.mkv": ErrInvalidName} {
		if _, err := env.media.RenameVideo(env.ctx, env.alice, id, name); !errors.Is(err, want) {
			t.Fatalf("renaming to %q error = %v, want %v", name, err, want)
		}
	}
	if _, err := os.Stat(filepath.Join(env.spaceRoot(env.shared), "电影", old+".chs.srt")); err != nil {
		t.Fatalf("a refused rename moved the subtitles: %v", err)
	}
	detail, err := env.media.RenameVideo(env.ctx, env.alice, id, "超凡蜘蛛侠2 (2014).mkv")
	if err != nil || detail.File.Name != "超凡蜘蛛侠2 (2014).mkv" {
		t.Fatalf("RenameVideo() = %+v, %v", detail.File, err)
	}
	folder := filepath.Join(env.spaceRoot(env.shared), "电影")
	for name, want := range map[string]bool{
		"超凡蜘蛛侠2 (2014).mkv": true, "超凡蜘蛛侠2 (2014).chs.srt": true, "超凡蜘蛛侠2 (2014)-poster.jpg": true,
		old + ".mkv": false, old + ".chs.srt": false, old + "-poster.jpg": false,
		// Another video that starts with the old name is its own 片源.
		old + ".part2.mkv": true, "Heat (1995).mkv": true,
	} {
		if _, err := os.Stat(filepath.Join(folder, name)); (err == nil) != want {
			t.Errorf("%s exists = %v, want %v", name, err == nil, want)
		}
	}

	// RenameVideo queues its scan before returning. After that scan, the
	// video keeps its ID, progress and subtitle under the new title.
	env.media.background.Wait()
	renamedVideo, err := env.media.Video(env.ctx, env.alice, id)
	if err != nil || renamedVideo.Title.Title != "超凡蜘蛛侠2" || renamedVideo.Year != 2014 ||
		renamedVideo.Progress == nil || renamedVideo.Progress.Position != 600 || len(renamedVideo.Subtitles) != 1 {
		t.Fatalf("renamed video = %+v, %v", renamedVideo, err)
	}

	private := env.private[env.admin.ID]
	env.write(t, private, "我的电影/Up (2009).mkv", "video")
	env.library(t, env.admin, private, LibraryMovies, "我的电影")
	mine, _ := env.media.Titles(env.ctx, env.admin, TitleQuery{Search: "Up"})
	if mine.Total != 1 {
		t.Fatalf("admin titles = %+v", mine)
	}
	if _, err := env.media.RenameVideo(env.ctx, env.alice, mine.Items[0].ID, "Up.mkv"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Alice renamed the owner's private film: %v", err)
	}
}

// A stream asked for after the original failed to play converts the picture
// fully, keeping the original's size up to 2160 lines, and copies the sound
// the browser plays.
func TestAFailedOriginalStreamsAsAFullConversion(t *testing.T) {
	processor := &fakeProcessor{}
	env := newTestEnv(t, processor)
	env.write(t, env.shared, "电影/Heat (1995).mp4", video("mov,mp4,m4a,3gp,3g2,mj2", "h264", "aac", 1080, 10200))
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.media.processPending(withSessions(t, env))
	movies, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
	if movies.Total != 1 {
		t.Fatalf("movies = %+v", movies)
	}
	id := movies.Items[0].ID
	if playback, err := env.media.Playback(env.ctx, env.bob, id, Capabilities{}, -1, ""); err != nil || playback.Mode != ModeDirect {
		t.Fatalf("Playback() = %+v, %v; want the original", playback, err)
	}
	stream, err := env.media.Stream(env.ctx, env.bob, id, StreamRequest{Mode: ModeTranscode, Start: 30, Audio: -1})
	if err != nil {
		t.Fatal(err)
	}
	_ = stream.Close()
	if options := processor.streams[0]; options.CopyVideo || !options.CopyAudio || options.AudioTrack != 0 ||
		options.Height != 2160 || options.MaxBitrate != 0 || options.Start != 30 {
		t.Fatalf("stream options = %+v; want a full conversion of the picture with the sound copied", options)
	}
}

// Exercise the policy NewService actually installs, without running SQLite
// or a processor on the virtual clock.
func TestDefaultConversionSlotsWaitForASeek(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, err := NewService(nil, Options{})
		if err != nil {
			t.Fatal(err)
		}
		defer service.Close()
		take := func() func() {
			t.Helper()
			release, err := service.streams.Take(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			return release
		}
		first := take()
		second := take()
		defer second()
		time.AfterFunc(time.Second, first)
		start := time.Now()
		seek := take()
		defer seek()
		if waited := time.Since(start); waited != time.Second {
			t.Fatalf("seek waited %v for the old stream, want 1s", waited)
		}
		start = time.Now()
		if _, err := service.streams.Take(t.Context()); !errors.Is(err, mediaplay.ErrBusy) || time.Since(start) != 4*time.Second {
			t.Fatalf("full service returned %v after %v, want busy after 4s", err, time.Since(start))
		}
	})
}

func TestClosingAStreamFreesItsConversionSlot(t *testing.T) {
	processor := &fakeProcessor{}
	env := newTestEnv(t, processor)
	// mediaplay tests the wait policy. Here only test slot ownership and
	// the media service's translation of the busy error.
	env.media.streams = mediaplay.NewSlots(2, 0)
	env.write(t, env.shared, "电影/Heat (1995).mkv", video("matroska,webm", "h264", "ac3", 1080, 10200))
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.media.processPending(withSessions(t, env))
	movies, _ := env.media.Titles(env.ctx, env.bob, TitleQuery{Category: "movie"})
	if movies.Total != 1 {
		t.Fatalf("movies = %+v", movies)
	}
	id := movies.Items[0].ID
	open := func(start float64) (io.ReadCloser, error) {
		return env.media.Stream(env.ctx, env.bob, id, StreamRequest{Mode: ModeTranscode, Start: start, Audio: -1})
	}
	first, err := open(0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := open(0)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	third, err := open(300)
	if err != nil {
		t.Fatalf("a seek after closing the old stream: %v", err)
	}
	defer third.Close()
	if _, err := open(600); !errors.Is(err, ErrBusy) {
		t.Fatalf("a stream past every slot: %v, want ErrBusy", err)
	}
	if got := processor.streams; len(got) != 3 || got[2].Start != 300 {
		t.Fatalf("stream requests = %+v; want three with the last starting at 300", got)
	}
}

// A name another show holds is a conflict before anything else: right after
// a rename the episodes name files the scan has not caught up with, which
// made renaming onto another show report a missing file (CI, 2026-10-14).
func TestRenamingAShowOntoAnotherIsAConflictEvenBeforeTheScanCatchesUp(t *testing.T) {
	env := newTestEnv(t, nil)
	shared := env.shared
	// 繁花 lies loose next to the folder of another show, so its new name
	// collides with no file.
	env.write(t, shared, "剧集/繁花 第01集.mkv", "video")
	env.write(t, shared, "剧集/漫长的季节 (2023)/Season 1/漫长的季节 S01E01.mp4", "video")
	env.library(t, env.admin, shared, LibraryMixed, "剧集")
	shows, err := env.media.Titles(env.ctx, env.admin, TitleQuery{Category: "show"})
	if err != nil {
		t.Fatal(err)
	}
	titles := titlesOf(shows)
	blossoms := titles["繁花"]
	if blossoms.ID == "" || blossoms.Episodes == 0 || titles["漫长的季节"].Episodes == 0 {
		t.Fatalf("shows = %+v", shows.Items)
	}
	// The episode's file entry is gone, as it is for a moment after a rename
	// gives the file a new entry, and no scan has seen it yet.
	entries, err := env.files.List(env.ctx, env.admin, shared.ID, env.folder(t, env.admin, shared, "剧集"))
	if err != nil {
		t.Fatal(err)
	}
	epID := ""
	for _, entry := range entries {
		if entry.Name == "繁花 第01集.mkv" {
			epID = entry.ID
			break
		}
	}
	if epID == "" {
		t.Fatal("expected the file listed by the stale media catalog")
	}
	if _, err := env.files.DeleteByID(env.ctx, env.admin, epID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.media.RenameShow(env.ctx, env.admin, blossoms.ID, "漫长的季节"); !errors.Is(err, ErrShowTitleTaken) || !errors.Is(err, files.ErrConflict) {
		t.Fatalf("RenameShow() error = %v, want ErrShowTitleTaken", err)
	}
}

func TestRenamingAShowRenamesItsFolderAndEpisodesAndKeepsItsID(t *testing.T) {
	env := newTestEnv(t, nil)
	shared := env.shared
	season := "影视/剧集/漫长的季节 (2023)/Season 1/"
	env.write(t, shared, season+"漫长的季节 S01E01.mp4", "video")
	env.write(t, shared, season+"漫长的季节 S01E02.mp4", "video")
	env.write(t, shared, season+"漫长的季节 S01E01.chs.srt", "1\n00:00:01,000 --> 00:00:02,000\n你好\n")
	env.write(t, shared, "影视/剧集/漫长的季节 (2023)/poster.jpg", "poster")
	// 繁花 lies loose in a folder it shares with another show.
	env.write(t, shared, "影视/剧集/繁花 第01集.mkv", "video")
	env.write(t, shared, "影视/剧集/繁花 第02集.mkv", "video")
	// This show takes the library folder's name and has neither a folder
	// nor its title in its file names.
	env.write(t, shared, "影视/S01E03.mp4", "video")
	env.library(t, env.admin, shared, LibraryMixed, "影视")
	showNamed := func(title string) Title {
		t.Helper()
		shows, err := env.media.Titles(env.ctx, env.admin, TitleQuery{Category: "show"})
		if err != nil {
			t.Fatal(err)
		}
		show := titlesOf(shows)[title]
		if show.ID == "" || show.Episodes == 0 {
			t.Fatalf("no show %q with episodes: %+v", title, shows.Items)
		}
		return show
	}
	season2023 := showNamed("漫长的季节")
	detail, err := env.media.Show(env.ctx, env.admin, season2023.ID)
	if err != nil || detail.Folder != "漫长的季节 (2023)" || detail.SeasonList[0].Episodes[0].File != "漫长的季节 S01E01.mp4" {
		t.Fatalf("Show() = folder %q, %+v, %v", detail.Folder, detail.SeasonList, err)
	}
	if err := env.media.SetFavorite(env.ctx, env.admin, season2023.ID, true); err != nil {
		t.Fatal(err)
	}
	first := detail.SeasonList[0].Episodes[0].ID
	if _, err := env.media.SaveProgress(env.ctx, env.admin, first, 300, 2700); err != nil {
		t.Fatal(err)
	}

	renamed, err := env.media.RenameShow(env.ctx, env.admin, season2023.ID, "The Long Season (2023)")
	if err != nil || renamed.Title.Title != "The Long Season" || renamed.ID != season2023.ID {
		t.Fatalf("RenameShow() = %+v, %v", renamed.Title, err)
	}
	root := env.spaceRoot(shared)
	for name, want := range map[string]bool{
		"影视/剧集/The Long Season (2023)/Season 1/The Long Season S01E01.mp4":     true,
		"影视/剧集/The Long Season (2023)/Season 1/The Long Season S01E02.mp4":     true,
		"影视/剧集/The Long Season (2023)/Season 1/The Long Season S01E01.chs.srt": true,
		"影视/剧集/The Long Season (2023)/poster.jpg":                              true,
		"影视/剧集/漫长的季节 (2023)":                                                   false,
		"影视/剧集/繁花 第01集.mkv":                                                    true,
	} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(name))); (err == nil) != want {
			t.Errorf("%s exists = %v, want %v", name, err == nil, want)
		}
	}
	// RenameShow queues its scan before returning. After it, the show
	// keeps its ID, favorite and progress.
	env.media.background.Wait()
	long := showNamed("The Long Season")
	if long.ID != season2023.ID || !long.Favorite || long.Year != 2023 {
		t.Fatalf("renamed show = %+v", long)
	}
	if video, err := env.media.Video(env.ctx, env.admin, first); err != nil || video.Progress == nil || video.Progress.Position != 300 || len(video.Subtitles) != 1 {
		t.Fatalf("first episode = %+v, %v", video, err)
	}

	// A show without a folder of its own keeps the folders it shares.
	blossoms := showNamed("繁花")
	if detail, _ := env.media.Show(env.ctx, env.admin, blossoms.ID); detail.Folder != "" {
		t.Fatalf("繁花 has its own folder %q", detail.Folder)
	}
	if _, err := env.media.RenameShow(env.ctx, env.admin, blossoms.ID, "Blossoms"); err != nil {
		t.Fatalf("RenameShow(繁花) error = %v", err)
	}
	for _, name := range []string{"影视/剧集/Blossoms 第01集.mkv", "影视/剧集/Blossoms 第02集.mkv"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(name))); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	env.media.background.Wait()
	if showNamed("Blossoms").ID != blossoms.ID {
		t.Fatal("繁花 lost its ID")
	}
	if _, err := env.media.RenameShow(env.ctx, env.admin, blossoms.ID, "The Long Season"); !errors.Is(err, ErrShowTitleTaken) {
		t.Fatalf("renaming onto another show: %v, want ErrShowTitleTaken", err)
	}
	env.media.background.Wait()
	loose := showNamed("影视")
	if _, err := env.media.RenameShow(env.ctx, env.admin, loose.ID, "某部剧"); !errors.Is(err, ErrShowWithoutFolder) {
		t.Fatalf("renaming a show with nothing to rename: %v, want ErrShowWithoutFolder", err)
	}
}

// heldTree counts the trees a scan reads and holds each until release.
type heldTree struct {
	Files
	reached chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (h *heldTree) Tree(ctx context.Context, actor accounts.User, spaceID, directoryID string) ([]files.TreeEntry, error) {
	h.calls.Add(1)
	h.reached <- struct{}{}
	<-h.release
	return h.Files.Tree(ctx, actor, spaceID, directoryID)
}

// Opening the media center, as its 20-second refresh does, while a library
// is being scanned does not queue another scan: a library that takes longer
// than staleScan would otherwise scan for as long as the window is open
// (#167).
func TestRefreshLeavesAScanInProgressAlone(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	held := &heldTree{Files: env.media.files, reached: make(chan struct{}, 10), release: make(chan struct{})}
	env.media.files = held
	later := time.Date(2026, 10, 11, 12, 0, 0, 0, time.UTC)
	env.clock.Set(later)

	env.media.RefreshStale(env.ctx, env.admin)
	<-held.reached
	for range 5 {
		later = later.Add(3 * time.Minute)
		env.clock.Set(later)
		env.media.RefreshStale(env.ctx, env.admin)
	}
	close(held.release)
	env.media.background.Wait()
	if calls := held.calls.Load(); calls != 1 {
		t.Fatalf("refreshing during a scan of %s read its folder %d times, want 1", library.Name, calls)
	}
}
