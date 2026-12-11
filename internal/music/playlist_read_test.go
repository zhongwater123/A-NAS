package music

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func TestPlaylistListPreservesOrderedTrackIDsAndEmptyLists(t *testing.T) {
	service := newPlaylistListService(t)
	ctx := context.Background()
	member := accounts.User{ID: "user:member"}
	other := accounts.User{ID: "user:other"}
	const older = "2026-12-08T18:00:00Z"
	const newer = "2026-12-09T18:00:00Z"
	// Equal timestamps use the ID tie-breaker; an empty list still has an
	// array of track IDs, and another member’s playlist stays out.
	for _, entry := range []struct{ id, user, at string }{
		{"c", member.ID, older},
		{"b", member.ID, newer},
		{"a", member.ID, newer},
		{"hidden", other.ID, older},
	} {
		if _, err := service.store.db.ExecContext(ctx, "INSERT INTO playlists (id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)", entry.id, entry.user, entry.id, entry.at, entry.at); err != nil {
			t.Fatal(err)
		}
	}
	quoted := `track:缺失-"quoted"` + "\t"
	expected := []string{"track:first", quoted, "track:first"}
	for pos, id := range slices.Backward(expected) {
		if _, err := service.store.db.ExecContext(ctx, "INSERT INTO playlist_tracks (playlist_id,position,track_id) VALUES(?,?,?)", "a", pos, id); err != nil {
			t.Fatal(err)
		}
	}
	lists, err := service.Playlists(ctx, member)
	if err != nil || len(lists) != 3 {
		t.Fatalf("list: %+v, %v", lists, err)
	}
	if ids := []string{lists[0].ID, lists[1].ID, lists[2].ID}; !slices.Equal(ids, []string{"c", "a", "b"}) {
		t.Fatalf("playlist order %v", ids)
	}
	if lists[0].TrackIDs == nil || len(lists[0].TrackIDs) != 0 || lists[2].TrackIDs == nil || len(lists[2].TrackIDs) != 0 {
		t.Fatalf("empty list must contain []: %+v", lists)
	}
	if !slices.Equal(lists[1].TrackIDs, expected) {
		t.Fatalf("track order/contents: %q", lists[1].TrackIDs)
	}
	none, err := service.Playlists(ctx, accounts.User{ID: "user:absent"})
	if err != nil || none == nil || len(none) != 0 {
		t.Fatalf("expected a non-nil empty list: %+v, %v", none, err)
	}
}

func newPlaylistListService(t testing.TB) *Service {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "music.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return &Service{store: store}
}

func BenchmarkPlaylistList(b *testing.B) {
	variants := []struct {
		name          string
		lists, tracks int
	}{
		{"small", 2, 12}, {"medium", 20, 120}, {"long", 2, 5000},
	}
	for _, v := range variants {
		b.Run(v.name, func(b *testing.B) {
			service := newPlaylistListService(b)
			ctx := context.Background()
			member := accounts.User{ID: "user:member"}
			const stamp = "2026-12-09T18:00:00Z"
			tx, err := service.store.db.Begin()
			if err != nil {
				b.Fatal(err)
			}
			defer tx.Rollback()
			for i := 0; i <= v.lists; i++ {
				id := fmt.Sprintf("list:%04d", i)
				if _, err := tx.Exec("INSERT INTO playlists(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)", id, member.ID, "试听歌单", stamp, stamp); err != nil {
					b.Fatal(err)
				}
				if i == v.lists {
					continue
				} // One empty playlist.
				for pos := range v.tracks {
					if _, err := tx.Exec("INSERT INTO playlist_tracks(playlist_id,position,track_id) VALUES(?,?,?)", id, pos, fmt.Sprintf("track:missing-%04d-中文-%q", pos/2, "tag")); err != nil {
						b.Fatal(err)
					}
				}
			}
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			for b.Loop() {
				if _, err := service.Playlists(ctx, member); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
