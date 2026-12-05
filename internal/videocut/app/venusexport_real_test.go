package app_test

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// realVideo makes a ten-second H.264 test picture of size (width x height)
// with FFmpeg.
func realVideo(t *testing.T, tools ffmpegworker.Tools, dir, name, size string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	args := strings.Fields("-nostdin -loglevel error -f lavfi -i testsrc2=size=" + size + ":rate=30:duration=10 -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
	if output, err := exec.Command(tools.FFmpeg, append(args, path)...).CombinedOutput(); err != nil {
		t.Fatalf("making %s: %v: %s", name, err, output)
	}
	return path
}

// TestRealFFmpegExportsAVenusFilm exports a Venus film with FFmpeg when it
// is installed (#886): from a landscape and a portrait video, one shot slowed
// a hundred times (no upper bound, PRD 3.1), the shots of the other
// orientation cropped, as a landscape film and then a portrait one. Each
// export is exported only once FFprobe finds it the size of its aspect, at
// 30 frames a second, as long as the timeline, with sound (checkFilm).
func TestRealFFmpegExportsAVenusFilm(t *testing.T) {
	tools, ok := ffmpegworker.LocalTools()
	if !ok {
		t.Skip("FFmpeg is not installed")
	}
	e := newExportEnv(t)
	project := e.ready("k1")
	dir := t.TempDir()
	wide, tall := realVideo(t, tools, dir, "wide.mp4", "1920x1080"), realVideo(t, tools, dir, "tall.mp4", "1080x1920")
	e.lib.mu.Lock()
	e.lib.paths = map[string]string{"asset:k1:k1-a.mov": wide, "asset:k1:k1-b.mov": tall}
	e.lib.mu.Unlock()
	e.store.SetEditing(ffmpegworker.Local{Tools: tools})
	for i, aspect := range []string{domain.VenusLandscape, domain.VenusPortrait} {
		e.store.Exec(t, "UPDATE venus_projects SET settings_json = json_set(settings_json, '$.aspect', ?) WHERE id = ?", aspect, project.ID)
		timeline := e.timeline(project.ID)
		for n := range timeline.Shots {
			shot := &timeline.Shots[n]
			portrait := shot.AssetID == "asset:k1:k1-b.mov"
			shot.Fitted = portrait != (aspect == domain.VenusPortrait)
		}
		timeline.Shots[0].Speed = 0.01
		e.keepTimeline(project.ID, timeline)
		e.export(project.ID, "real-"+aspect)
		e.store.ExportOnce(t.Context())
		got := e.project("user:alice", project.ID)
		if got.State != domain.VenusExported || got.Film == nil || got.Film.Size == nil || *got.Film.Size < 10000 {
			t.Fatalf("%s: %s %+v %+v", aspect, got.State, got.ExportFailure, got.Film)
		}
		t.Logf("export %d (%s): %d bytes, %.3f seconds, %d shots", i+1, aspect, *got.Film.Size, got.Film.Duration, len(timeline.Shots))
	}
}
