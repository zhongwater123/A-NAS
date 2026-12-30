package media

import (
	"testing"
	"time"
)

// A scan that read the old file names before a rename must not write them
// over the new ones: the show would lose its ID, and with it its favorite
// (docs/investigations/2026-10-15-media-rename-scan-race.md).
func TestRenameShowKeepsIdentityWhenAnOlderScanIsInFlight(t *testing.T) {
	env := newTestEnv(t, nil)
	env.write(t, env.shared, "影视/繁花 第01集.mkv", "video")
	library := env.library(t, env.admin, env.shared, LibraryMixed, "影视")
	show := env.titles(env.admin)["繁花"].ID
	noErr(t, env.media.SetFavorite(env.ctx, env.admin, show, true))
	read, held, scanned, renamed := make(chan struct{}, 10), make(chan struct{}), make(chan error, 1), make(chan error, 1)
	env.media.files = hooked{Files: env.files, tree: func(string) error { read <- struct{}{}; <-held; return nil }}
	go func() { scanned <- env.media.Scan(env.ctx, env.admin, library.ID) }()
	<-read
	go func() {
		_, err := env.media.RenameShow(env.ctx, env.admin, show, "Blossoms")
		renamed <- err
	}()
	// The rename waits for the scan, on a mutex synctest cannot see. One that
	// did not would be done long before this ends.
	select {
	case err := <-renamed:
		renamed <- err
	case <-time.After(100 * time.Millisecond):
	}
	close(held)
	for _, result := range []chan error{scanned, renamed} {
		if err := <-result; err != nil {
			t.Error(err)
		}
	}
	env.media.background.Wait()
	if got := env.titles(env.admin)["Blossoms"]; got.ID != show || !got.Favorite {
		t.Errorf("titles = %+v, want the show with its favorite", env.titles(env.admin))
	}
}
