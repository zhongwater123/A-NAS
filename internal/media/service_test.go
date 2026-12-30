package media

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// must returns value, and fails the test by panicking with err, which names
// the line in its trace: Go lets a call with two results be the only
// argument, so there is no room for the test.
func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func noErr(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantErr(t *testing.T, what string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: error = %v, want %v", what, err, want)
	}
}

// testClock ticks a second each time it is read, so that what happens one
// after another has different times.
func testClock() *clocktest.Clock {
	return clocktest.Ticking(time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC), time.Second)
}

// testEnv is the media center over the real accounts and file services.
type testEnv struct {
	ctx               context.Context
	disk              *hookedDisk
	files             *files.Service
	media             *Service
	catalog           string // the media catalog's path
	volume            string
	admin, alice, bob accounts.User
	shared, alices    accounts.Space
}

type acceptingCredentials struct{}

func (acceptingCredentials) SetCredential(context.Context, accounts.CredentialRequest) error {
	return nil
}
func (acceptingCredentials) DisableCredential(context.Context, string) error { return nil }

func newTestEnv(t *testing.T, processor Processor) *testEnv {
	t.Helper()
	ctx, dir := t.Context(), t.TempDir()
	env := &testEnv{ctx: ctx, catalog: filepath.Join(dir, "media.db"), volume: filepath.Join(dir, "volume")}
	accountStore := must(accounts.OpenSQLite(filepath.Join(dir, "accounts.db")))
	fileStore := must(files.OpenSQLite(filepath.Join(dir, "files.db")))
	store := must(OpenSQLite(env.catalog))
	t.Cleanup(func() { _ = errors.Join(store.Close(), fileStore.Close(), accountStore.Close()) })
	users := accounts.NewService(accountStore, acceptingCredentials{}, accounts.Options{
		PasswordCost: accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1},
	})
	const password = "correct horse battery staple"
	env.admin = must(users.SetupAdministrator(ctx, "owner", password))
	env.alice = must(users.CreateMember(ctx, env.admin, "alice", password))
	env.bob = must(users.CreateMember(ctx, env.admin, "bob", password))
	sessions := []accounts.Session{must(users.Authenticate(ctx, "alice", password)), must(users.Authenticate(ctx, "owner", password))}
	for _, space := range must(users.ListSpaces(ctx, env.alice)) {
		if space.Kind == accounts.SpaceKindShared {
			env.shared = space
		} else {
			env.alices = space
		}
	}
	env.disk = &hookedDisk{FileSystem: files.NewRootFileSystem(env.volume, true)}
	env.files = files.NewService(fileStore, env.volume, users, env.disk, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	env.media = must(NewService(store, Options{
		Files: env.files, Spaces: users, Processor: processor, CacheDir: filepath.Join(dir, "cache"), Now: testClock().Now,
		Sessions: func(context.Context) []accounts.Session { return sessions },
	}))
	t.Cleanup(env.media.Close)
	return env
}

// path is where a file of a space lies on the volume.
func (e *testEnv) path(space accounts.Space, relative string) string {
	root := filepath.Join(e.volume, "spaces", "shared")
	if space.Kind == accounts.SpaceKindPrivate {
		root = filepath.Join(e.volume, "spaces", "private", space.Name)
	}
	return filepath.Join(root, filepath.FromSlash(relative))
}

// write creates a file of a space, as SMB would.
func (e *testEnv) write(t *testing.T, space accounts.Space, relative, contents string) {
	t.Helper()
	target := e.path(space, relative)
	noErr(t, errors.Join(os.MkdirAll(filepath.Dir(target), 0o755), os.WriteFile(target, []byte(contents), 0o644)))
}

// entry returns the entry ID of a file or folder.
func (e *testEnv) entry(t *testing.T, space accounts.Space, relative string) string {
	t.Helper()
	actor := e.admin
	if space.Kind == accounts.SpaceKindPrivate {
		actor = e.alice
	}
	for _, entry := range must(e.files.Tree(e.ctx, actor, space.ID, "")) {
		if entry.Path == relative {
			return entry.ID
		}
	}
	t.Fatalf("%s not found", relative)
	return ""
}

// library creates a library of folders and waits for its first scan.
func (e *testEnv) library(t *testing.T, actor accounts.User, space accounts.Space, kind LibraryKind, folders ...string) Library {
	t.Helper()
	input := LibraryInput{Name: folders[0], Kind: kind, SpaceID: space.ID}
	for _, folder := range folders {
		input.FolderIDs = append(input.FolderIDs, e.entry(t, space, folder))
	}
	library := must(e.media.CreateLibrary(e.ctx, actor, input))
	e.media.background.Wait()
	return library
}

func (e *testEnv) scan(t *testing.T, library Library) {
	t.Helper()
	noErr(t, e.media.Scan(e.ctx, e.admin, library.ID))
}

// titles lists what user sees by title.
func (e *testEnv) titles(user accounts.User) map[string]Title {
	byTitle := map[string]Title{}
	for _, title := range must(e.media.Titles(e.ctx, user, TitleQuery{})).Items {
		byTitle[title.Title] = title
	}
	return byTitle
}

// cache leaves a frame and a converted subtitle of a video, as playing it
// would, and returns their paths.
func (e *testEnv) cache(t *testing.T, videoID string) []string {
	t.Helper()
	cached := []string{e.media.framePath(videoID), filepath.Join(e.media.cacheDir, "subtitles", cacheName(videoID)+"-s0-20240501123456.vtt")}
	for _, path := range cached {
		noErr(t, os.WriteFile(path, []byte("cached"), 0o600))
	}
	return cached
}

// wantFiles checks which of the files are there.
func wantFiles(t *testing.T, what string, there bool, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if _, err := os.Stat(path); (err == nil) != there {
			t.Errorf("%s: %s is there = %v, want %v", what, filepath.Base(path), err == nil, there)
		}
	}
}

// hookedDisk lets a test step in while the file service creates a folder.
type hookedDisk struct {
	files.FileSystem
	mkdir func()
}

func (d *hookedDisk) Mkdir(ctx context.Context, path string) error {
	if d.mkdir != nil {
		d.mkdir()
	}
	return d.FileSystem.Mkdir(ctx, path)
}

// hooked lets a test step in between the media center and the file service:
// after a tree was read, and before a file is opened or moved.
type hooked struct {
	Files
	tree func(directoryID string) error
	open func(entryID string) error
	move func(name string) error
}

func (h hooked) Tree(ctx context.Context, actor accounts.User, spaceID, directoryID string) ([]files.TreeEntry, error) {
	entries, err := h.Files.Tree(ctx, actor, spaceID, directoryID)
	if h.tree != nil {
		err = errors.Join(err, h.tree(directoryID))
	}
	return entries, err
}

func (h hooked) OpenContent(ctx context.Context, actor accounts.User, entryID string) (files.Content, error) {
	if h.open != nil {
		if err := h.open(entryID); err != nil {
			return files.Content{}, err
		}
	}
	return h.Files.OpenContent(ctx, actor, entryID)
}

func (h hooked) Move(ctx context.Context, actor accounts.User, entryID, spaceID, parentID, name string) (files.Entry, error) {
	if h.move != nil {
		if err := h.move(name); err != nil {
			return files.Entry{}, err
		}
	}
	return h.Files.Move(ctx, actor, entryID, spaceID, parentID, name)
}

// fakeProcessor reads the MediaInfo a test wrote into the "video" file and
// notes what it was asked for.
type fakeProcessor struct {
	streams   []StreamOptions
	subtitles int
	err       error // what probes and streams end in, whatever the file holds
}

func (p *fakeProcessor) Probe(_ context.Context, file *os.File) (MediaInfo, error) {
	var info MediaInfo
	if json.Unmarshal(must(io.ReadAll(file)), &info) != nil {
		return MediaInfo{}, cmp.Or(p.err, ErrUnreadable)
	}
	return info, p.err
}

func (p *fakeProcessor) Frame(_ context.Context, _ *os.File, at float64, width int) ([]byte, error) {
	return fmt.Appendf(nil, "frame at %g, %d wide", at, width), nil
}

func (p *fakeProcessor) Subtitle(_ context.Context, file *os.File, source SubtitleSource) ([]byte, error) {
	p.subtitles++
	return fmt.Appendf(nil, "%s|%s|%d|%.12s", source.Format, source.Charset, source.Stream, must(io.ReadAll(file))), nil
}

func (p *fakeProcessor) Stream(_ context.Context, _ *os.File, options StreamOptions) (io.ReadCloser, error) {
	p.streams = append(p.streams, options)
	return io.NopCloser(strings.NewReader("fmp4")), p.err
}

// video is a file the fakeProcessor reads.
func video(container, videoCodec, audioCodec string, height int, duration float64) string {
	return string(must(json.Marshal(MediaInfo{
		Container: container, Duration: duration, Video: &VideoStream{Codec: videoCodec, Width: height * 16 / 9, Height: height},
		Audio: []AudioStream{{Index: 1, Codec: audioCodec, Channels: 6, Language: "chi", Default: true}},
	})))
}

// The accounts of a newCatalog. Alice has a library of her own.
var (
	catalogAdmin = accounts.User{ID: "admin", Role: accounts.RoleAdmin, Status: accounts.UserStatusActive}
	catalogAlice = accounts.User{ID: "alice", Role: accounts.RoleMember, Status: accounts.UserStatusActive}
	catalogBob   = accounts.User{ID: "bob", Role: accounts.RoleMember, Status: accounts.UserStatusActive}
)

// newCatalog is a media center without files over rows the test seeds: a
// library everyone sees and one of Alice's.
func newCatalog(t *testing.T) *Service {
	t.Helper()
	store := must(OpenSQLite(filepath.Join(t.TempDir(), "media.db")))
	t.Cleanup(func() { _ = store.Close() })
	service := must(NewService(store, Options{Processor: &fakeProcessor{}, CacheDir: t.TempDir(), Now: testClock().Now}))
	t.Cleanup(service.Close)
	seed(service, "libraries", row{"id": "library:shared"},
		row{"id": "library:alice", "space_id": "space:alice", "space_kind": "private", "owner_user_id": "alice"})
	return service
}

type row map[string]any

// day is a day of January 2026 as the catalog stores it.
func day(number int) string { return fmt.Sprintf("2026-01-%02dT00:00:00Z", number) }

// seed adds rows to the catalog: the columns the test names, and a value for
// the others the schema asks for.
func seed(s *Service, table string, rows ...row) {
	for _, values := range rows {
		id := values["id"]
		all := map[string]row{
			"libraries": {"name": id, "kind": "mixed", "space_id": "space:shared", "space_kind": "shared", "created_by": "admin", "created_at": day(1)},
			"shows":     {"library_id": "library:shared", "key": id, "title": id, "added_at": day(1)},
			"videos": {"library_id": "library:shared", "entry_id": id, "kind": "movie", "title": id, "root_entry": "root",
				"file_name": fmt.Sprint(id, ".mp4"), "size_bytes": 10, "modified_at": day(1), "added_at": day(1)},
			"progress": {"played_at": day(1), "in_history": 1},
		}[table]
		if all == nil {
			all = row{}
		}
		maps.Copy(all, values)
		columns := slices.Sorted(maps.Keys(all))
		arguments := make([]any, len(columns))
		for i, column := range columns {
			arguments[i] = all[column]
		}
		change(s, "INSERT INTO "+table+"("+strings.Join(columns, ",")+") VALUES("+sqlitedb.Placeholders(len(columns))+")", arguments...)
	}
}

func change(s *Service, statement string, arguments ...any) {
	must(s.store.db.ExecContext(context.Background(), statement, arguments...))
}

func count(s *Service, query string, arguments ...any) (n int) {
	if err := s.store.db.QueryRowContext(context.Background(), query, arguments...).Scan(&n); err != nil {
		panic(err)
	}
	return n
}

// ids lists cards by ID.
func ids(titles []Title) string {
	var list []string
	for _, title := range titles {
		list = append(list, title.ID)
	}
	return strings.Join(list, " ")
}

// Files changed through the Web are scanned for a moment later, once for a
// burst, and only in the libraries of their space.
func TestWebChangesRescanTheLibrariesOfTheirSpace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		env := newTestEnv(t, nil)
		env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
		env.write(t, env.alices, "我的视频/旅行.mp4", "video")
		env.library(t, env.admin, env.shared, LibraryMovies, "电影")
		env.library(t, env.alice, env.alices, LibraryOther, "我的视频")
		var scans atomic.Int32
		env.media.files = hooked{Files: env.files, tree: func(string) error { scans.Add(1); return nil }}
		env.write(t, env.shared, "电影/Up (2009).mkv", "video")
		env.write(t, env.alices, "我的视频/生日.mp4", "video")
		for range 3 {
			env.media.SpaceChanged(env.ctx, env.alice, env.shared.ID)
			time.Sleep(900 * time.Millisecond)
		}
		if n := scans.Load(); n != 0 {
			t.Errorf("%d scans during the burst", n)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		titles := env.titles(env.alice)
		if n := scans.Load(); n != 1 || titles["Up"].ID == "" || titles["生日"].ID != "" {
			t.Errorf("%d scans, then titles %v; want one of the shared library", n, titles)
		}
	})
}

// Opening the media center, as its 20-second refresh does, scans a library
// whose last scan is two minutes old, but queues nothing behind a scan in
// progress: a library that takes longer than that would otherwise scan for as
// long as the window is open (#167). A change through the Web during the scan
// gets one more.
func TestRefreshLeavesAScanInProgressAlone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		env := newTestEnv(t, nil)
		env.media.now = time.Now
		env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
		library := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
		scans, release := 0, make(chan struct{})
		env.media.files = hooked{Files: env.files, tree: func(string) error { scans++; <-release; return nil }}
		t.Cleanup(func() { close(release) })
		wantScans := func(want int) {
			t.Helper()
			synctest.Wait()
			if scans != want {
				t.Fatalf("%d scans, want %d", scans, want)
			}
		}
		refresh := func(after time.Duration, want int) {
			t.Helper()
			time.Sleep(after)
			env.media.RefreshStale(env.ctx, env.bob)
			wantScans(want)
		}
		refresh(staleScan, 0)
		refresh(time.Second, 1)
		if state := must(env.media.GetLibrary(env.ctx, env.bob, library.ID)).Scan.State; state != "scanning" {
			t.Errorf("state during the scan = %q", state)
		}
		for range 5 {
			refresh(staleScan+time.Second, 1)
		}
		release <- struct{}{}
		wantScans(1)

		refresh(staleScan+time.Second, 2)
		env.media.SpaceChanged(env.ctx, env.alice, env.shared.ID)
		time.Sleep(4 * time.Second)
		env.write(t, env.shared, "电影/Up (2009).mkv", "video")
		release <- struct{}{}
		wantScans(3)
		release <- struct{}{}
		env.media.background.Wait()
		if env.titles(env.bob)["Up"].ID == "" {
			t.Errorf("titles %v, want the new film", env.titles(env.bob))
		}
	})
}

// The background loop scans every library at its start and every 15 minutes,
// and reads the new videos at once.
func TestTheBackgroundLoopScansAndReadsVideos(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		env := newTestEnv(t, &fakeProcessor{})
		env.media.now = time.Now
		env.write(t, env.shared, "电影/Heat (1995).mkv", video("matroska,webm", "h264", "aac", 1080, 100))
		env.library(t, env.admin, env.shared, LibraryMovies, "电影")
		ctx, stop := context.WithCancel(env.ctx)
		defer stop()
		go env.media.Run(ctx)
		synctest.Wait()
		if got := env.titles(env.bob)["Heat"]; got.Duration != 100 {
			t.Errorf("at the start: %+v, want the video read", got)
		}
		env.write(t, env.shared, "电影/Up (2009).mkv", video("matroska,webm", "h264", "aac", 1080, 200))
		time.Sleep(fullScanInterval)
		synctest.Wait()
		if got := env.titles(env.bob)["Up"]; got.Duration != 200 {
			t.Errorf("after 15 minutes: %+v, want the new video read", got)
		}
	})
}

// Background work reads a personal space as its owner only, and the shared
// space as the library's creator or else as anyone who is signed in.
func TestBackgroundWorkBorrowsASessionThatMayRead(t *testing.T) {
	session := func(id string, status accounts.UserStatus, token string) accounts.Session {
		return accounts.Session{Token: token, User: accounts.User{ID: id, Status: status}}
	}
	bob, alice := session("bob", accounts.UserStatusActive, "b"), session("alice", accounts.UserStatusActive, "a")
	personal := libraryRow{SpaceKind: accounts.SpaceKindPrivate, OwnerUserID: "alice", CreatedBy: "alice"}
	shared := libraryRow{SpaceKind: accounts.SpaceKindShared, CreatedBy: "alice"}
	for _, tc := range []struct {
		name     string
		library  libraryRow
		sessions []accounts.Session
		want     string
	}{
		{"the owner", personal, []accounts.Session{bob, alice}, "a"},
		{"nobody else for a personal space", personal, []accounts.Session{bob}, ""},
		{"the creator first", shared, []accounts.Session{bob, alice}, "a"},
		{"anyone for the shared space", shared, []accounts.Session{bob}, "b"},
		{"no disabled account and no lost token", shared, []accounts.Session{
			session("alice", accounts.UserStatusDisabled, "a"), session("alice", accounts.UserStatusActive, "")}, ""},
	} {
		s := &Service{sessions: func(context.Context) []accounts.Session { return tc.sessions }}
		if got, ok := s.sessionFor(t.Context(), tc.library); got.Token != tc.want || ok != (tc.want != "") {
			t.Errorf("%s: session %q, %v; want %q", tc.name, got.Token, ok, tc.want)
		}
	}
}
