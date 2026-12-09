package music

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func newScopeStore(t testing.TB) *Store {
	t.Helper()
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "music.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func scopeTrack(id, space, dir, state string) row {
	return row{ID: id, SpaceID: space, Dir: dir, Name: id + ".mp3", DurationState: state, ModifiedAt: time.Unix(0, 0), AddedAt: time.Unix(0, 0)}
}

func TestMusicScopeListsCountsAndMeasuresOnlyMatchingFolders(t *testing.T) {
	ctx := t.Context()
	store := newScopeStore(t)
	if err := store.write(ctx, []row{
		scopeTrack("direct", "private", "Music", "pending"),
		scopeTrack("child", "private", "Music/唱片", "pending"),
		scopeTrack("grandchild", "private", "Music/唱片/CD1", "done"),
		scopeTrack("dot-prefix", "private", "Music.old", "pending"),
		scopeTrack("dash-prefix", "private", "Music-old/CD", "pending"),
		scopeTrack("range-end", "private", "Music0", "pending"),
		scopeTrack("case-difference", "private", "music", "pending"),
		scopeTrack("literal-wildcards", "private", "收藏_%/唱片", "done"),
		scopeTrack("similar-to-wildcard", "private", "收藏_a/唱片", "pending"),
		scopeTrack("shared-root", "shared", "", "pending"),
		scopeTrack("shared-folder", "shared", "Music", "pending"),
		scopeTrack("other-space", "other", "Music", "pending"),
	}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name          string
		scopes        []scope
		want, pending []string
	}{
		{"none", nil, nil, nil},
		{"one subtree", []scope{{SpaceID: "private", Path: "Music"}}, []string{"child", "direct", "grandchild"}, []string{"direct", "child"}},
		{"multiple scopes, including a root", []scope{{SpaceID: "private", Path: "Music"}, {SpaceID: "private", Path: "收藏_%"}, {SpaceID: "shared"}}, []string{"child", "direct", "grandchild", "literal-wildcards", "shared-folder", "shared-root"}, []string{"direct", "child", "shared-root", "shared-folder"}},
		{"overlap does not duplicate", []scope{{SpaceID: "private", Path: "Music"}, {SpaceID: "private", Path: "Music/唱片"}}, []string{"child", "direct", "grandchild"}, []string{"direct", "child"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := store.rowsIn(ctx, tc.scopes)
			if err != nil {
				t.Fatal(err)
			}
			var ids []string
			for _, track := range got {
				ids = append(ids, track.ID)
			}
			slices.Sort(ids)
			if !slices.Equal(ids, tc.want) {
				t.Errorf("list = %v, want %v", ids, tc.want)
			}
			if count, err := store.countIn(ctx, tc.scopes); err != nil || count != len(tc.want) {
				t.Errorf("count = %d, %v; want %d", count, err, len(tc.want))
			}
			pending, err := store.pendingIn(ctx, tc.scopes)
			if err != nil {
				t.Fatal(err)
			}
			ids = nil
			for _, track := range pending {
				ids = append(ids, track.ID)
			}
			if !slices.Equal(ids, tc.pending) {
				t.Errorf("measure = %v, want %v", ids, tc.pending)
			}
		})
	}
}

func BenchmarkMusicFolderScope(b *testing.B) {
	ctx := b.Context()
	store := newScopeStore(b)
	// 100,000 synthetic tracks across 1,000 folders in the same space,
	// plus 100 in one nested folder. Only 1% have a duration to measure.
	if _, err := store.db.ExecContext(ctx, `
WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 100100)
INSERT INTO tracks (`+trackColumns+`)
SELECT printf('track-%d', n), 'private',
   CASE WHEN n > 100000 THEN 'Library/0000/albums' ELSE printf('Library/%04d', (n-1)/100) END,
   'song.mp3', 1234, '2026-01-01T00:00:00Z', 'mp3', '', 'song', '', '', '', '', 0, 0, 0, 0,
   CASE WHEN n % 100 = 1 THEN 'pending' ELSE 'done' END,
   '', 0, '', '', '2026-01-01T00:00:00Z', 0, 0
FROM ids`); err != nil {
		b.Fatal(err)
	}
	for _, trial := range []struct {
		name   string
		scopes []scope
	}{
		{"small", []scope{{SpaceID: "private", Path: "Library/0000"}}},
		{"allNested", []scope{{SpaceID: "private", Path: "Library"}}},
		{"wholeSpace", []scope{{SpaceID: "private"}}},
		{"threeFolders", []scope{{SpaceID: "private", Path: "Library/0000"}, {SpaceID: "private", Path: "Library/0250"}, {SpaceID: "private", Path: "Library/0500"}}},
	} {
		if trial.name == "small" || trial.name == "threeFolders" {
			b.Run(trial.name+"/list", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if _, err := store.rowsIn(ctx, trial.scopes); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
		b.Run(trial.name+"/count", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := store.countIn(ctx, trial.scopes); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(trial.name+"/pending", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := store.pendingIn(ctx, trial.scopes); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
