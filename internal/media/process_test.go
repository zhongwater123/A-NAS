package media

import (
	"io"
	"maps"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Videos are read once in the background, a frame a tenth into them. What
// may pass (no worker, no volume) leaves them waiting; a file that cannot be
// read is not tried again until it changes or the administrator asks, but
// one that was missing for a moment is, by the next ordinary scan.
func TestVideosAreReadOnceAndAgainWhenThatMayHelp(t *testing.T) {
	processor := &fakeProcessor{}
	env := newTestEnv(t, processor)
	env.write(t, env.shared, "电影/Heat (1995).mkv", `{"duration":1200,"video":{"width":3840,"height":1600,"hdr":"HDR10"}}`)
	env.write(t, env.shared, "电影/Up (2009).mkv", video("matroska,webm", "h264", "aac", 1080, 12000))
	env.write(t, env.shared, "电影/Broken (2020).mkv", "not a video")
	env.write(t, env.shared, "电影/Sound (2020).mkv", `{"container":"ogg","duration":5}`)
	library := env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	up := env.entry(t, env.shared, "电影/Up (2009).mkv")
	check := func(when string, want map[string]string) {
		t.Helper()
		got := map[string]string{}
		for _, video := range must(env.media.loadCatalog(env.ctx, env.admin)).order {
			got[video.Title] = video.ProbeState + " " + video.FrameState
			if video.ProbeState == "failed" {
				got[video.Title] += " " + video.ProbeError
			}
		}
		if !maps.Equal(got, want) {
			t.Errorf("%s: %v\nwant %v", when, got, want)
		}
	}
	waiting := map[string]string{"Heat": "pending pending", "Up": "pending pending", "Broken": "pending pending", "Sound": "pending pending"}

	processor.err = ErrUnavailable
	env.media.processPending(env.ctx)
	check("without the worker", waiting)
	processor.err = nil
	env.media.files = hooked{Files: env.files, open: func(string) error { return files.ErrVolumeUnavailable }}
	env.media.processPending(env.ctx)
	check("without the volume", waiting)
	env.media.files = hooked{Files: env.files, open: func(entryID string) error {
		if entryID == up {
			return files.ErrNotFound
		}
		return nil
	}}
	env.media.processPending(env.ctx)
	read := map[string]string{"Heat": "ready ready", "Up": "failed failed missing", "Broken": "failed failed " + ErrUnreadable.Error(), "Sound": "ready none"}
	check("with one file missing", read)
	env.media.files = env.files
	env.scan(t, library)
	read["Up"] = "pending pending"
	check("after an ordinary scan", read)
	env.media.processPending(env.ctx)
	read["Up"] = "ready ready"
	check("after reading it", read)

	titles := env.titles(env.bob)
	if heat := must(env.media.loadCatalog(env.ctx, env.bob)).videos[titles["Heat"].ID]; heat.Duration != 1200 ||
		heat.Width != 3840 || heat.Height != 1600 || heat.HDR != "HDR10" {
		t.Errorf("stored of the film read = %+v", heat)
	}
	for title, want := range map[string]string{"Heat": "frame at 120, 640 wide", "Up": "frame at 600, 640 wide"} {
		image := must(env.media.Artwork(env.ctx, env.bob, titles[title].ID, "thumb"))
		if got := string(must(io.ReadAll(image.File))); got != want {
			t.Errorf("%s: %s, want %s", title, got, want)
		}
		_ = image.File.Close()
	}

	_, err := env.media.Rescan(env.ctx, env.bob, library.ID)
	wantErr(t, "a member asks for a rescan", err, ErrForbidden)
	env.media.background.Wait()
	check("after a refused rescan", read)
	must(env.media.Rescan(env.ctx, env.admin, library.ID))
	env.media.background.Wait()
	read["Broken"] = "pending pending"
	check("after the administrator's rescan", read)
}
