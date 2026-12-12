package media

import (
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

const rollupDate = "2026-11-13T00:00:00Z"

func newLibraryRollupService(t testing.TB, processor Processor) *Service {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "media.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service, err := NewService(store, Options{Processor: processor})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	return service
}

func execLibraryRollup(t testing.TB, db *sql.DB, statement string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), statement, args...); err != nil {
		t.Fatal(err)
	}
}

func TestListLibrariesRollup(t *testing.T) {
	processor := &fakeProcessor{}
	service := newLibraryRollupService(t, processor)
	db := service.store.db
	execLibraryRollup(t, db, `
INSERT INTO libraries (id, name, kind, space_id, space_kind, owner_user_id, created_by, created_at, scanned_at, scan_error)
VALUES
  ('library:1', 'Mixed', 'mixed', 'space:shared', 'shared', '', 'admin', ?1, ?2, 'one root was missing'),
  ('library:2', 'Empty', 'other', 'space:shared', 'shared', '', 'admin', ?1, '', ''),
  ('library:3', 'Personal', 'shows', 'space:alice', 'private', 'alice', 'alice', ?1, '', '')`, rollupDate, "2026-11-14T09:10:00Z")
	execLibraryRollup(t, db, `
INSERT INTO library_folders (library_id, entry_id, position, name, path, missing)
VALUES
  ('library:1', 'folder:late', 1, 'Old', 'Media/Old', 1),
  ('library:1', 'folder:first', 0, 'Movies', 'Media/Movies', 0),
  ('library:3', 'folder:private', 0, 'Personal', 'Shows/Personal', 0)`)
	execLibraryRollup(t, db, `
INSERT INTO shows (id, library_id, key, title, poster_entry, added_at)
VALUES
  ('show:episodes', 'library:1', 'episodes', 'Serial', '', ?1),
  ('show:cover', 'library:1', 'cover', 'Show without episodes', 'file:poster', '2026-11-13T00:00:07Z'),
  ('show:private', 'library:3', 'private', 'Personal show with no video', 'file:private-poster', ?1)`, rollupDate)

	// Include large files, artwork even on titles that are not cover candidates,
	// and every way a probe/frame pair can be pending.
	execLibraryRollup(t, db, `
INSERT INTO videos (id, library_id, entry_id, kind, show_id, title, root_entry, file_name, size_bytes, modified_at, added_at,
                    probe_state, frame_state, poster_entry, backdrop_entry)
VALUES
  ('video:m1', 'library:1', 'file:m1', 'movie', NULL, 'M1', 'folder:first', 'M1.mp4', ?2, ?1, '2026-11-13T00:00:06Z', 'pending', 'pending', '', 'file:back'),
  ('video:m2', 'library:1', 'file:m2', 'movie', NULL, 'M2', 'folder:first', 'M2.mp4', 100, ?1, '2026-11-13T00:00:05Z', 'ready', 'failed', 'file:poster2', ''),
  ('video:m3', 'library:1', 'file:m3', 'movie', NULL, 'M3', 'folder:first', 'M3.mp4', 21, ?1, '2026-11-13T00:00:09Z', 'failed', 'ready', '', ''),
  ('video:m4', 'library:1', 'file:m4', 'movie', NULL, 'M4', 'folder:first', 'M4.mp4', 37, ?1, '2026-11-13T00:00:11Z', 'failed', 'none', '', ''),
  ('video:e1', 'library:1', 'file:e1', 'episode', 'show:episodes', 'E1', 'folder:first', 'E1.mp4', ?3, ?1, '2026-11-13T00:00:12Z', 'pending', 'none', 'file:episode-poster', ''),
  ('video:o1', 'library:1', 'file:o1', 'other', NULL, 'O1', 'folder:first', 'O1.mp4', 50, ?1, '2026-11-13T00:00:10Z', 'ready', 'pending', 'file:other-poster', ''),
  ('video:o2', 'library:1', 'file:o2', 'other', NULL, 'O2', 'folder:first', 'O2.mp4', 60, ?1, '2026-11-13T00:00:08Z', 'ready', 'ready', '', ''),
  ('video:o3', 'library:1', 'file:o3', 'other', NULL, 'O3', 'folder:first', 'O3.mp4', 70, ?1, ?1, 'failed', 'none', '', '')`, rollupDate, int64(4<<30), int64(2<<30))
	execLibraryRollup(t, db, `
INSERT INTO progress (user_id, video_id, watched, in_history)
VALUES ('alice', 'video:e1', 1, 0), ('alice', 'video:m3', 0, 1)`)

	admin := accounts.User{ID: "admin", Role: accounts.RoleAdmin, Status: accounts.UserStatusActive}
	alice := accounts.User{ID: "alice", Role: accounts.RoleMember, Status: accounts.UserStatusActive}
	bob := accounts.User{ID: "bob", Role: accounts.RoleMember, Status: accounts.UserStatusActive}
	inactive := alice
	inactive.Status = accounts.UserStatusDisabled
	created := parseTime(rollupDate)
	scanned := parseTime("2026-11-14T09:10:00Z")
	shared := Library{
		ID: "library:1", Name: "Mixed", Kind: LibraryMixed, SpaceID: "space:shared", SpaceKind: accounts.SpaceKindShared,
		CreatedBy: "admin", CreatedAt: created, CanManage: true,
		Folders: []LibraryFolder{
			{EntryID: "folder:first", Name: "Movies", Path: "Media/Movies"},
			{EntryID: "folder:late", Name: "Old", Path: "Media/Old", Missing: true},
		},
		Counts: LibraryCounts{Movies: 4, Shows: 2, Episodes: 1, Others: 3, SizeBytes: (6 << 30) + 338},
		Scan:   ScanStatus{State: "processing", Pending: 3, ScannedAt: &scanned, Error: "one root was missing"},
		Covers: []string{"video:m3", "video:o2", "show:cover", "video:m1"},
	}
	empty := Library{
		ID: "library:2", Name: "Empty", Kind: LibraryOther, SpaceID: "space:shared", SpaceKind: accounts.SpaceKindShared,
		CreatedBy: "admin", CreatedAt: created, CanManage: true, Folders: []LibraryFolder{}, Covers: []string{},
		Scan: ScanStatus{State: "idle"},
	}
	personal := Library{
		ID: "library:3", Name: "Personal", Kind: LibraryShows, SpaceID: "space:alice", SpaceKind: accounts.SpaceKindPrivate,
		OwnerUserID: "alice", CreatedBy: "alice", CreatedAt: created, CanManage: true,
		Folders: []LibraryFolder{{EntryID: "folder:private", Name: "Personal", Path: "Shows/Personal"}},
		Counts:  LibraryCounts{Shows: 1},
		Scan:    ScanStatus{State: "idle"},
		Covers:  []string{"show:private"},
	}
	sharedMember, emptyMember := shared, empty
	sharedMember.CanManage, emptyMember.CanManage = false, false

	expect := func(t *testing.T, actor accounts.User, want []Library) {
		t.Helper()
		got, err := service.ListLibraries(t.Context(), actor)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("ListLibraries(%s) = %+v, %v; want %+v", actor.ID, got, err, want)
		}
	}
	t.Run("visibility, order, totals and artwork", func(t *testing.T) {
		expect(t, admin, []Library{shared, empty})
		expect(t, alice, []Library{sharedMember, emptyMember, personal})
		expect(t, bob, []Library{sharedMember, emptyMember})
		expect(t, inactive, []Library{})
		got, err := service.GetLibrary(t.Context(), alice, personal.ID)
		if err != nil || !reflect.DeepEqual(got, personal) {
			t.Fatalf("GetLibrary() = %+v, %v; want %+v", got, err, personal)
		}
		if _, err := service.GetLibrary(t.Context(), admin, personal.ID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("GetLibrary() allowed another user's private library: %v", err)
		}
	})
	t.Run("pending without a worker", func(t *testing.T) {
		service.processor = nil
		defer func() { service.processor = processor }()
		view := shared
		view.Scan.State = "idle"
		expect(t, admin, []Library{view, empty})
	})
	t.Run("active and queued scans take precedence", func(t *testing.T) {
		service.scanning[shared.ID] = true
		service.queued[personal.ID] = 1
		view, privateView := sharedMember, personal
		view.Scan.State, privateView.Scan.State = "scanning", "scanning"
		expect(t, alice, []Library{view, emptyMember, privateView})
	})
}

func BenchmarkListLibrariesRollup(b *testing.B) {
	for _, tc := range []struct {
		name                        string
		libraries, videosPerLibrary int
		pending                     bool
	}{
		{name: "2x1000/steady", libraries: 2, videosPerLibrary: 1000},
		{name: "2x1000/pending", libraries: 2, videosPerLibrary: 1000, pending: true},
		{name: "1x12000/pending", libraries: 1, videosPerLibrary: 12000, pending: true},
		{name: "5x6000/steady", libraries: 5, videosPerLibrary: 6000},
		{name: "5x6000/pending", libraries: 5, videosPerLibrary: 6000, pending: true},
	} {
		b.Run(tc.name, func(b *testing.B) {
			service := newLibraryRollupService(b, &fakeProcessor{})
			seedLibraryRollup(b, service, tc.libraries, tc.videosPerLibrary, tc.pending)
			ctx := b.Context()
			actor := accounts.User{ID: "admin", Role: accounts.RoleAdmin, Status: accounts.UserStatusActive}
			// The product's real database file and query, with a warm page cache.
			if libraries, err := service.ListLibraries(ctx, actor); err != nil || len(libraries) != tc.libraries {
				b.Fatalf("warm ListLibraries() returned %d libraries: %v", len(libraries), err)
			}
			b.ReportAllocs()
			for b.Loop() {
				if libraries, err := service.ListLibraries(ctx, actor); err != nil || len(libraries) != tc.libraries {
					b.Fatalf("ListLibraries() returned %d libraries: %v", len(libraries), err)
				}
			}
		})
	}
}

func seedLibraryRollup(b *testing.B, service *Service, count, videos int, pending bool) {
	b.Helper()
	ctx := b.Context()
	tx, err := service.store.db.BeginTx(ctx, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	exec := func(statement string, args ...any) {
		if _, err := tx.ExecContext(ctx, statement, args...); err != nil {
			b.Fatal(err)
		}
	}
	insert, err := tx.PrepareContext(ctx, `
INSERT INTO videos (id, library_id, entry_id, kind, show_id, title, root_entry, file_name, size_bytes, modified_at, added_at,
                    probe_state, frame_state, poster_entry)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?10, ?10, ?, ?, ?)`)
	if err != nil {
		b.Fatal(err)
	}
	defer func() { _ = insert.Close() }()
	for i := range count {
		library, folder := fmt.Sprintf("library:%d", i), fmt.Sprintf("folder:synthetic-%d", i)
		exec(`INSERT INTO libraries (id, name, kind, space_id, space_kind, created_by, created_at)
VALUES (?, ?, 'mixed', 'space:shared', 'shared', 'admin', ?)`, library, "Mixed "+library, rollupDate)
		exec(`INSERT INTO library_folders (library_id, entry_id, position, name, path) VALUES (?, ?, 0, ?, ?)`,
			library, folder, "Media", "Media/"+folder)
		var show string
		for n := range videos {
			if n%20 == 0 {
				show = fmt.Sprintf("show:%d-%d", i, n)
				exec(`INSERT INTO shows (id, library_id, key, title, poster_entry, added_at) VALUES (?, ?, ?, ?, ?, ?)`,
					show, library, show, "Synthetic show "+show, "poster:"+show, rollupDate)
			}
			video := fmt.Sprintf("video:%d-%d", i, n)
			size := int64((300 + n*37%1400) << 20)
			kind := TypeMovie
			var showID any
			switch n % 4 {
			case 1, 2:
				kind, showID = TypeEpisode, show
			case 3:
				kind, size = TypeOther, size/16
			default:
				size *= 4
			}
			probe, frame, poster := "ready", "ready", ""
			if n%11 == 0 {
				poster = "poster:" + video
			}
			if n%13 == 0 {
				probe, frame = "failed", "none"
			} else if pending {
				switch n % 5 {
				case 0:
					probe, frame = "pending", "pending"
				case 1:
					probe = "pending"
				case 2:
					frame = "pending"
				}
			}
			if _, err := insert.ExecContext(ctx, video, library, "file:"+video, kind, showID, "Synthetic title "+video,
				folder, video+".mp4", size, rollupDate, probe, frame, poster); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
}
