package media

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func folderBrowseFixture(t testing.TB) (*Service, accounts.User) {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "media.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service, err := NewService(store, Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	return service, accounts.User{ID: "member", Status: accounts.UserStatusActive}
}

func addBrowseLibrary(t testing.TB, s *Service, id, kind string) {
	t.Helper()
	if _, err := s.store.db.ExecContext(context.Background(), `INSERT INTO libraries
		(id,name,kind,space_id,space_kind,owner_user_id,created_by,created_at)
		VALUES (?,?,'mixed','space',?,'owner','owner','2026-01-01')`, id, id, kind); err != nil {
		t.Fatal(err)
	}
}

func addBrowseRoot(t testing.TB, s *Service, library, root string, position int, missing bool) {
	t.Helper()
	if _, err := s.store.db.ExecContext(context.Background(), `INSERT INTO library_folders
		(library_id,entry_id,position,name,path,missing) VALUES (?,?,?,?,?,?)`, library, root, position, root, root, missing); err != nil {
		t.Fatal(err)
	}
}

const browseInsertVideo = `INSERT INTO videos
	(id,library_id,entry_id,kind,title,root_entry,folder,file_name,size_bytes,modified_at,added_at,poster_entry,thumb_entry,backdrop_entry,frame_state)
	VALUES (?,?,?,'movie',?,?,?, ?,10,'2026-01-01T00:00:00Z',?,?,?,?,?)`

func TestFolderBrowsePreservesCountsCoversAndScope(t *testing.T) {
	s, member := folderBrowseFixture(t)
	ctx := context.Background()
	addBrowseLibrary(t, s, "shared", "shared")
	addBrowseLibrary(t, s, "private", "private")
	addBrowseRoot(t, s, "shared", "films", 0, false)
	addBrowseRoot(t, s, "shared", "empty", 1, true)
	addBrowseRoot(t, s, "shared", "other", 2, false)
	addBrowseRoot(t, s, "private", "hidden", 0, false)

	for _, v := range []struct{ id, library, root, folder, filename, added, poster, thumb, backdrop, state string }{
		{"direct", "shared", "films", "", "Z.mp4", "2026-01-05", "", "", "", "ready"},
		{"direct-first", "shared", "films", "", "A.mp4", "2026-01-03", "", "", "", "none"},
		{"old", "shared", "films", "A", "old.mp4", "2026-01-02", "", "thumb", "", "none"},
		{"new", "shared", "films", "A/深层", "new.mp4", "2026-01-04", "", "", "backdrop", "none"},
		{"poster-only", "shared", "films", "A", "poster.mp4", "2026-01-06", "poster", "", "", "none"},
		{"sibling", "shared", "films", "AB", "ab.mp4", "2026-01-01", "", "", "", "none"},
		{"unrelated", "shared", "other", "A", "other.mp4", "2026-01-08", "", "thumb", "", "none"},
		{"private-only", "private", "hidden", "A", "private.mp4", "2026-01-10", "", "thumb", "", "none"},
	} {
		if _, err := s.store.db.ExecContext(ctx, browseInsertVideo, v.id, v.library, v.id, v.id, v.root, v.folder, v.filename, v.added+"T00:00:00Z", v.poster, v.thumb, v.backdrop, v.state); err != nil {
			t.Fatal(err)
		}
	}
	roots, err := s.FolderRoots(ctx, member)
	if err != nil || len(roots) != 3 || roots[0].EntryID != "films" || roots[0].Videos != 6 || roots[0].Cover != "direct" ||
		roots[1].EntryID != "empty" || !roots[1].Missing || roots[1].Videos != 0 || roots[1].Cover != "" ||
		roots[2].EntryID != "other" || roots[2].Videos != 1 || roots[2].Cover != "unrelated" {
		t.Fatalf("roots = %+v, %v", roots, err)
	}
	list, err := s.Folder(ctx, member, "films", "")
	wantFolders := []Folder{{Name: "A", Path: "A", Videos: 3, Cover: "new"}, {Name: "AB", Path: "AB", Videos: 1}}
	if err != nil || list.Root != roots[0] || !reflect.DeepEqual(list.Folders, wantFolders) ||
		len(list.Videos) != 2 || list.Videos[0].ID != "direct-first" || list.Videos[1].ID != "direct" {
		t.Fatalf("root listing = %+v, %v", list, err)
	}
	list, err = s.Folder(ctx, member, "films", "/A/")
	if err != nil || list.Path != "A" || list.Root != roots[0] ||
		!reflect.DeepEqual(list.Folders, []Folder{{Name: "深层", Path: "A/深层", Videos: 1, Cover: "new"}}) ||
		len(list.Videos) != 2 || list.Videos[0].ID != "old" || list.Videos[1].ID != "poster-only" {
		t.Fatalf("nested listing = %+v, %v", list, err)
	}
	list, err = s.Folder(ctx, member, "empty", "")
	if err != nil || list.Root != roots[1] || list.Folders == nil || len(list.Folders) != 0 || list.Videos == nil || len(list.Videos) != 0 {
		t.Fatalf("empty root listing = %+v, %v", list, err)
	}
	if _, err := s.Folder(ctx, member, "films", "not-found"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown folder: %v", err)
	}
	if _, err := s.Folder(ctx, member, "hidden", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("invisible root: %v", err)
	}
}

func BenchmarkFolderBrowse(b *testing.B) {
	for _, cfg := range []struct{ roots, subfolders, perFolder int }{{1, 2, 5}, {8, 80, 8}} {
		b.Run(fmt.Sprintf("%d-roots/%d-subfolders/%d-videos", cfg.roots, cfg.subfolders, cfg.subfolders*cfg.perFolder), func(b *testing.B) {
			s, member := folderBrowseFixture(b)
			ctx := context.Background()
			addBrowseLibrary(b, s, "shared", "shared")
			for i := range cfg.roots {
				addBrowseRoot(b, s, "shared", fmt.Sprint(i), i, false)
			}
			tx, err := s.store.db.BeginTx(ctx, nil)
			if err != nil {
				b.Fatal(err)
			}
			defer tx.Rollback()
			stmt, err := tx.PrepareContext(ctx, browseInsertVideo)
			if err != nil {
				b.Fatal(err)
			}
			defer func() { _ = stmt.Close() }()
			for i := range cfg.subfolders {
				for j := range cfg.perFolder {
					id := fmt.Sprintf("%d-%d", i, j)
					if _, err := stmt.ExecContext(ctx, id, "shared", id, id, fmt.Sprint(i%cfg.roots), fmt.Sprintf("Folder-%03d/nested", i), id+".mp4", "2026-01-02T00:00:00Z", "", "thumb", "", "none"); err != nil {
						b.Fatal(err)
					}
				}
			}
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			for b.Loop() {
				list, err := s.Folder(ctx, member, "0", "")
				if err != nil || len(list.Folders) != cfg.subfolders/cfg.roots {
					b.Fatalf("folders=%d error=%v", len(list.Folders), err)
				}
			}
		})
	}
}
