package media

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// A user sees the shared libraries and those of the own space, oldest first,
// with their totals, covers and scan.
func TestListLibrariesRollup(t *testing.T) {
	service := newCatalog(t)
	change(service, "UPDATE libraries SET scanned_at = ?, scan_error = 'one root was missing' WHERE id = 'library:shared'", day(20))
	seed(service, "libraries", row{"id": "library:a-later-one", "kind": "other", "created_at": day(2)})
	seed(service, "library_folders",
		row{"library_id": "library:shared", "entry_id": "late", "position": 1, "name": "Old", "path": "Media/Old", "missing": 1},
		row{"library_id": "library:shared", "entry_id": "first", "position": 0, "name": "Movies", "path": "Media/Movies"},
		row{"library_id": "library:alice", "entry_id": "personal", "position": 0, "name": "Personal", "path": "Shows/Personal"})
	seed(service, "shows",
		row{"id": "show:plain"},
		row{"id": "show:cover", "poster_entry": "art", "added_at": day(7)},
		row{"id": "show:alice", "library_id": "library:alice", "poster_entry": "art"})
	// Files beyond 4 GB, artwork on titles that are no cover, and every way
	// a probe and a frame can be pending.
	seed(service, "videos",
		row{"id": "video:m1", "size_bytes": 4 << 30, "added_at": day(6), "backdrop_entry": "art"},
		row{"id": "video:m2", "size_bytes": 100, "added_at": day(5), "probe_state": "ready", "frame_state": "failed", "poster_entry": "art"},
		row{"id": "video:m3", "size_bytes": 21, "added_at": day(9), "probe_state": "failed", "frame_state": "ready"},
		row{"id": "video:m4", "size_bytes": 37, "added_at": day(11), "probe_state": "failed", "frame_state": "none"},
		row{"id": "video:e1", "size_bytes": 2 << 30, "added_at": day(12), "kind": "episode", "show_id": "show:plain", "frame_state": "none", "poster_entry": "art"},
		row{"id": "video:o1", "size_bytes": 50, "added_at": day(10), "kind": "other", "probe_state": "ready", "poster_entry": "art"},
		row{"id": "video:o2", "size_bytes": 60, "added_at": day(8), "kind": "other", "probe_state": "ready", "frame_state": "ready"},
		row{"id": "video:o3", "size_bytes": 70, "kind": "other", "probe_state": "failed", "frame_state": "none"})

	created, scanned := parseTime(day(1)), parseTime(day(20))
	shared := Library{
		ID: "library:shared", Name: "library:shared", Kind: LibraryMixed, SpaceID: "space:shared", SpaceKind: accounts.SpaceKindShared,
		CreatedBy: "admin", CreatedAt: created,
		Folders: []LibraryFolder{
			{EntryID: "first", Name: "Movies", Path: "Media/Movies"},
			{EntryID: "late", Name: "Old", Path: "Media/Old", Missing: true},
		},
		Counts: LibraryCounts{Movies: 4, Shows: 2, Episodes: 1, Others: 3, SizeBytes: 6<<30 + 338},
		Scan:   ScanStatus{State: "processing", Pending: 3, ScannedAt: &scanned, Error: "one root was missing"},
		Covers: []string{"video:m3", "video:o2", "show:cover", "video:m1"},
	}
	later := Library{
		ID: "library:a-later-one", Name: "library:a-later-one", Kind: LibraryOther, SpaceID: "space:shared", SpaceKind: accounts.SpaceKindShared,
		CreatedBy: "admin", CreatedAt: parseTime(day(2)), Folders: []LibraryFolder{}, Scan: ScanStatus{State: "idle"}, Covers: []string{},
	}
	personal := Library{
		ID: "library:alice", Name: "library:alice", Kind: LibraryMixed, SpaceID: "space:alice", SpaceKind: accounts.SpaceKindPrivate,
		OwnerUserID: "alice", CreatedBy: "admin", CreatedAt: created, CanManage: true,
		Folders: []LibraryFolder{{EntryID: "personal", Name: "Personal", Path: "Shows/Personal"}},
		Counts:  LibraryCounts{Shows: 1}, Scan: ScanStatus{State: "idle"}, Covers: []string{"show:alice"},
	}
	managed := func(library Library) Library { library.CanManage = true; return library }
	inState := func(library Library, state string) Library { library.Scan.State = state; return library }
	disabled := catalogAlice
	disabled.Status = accounts.UserStatusDisabled
	expect := func(what string, actor accounts.User, want ...Library) {
		t.Helper()
		if got := must(service.ListLibraries(t.Context(), actor)); !reflect.DeepEqual(got, append([]Library{}, want...)) {
			t.Errorf("%s: libraries = %+v\nwant %+v", what, got, want)
		}
	}
	expect("administrator", catalogAdmin, managed(shared), managed(later))
	expect("owner", catalogAlice, personal, shared, later)
	expect("another member", catalogBob, shared, later)
	expect("disabled account", disabled)
	if got := must(service.GetLibrary(t.Context(), catalogAlice, personal.ID)); !reflect.DeepEqual(got, personal) {
		t.Errorf("GetLibrary() = %+v, want %+v", got, personal)
	}
	_, err := service.GetLibrary(t.Context(), catalogAdmin, personal.ID)
	wantErr(t, "a personal library for the administrator", err, ErrNotFound)

	// A library a scan was asked for reads as scanning before it starts.
	service.scanning[shared.ID], service.queued[personal.ID] = true, 1
	expect("during scans", catalogAlice, inState(personal, "scanning"), inState(shared, "scanning"), later)
	clear(service.scanning)
	service.processor = nil
	expect("without a worker", catalogBob, inState(shared, "idle"), later)
}

// A library holds folders of one space that its maker manages, and no video
// lies in two libraries. A refused library changes nothing.
func TestALibraryIsMadeOfFoldersItsMakerManages(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/动画/日本/Up (2009).mkv", "video")
	env.write(t, env.shared, "电影2/Heat (1995).mkv", "video")
	env.write(t, env.alices, "我的视频/旅行.mp4", "video")
	taken := env.library(t, env.admin, env.shared, LibraryMovies, "电影/动画")
	folder := env.entry(t, env.shared, "电影2")
	valid := LibraryInput{Name: " " + strings.Repeat("影", 40) + " ", Kind: LibraryMixed, SpaceID: env.shared.ID, FolderIDs: slices.Repeat([]string{folder}, 16)}
	name := func(name string) func(*LibraryInput) { return func(input *LibraryInput) { input.Name = name } }
	folders := func(ids ...string) func(*LibraryInput) { return func(input *LibraryInput) { input.FolderIDs = ids } }
	in := func(space accounts.Space, id string) func(*LibraryInput) {
		return func(input *LibraryInput) { input.SpaceID, input.FolderIDs = space.ID, []string{id} }
	}
	personal := env.entry(t, env.alices, "我的视频")
	before := must(env.media.ListLibraries(env.ctx, env.alice))
	for _, tc := range []struct {
		name  string
		actor accounts.User
		input func(*LibraryInput)
		want  error
	}{
		{"no name", env.admin, name("  "), ErrInvalid},
		{"a name of 41 characters", env.admin, name(strings.Repeat("影", 41)), ErrInvalid},
		{"an unknown kind", env.admin, func(input *LibraryInput) { input.Kind = "music" }, ErrInvalid},
		{"no folder", env.admin, folders(), ErrInvalid},
		{"17 folders", env.admin, folders(slices.Repeat([]string{folder}, 17)...), ErrInvalid},
		{"an unknown folder", env.admin, folders("gone"), ErrNotFound},
		{"a file", env.admin, folders(env.entry(t, env.shared, "电影2/Heat (1995).mkv")), ErrInvalid},
		{"a folder of another space", env.alice, in(env.alices, folder), ErrInvalid},
		{"a member in the shared space", env.alice, folders(folder), ErrForbidden},
		{"another member's space", env.bob, in(env.alices, personal), ErrNotFound},
		{"a member's space for the administrator", env.admin, in(env.alices, personal), ErrNotFound},
		{"another library's folder", env.admin, folders(folder, taken.Folders[0].EntryID), ErrConflict},
		{"a folder in it", env.admin, folders(env.entry(t, env.shared, "电影/动画/日本")), ErrConflict},
		{"the folder around it", env.admin, folders(env.entry(t, env.shared, "电影")), ErrConflict},
	} {
		input := valid
		tc.input(&input)
		_, err := env.media.CreateLibrary(env.ctx, tc.actor, input)
		wantErr(t, tc.name, err, tc.want)
	}
	if after := must(env.media.ListLibraries(env.ctx, env.alice)); !reflect.DeepEqual(after, before) {
		t.Errorf("after the refusals: %+v, want %+v", after, before)
	}

	id := must(env.media.CreateLibrary(env.ctx, env.admin, valid)).ID
	env.media.background.Wait()
	library := must(env.media.GetLibrary(env.ctx, env.bob, id))
	want := Library{
		ID: id, Name: strings.Repeat("影", 40), Kind: LibraryMixed, SpaceID: env.shared.ID, SpaceKind: accounts.SpaceKindShared,
		CreatedBy: env.admin.ID, CreatedAt: library.CreatedAt, Folders: []LibraryFolder{{EntryID: folder, Name: "电影2", Path: "电影2"}},
		Counts: LibraryCounts{Movies: 1, SizeBytes: 5}, Scan: ScanStatus{State: "idle", Pending: 1, ScannedAt: library.Scan.ScannedAt}, Covers: []string{},
	}
	if !reflect.DeepEqual(library, want) || library.CreatedAt.IsZero() || library.Scan.ScannedAt == nil {
		t.Errorf("library = %+v, want %+v", library, want)
	}
	mine := must(env.media.CreateLibrary(env.ctx, env.alice, LibraryInput{Name: "我的", Kind: LibraryOther, SpaceID: env.alices.ID, FolderIDs: []string{personal}}))
	if mine.OwnerUserID != env.alice.ID || mine.SpaceKind != accounts.SpaceKindPrivate || !mine.CanManage {
		t.Errorf("a member's own library = %+v", mine)
	}
}

// Changing a library keeps what was watched of the videos that stay in it;
// deleting it forgets its catalog and never touches a file. Both are for
// those who manage it.
func TestChangingAndDeletingALibrary(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
	env.write(t, env.shared, "动画/Up (2009).mkv", "video")
	env.write(t, env.shared, "剧集/繁花 第01集.mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影", "动画")
	env.library(t, env.admin, env.shared, LibraryShows, "剧集")
	heat, up := env.titles(env.bob)["Heat"], env.titles(env.bob)["Up"]
	heatCache, upCache := env.cache(t, heat.ID), env.cache(t, up.ID)
	must(env.media.SaveProgress(env.ctx, env.bob, up.ID, 600, 0))
	update := func(actor accounts.User, input LibraryInput) (Library, error) {
		updated, err := env.media.UpdateLibrary(env.ctx, actor, library.ID, input)
		env.media.background.Wait()
		return updated, err
	}

	_, err := update(env.bob, LibraryInput{Name: "我的"})
	wantErr(t, "a member changes a shared library", err, ErrForbidden)
	_, err = update(env.admin, LibraryInput{Name: ""})
	wantErr(t, "no name", err, ErrInvalid)
	_, err = update(env.admin, LibraryInput{Name: "影视", FolderIDs: []string{env.entry(t, env.shared, "剧集")}})
	wantErr(t, "another library's folder", err, ErrConflict)
	renamed := must(update(env.admin, LibraryInput{Name: " 影视 "}))
	if renamed.Name != "影视" || renamed.Kind != LibraryMovies || !reflect.DeepEqual(renamed.Folders, library.Folders) {
		t.Errorf("renamed library = %+v, want its kind and folders kept", renamed)
	}
	must(update(env.admin, LibraryInput{Name: "影视", Kind: LibraryOther, FolderIDs: []string{library.Folders[1].EntryID}}))
	titles := env.titles(env.bob)
	stayed := titles["Up (2009)"]
	if len(titles) != 2 || stayed.ID != up.ID || stayed.Type != TypeOther || stayed.Progress == nil || stayed.Progress.Position != 600 {
		t.Errorf("titles after the change = %+v; want Up as another video with its progress, and no Heat", titles)
	}
	wantFiles(t, "of the video that left", false, heatCache...)
	wantFiles(t, "of the video that stayed", true, upCache...)

	wantErr(t, "a member deletes a shared library", env.media.DeleteLibrary(env.ctx, env.bob, library.ID), ErrForbidden)
	if len(env.titles(env.bob)) != 2 {
		t.Error("a refused delete removed titles")
	}
	noErr(t, env.media.DeleteLibrary(env.ctx, env.admin, library.ID))
	if titles := env.titles(env.bob); len(titles) != 1 || titles["繁花"].ID == "" {
		t.Errorf("titles after the delete = %+v, want the other library's", titles)
	}
	wantFiles(t, "of the deleted library", false, upCache...)
	wantFiles(t, "in the space", true, env.path(env.shared, "电影/Heat (1995).mkv"), env.path(env.shared, "动画/Up (2009).mkv"))
	wantErr(t, "deleting it again", env.media.DeleteLibrary(env.ctx, env.admin, library.ID), ErrNotFound)
}
