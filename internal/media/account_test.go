package media

import (
	"maps"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// A deleted account's media goes (docs/specs/account-enable-and-delete.md):
// the libraries of its personal space with their videos and what the cache
// keeps of them, and what it watched, marked and collected. A shared library
// stays, and so does what everyone else watched in it.
func TestRemovingADeletedAccountForgetsItsMedia(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.alices, "影视/家庭/VID_20240501_123456.mp4", "video")
	env.write(t, env.shared, "影视/家庭/VID_20080808_200000.mp4", "video")
	env.library(t, env.alice, env.alices, LibraryMixed, "影视")
	env.library(t, env.admin, env.shared, LibraryMixed, "影视")
	titles := env.titles(env.alice)
	personal, shared := titles["VID_20240501_123456"].ID, titles["VID_20080808_200000"].ID
	personalCache, sharedCache := env.cache(t, personal), env.cache(t, shared)
	for _, user := range []accounts.User{env.alice, env.admin} {
		must(env.media.SaveProgress(env.ctx, user, shared, 600, 0))
		must(env.media.CreateCollection(env.ctx, user, "周末", []string{shared}))
		noErr(t, env.media.SetFavorite(env.ctx, user, shared, true))
	}

	// Deleting an account may run this twice.
	for range 2 {
		noErr(t, env.media.RemoveAccount(env.ctx, env.alice.ID, env.alices.ID))
	}
	want := map[string]int{"libraries": 1, "library_folders": 1, "videos": 1, "progress": 1, "favorites": 1, "collections": 1, "collection_members": 1}
	left := map[string]int{}
	for table := range want {
		left[table] = count(env.media, "SELECT COUNT(*) FROM "+table)
	}
	if !maps.Equal(left, want) {
		t.Errorf("rows left = %v, want the shared library and the administrator's: %v", left, want)
	}
	kept := env.titles(env.admin)["VID_20080808_200000"]
	if kept.ID != shared || !kept.Favorite || kept.Progress == nil || kept.Progress.Position != 600 {
		t.Errorf("the administrator's video = %+v", kept)
	}
	wantFiles(t, "of the personal video", false, personalCache...)
	wantFiles(t, "of the shared video", true, sharedCache...)
}
