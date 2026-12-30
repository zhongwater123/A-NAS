package music

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

type playlistTestSpaces func(context.Context, accounts.User) ([]accounts.Space, error)

func (f playlistTestSpaces) ListSpaces(ctx context.Context, actor accounts.User) ([]accounts.Space, error) {
	return f(ctx, actor)
}

func newPlaylistTestService(t testing.TB, spaces Spaces) *Service {
	t.Helper()
	dir := t.TempDir()
	store, err := OpenSQLite(filepath.Join(dir, "music.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	s := New(store, filepath.Join(dir, "covers"), nil, spaces, Options{})
	t.Cleanup(s.Close)
	return s
}

func TestConcurrentPlaylistAddsCheckThePositionAndLimitTogether(t *testing.T) {
	for _, initial := range []int{0, maxPlaylistTracks - 1} {
		t.Run(fmt.Sprintf("starting with %d tracks", initial), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			ready := make(chan struct{}, 2)
			release := make(chan struct{})
			openGate := sync.OnceFunc(func() { close(release) })
			defer openGate()
			s := newPlaylistTestService(t, playlistTestSpaces(func(ctx context.Context, _ accounts.User) ([]accounts.Space, error) {
				ready <- struct{}{}
				select {
				case <-release:
					return []accounts.Space{{ID: "synthetic-space", Kind: accounts.SpaceKindShared}}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}))
			tx, err := s.store.db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			for _, trackID := range []string{"a", "b"} {
				if err := s.store.upsert(ctx, tx, row{ID: trackID, SpaceID: "synthetic-space", Name: trackID + ".mp3", DurationState: "done"}); err != nil {
					t.Fatal(err)
				}
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			seed := slices.Repeat([]string{"historical"}, initial)
			actor := accounts.User{ID: "synthetic-owner"}
			p, err := s.CreatePlaylist(ctx, actor, "Concurrent append", seed)
			if err != nil {
				t.Fatal(err)
			}
			results := make(chan error, 2)
			for _, trackID := range []string{"a", "b"} {
				go func() {
					_, err := s.AddToPlaylist(ctx, actor, p.ID, []string{trackID})
					results <- err
				}()
			}
			for range 2 {
				select {
				case <-ready:
				case <-ctx.Done():
					t.Fatal("both additions must reach the library check before either appends")
				}
			}
			openGate()
			want := min(2, maxPlaylistTracks-initial)
			success, atLimit := 0, 0
			for range 2 {
				switch err := <-results; {
				case err == nil:
					success++
				case errors.Is(err, ErrInvalid):
					atLimit++
				default:
					t.Errorf("append failed with %v, want a success or the playlist limit", err)
				}
			}
			if success != want || atLimit != 2-want {
				t.Fatalf("success=%d invalid=%d, want %d and %d", success, atLimit, want, 2-want)
			}
			got, err := readPlaylist(ctx, s.store.db, actor, p.ID)
			if err != nil || len(got.TrackIDs) != initial+want || !slices.Equal(got.TrackIDs[:initial], seed) {
				t.Fatalf("got %d tracks, err=%v; want %d tracks with the previous order", len(got.TrackIDs), err, initial+want)
			}
			tail := got.TrackIDs[initial:]
			slices.Sort(tail)
			if (want == 2 && !slices.Equal(tail, []string{"a", "b"})) ||
				(want == 1 && tail[0] != "a" && tail[0] != "b") {
				t.Fatalf("unexpected appended tracks %v", tail)
			}
			if initial+want == maxPlaylistTracks {
				if _, err := s.AddToPlaylist(ctx, actor, p.ID, []string{"missing-song"}); !errors.Is(err, ErrInvalid) {
					t.Fatalf("adding to a full playlist returned %v; want the capacity error", err)
				}
			}
		})
	}
}

func BenchmarkSavePlaylistTracks(b *testing.B) {
	for _, size := range []int{8, 500, maxPlaylistTracks} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			s := newPlaylistTestService(b, nil)
			actor := accounts.User{ID: "synthetic-owner"}
			ids := make([]string, size)
			for i := range ids {
				ids[i] = fmt.Sprintf("track:%04d", i%43)
			}
			p, err := s.CreatePlaylist(b.Context(), actor, "Library", ids)
			if err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			for b.Loop() {
				p, err = s.UpdatePlaylist(b.Context(), actor, p.ID, PlaylistChange{TrackIDs: &ids, UpdatedAt: &p.UpdatedAt})
				if err != nil || !slices.Equal(p.TrackIDs, ids) {
					b.Fatalf("got %d tracks, err=%v", len(p.TrackIDs), err)
				}
			}
		})
	}
}

func TestPlaylistSaveKeepsThePreviousListIfALaterBatchFails(t *testing.T) {
	s := newPlaylistTestService(t, nil)
	ctx := t.Context()
	actor := accounts.User{ID: "synthetic-owner"}
	old := []string{"old:first", "old:second", "old:first"}
	p, err := s.CreatePlaylist(ctx, actor, "Keep this", old)
	if err != nil {
		t.Fatal(err)
	}
	// Force a SQLite write error after one or more successful insert batches.
	if _, err := s.store.db.ExecContext(ctx, `
CREATE TRIGGER reject_fixture_track BEFORE INSERT ON playlist_tracks
WHEN NEW.track_id = 'synthetic:reject' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`); err != nil {
		t.Fatal(err)
	}
	replacement := slices.Repeat([]string{"new:repeat"}, 501)
	replacement[500] = "synthetic:reject"
	name := "Do not keep this"
	if _, err := s.UpdatePlaylist(ctx, actor, p.ID, PlaylistChange{Name: &name, TrackIDs: &replacement, UpdatedAt: &p.UpdatedAt}); err == nil {
		t.Fatal("expected the rejected insert to fail the save")
	}
	saved, err := readPlaylist(ctx, s.store.db, actor, p.ID)
	if err != nil || saved.Name != p.Name || !slices.Equal(saved.TrackIDs, old) || !saved.UpdatedAt.Equal(p.UpdatedAt) {
		t.Fatalf("partially saved playlist = %+v, err=%v", saved, err)
	}
}

func seedPlaylistLibrary(t testing.TB, s *Service, spaceID, dir string, count int) []string {
	t.Helper()
	ctx := t.Context()
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	ids := make([]string, count)
	for i := range ids {
		id := fmt.Sprintf("%s:%s:%04d", spaceID, dir, i)
		ids[i] = id
		if err := s.store.upsert(ctx, tx, row{ID: id, SpaceID: spaceID, Dir: dir, Name: id + ".mp3", DurationState: "done"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return ids
}

func TestPlaylistAppendKeepsScopeAndChecksTheWholeBatch(t *testing.T) {
	s := newPlaylistTestService(t, playlistTestSpaces(func(context.Context, accounts.User) ([]accounts.Space, error) {
		return []accounts.Space{
			{ID: "shared-folder", Kind: accounts.SpaceKindShared},
			{ID: "viewed-private", Kind: accounts.SpaceKindPrivate, Viewing: &accounts.ViewingAccess{}},
		}, nil
	}))
	ctx := t.Context()
	actor := accounts.User{ID: "synthetic-owner"}
	within := seedPlaylistLibrary(t, s, "shared-folder", "Music/Live", 520)
	neighbor := seedPlaylistLibrary(t, s, "shared-folder", "Music-static", 1)[0]
	viewed := seedPlaylistLibrary(t, s, "viewed-private", "Music", 1)[0]
	for _, sql := range []string{
		"INSERT INTO settings(user_id, custom_sources) VALUES('synthetic-owner',1)",
		"INSERT INTO sources(user_id, position, space_id, folder_id, path) VALUES('synthetic-owner',0,'shared-folder','fixture','Music')",
		"INSERT INTO sources(user_id, position, space_id, folder_id, path) VALUES('synthetic-owner',1,'viewed-private','fixture','Music')",
	} {
		if _, err := s.store.db.ExecContext(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	p, err := s.CreatePlaylist(ctx, actor, "Scopes", []string{"existing-track"})
	if err != nil {
		t.Fatal(err)
	}
	for _, blocked := range []string{neighbor, viewed, "missing-track"} {
		input := append(slices.Clone(within), blocked)
		if _, err := s.AddToPlaylist(ctx, actor, p.ID, input); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unexpected result for out-of-scope track: %v", err)
		}
		after, err := readPlaylist(ctx, s.store.db, actor, p.ID)
		if err != nil || !slices.Equal(after.TrackIDs, p.TrackIDs) || !after.UpdatedAt.Equal(p.UpdatedAt) {
			t.Fatalf("partially appended playlist: tracks=%d, err=%v", len(after.TrackIDs), err)
		}
	}
	input := append(slices.Clone(within), within[0], within[300], within[0])
	got, err := s.AddToPlaylist(ctx, actor, p.ID, input)
	if err != nil || !slices.Equal(got.TrackIDs, append(slices.Clone(p.TrackIDs), input...)) {
		t.Fatalf("append changed order or lost a repeated track: tracks=%d, err=%v", len(got.TrackIDs), err)
	}
}

func BenchmarkAppendTracksToPlaylist(b *testing.B) {
	for _, n := range []int{1, 50, 500} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			s := newPlaylistTestService(b, playlistTestSpaces(func(context.Context, accounts.User) ([]accounts.Space, error) {
				return []accounts.Space{{ID: "shared", Kind: accounts.SpaceKindShared}}, nil
			}))
			ids := seedPlaylistLibrary(b, s, "shared", "Music", n)
			actor := accounts.User{ID: "synthetic-owner"}
			p, err := s.CreatePlaylist(b.Context(), actor, "Library", nil)
			if err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			for b.Loop() {
				result, err := s.AddToPlaylist(b.Context(), actor, p.ID, ids)
				if err != nil || !slices.Equal(result.TrackIDs, ids) {
					b.Fatalf("appended %d tracks, err=%v", len(result.TrackIDs), err)
				}
				b.StopTimer()
				empty := []string{}
				if _, err := s.UpdatePlaylist(b.Context(), actor, p.ID, PlaylistChange{TrackIDs: &empty, UpdatedAt: &result.UpdatedAt}); err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
			}
		})
	}
}
