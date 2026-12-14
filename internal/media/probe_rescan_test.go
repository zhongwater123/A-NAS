package media

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

type missingOnceOnOpen struct {
	Files
	entryID string
	missed  bool
}

func (f *missingOnceOnOpen) OpenContent(ctx context.Context, actor accounts.User, entryID string) (files.Content, error) {
	if entryID == f.entryID && !f.missed {
		f.missed = true
		return files.Content{}, files.ErrNotFound
	}
	return f.Files.OpenContent(ctx, actor, entryID)
}

func TestScanRetriesTheProbeOfAnUnchangedVideoThatCanBeFoundAgain(t *testing.T) {
	env := newTestEnv(t, &fakeProcessor{})
	owner := env.admin
	space := env.private[owner.ID]
	env.write(t, space, "电影/Recovered (2020).mkv", video("matroska,webm", "h264", "aac", 1080, 120))
	env.write(t, space, "电影/Damaged (2020).mkv", "not a readable video")
	library := env.library(t, owner, space, LibraryMovies, "电影")
	ctx := withSessions(t, env)

	titles, err := env.media.Titles(ctx, owner, TitleQuery{Category: "movie"})
	if err != nil || titles.Total != 2 {
		t.Fatalf("titles = %+v, %v; want both files catalogued", titles, err)
	}
	byTitle := titlesOf(titles)
	id, damagedID := byTitle["Recovered"].ID, byTitle["Damaged"].ID
	read := func(id string) *videoRow {
		t.Helper()
		row, _, err := env.media.visibleVideo(ctx, owner, id)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	before := read(id)
	outage := &missingOnceOnOpen{Files: env.files, entryID: before.EntryID}
	env.media.files = outage
	env.media.processPending(ctx)
	row := read(id)
	if !outage.missed || row.ProbeState != "failed" || row.ProbeError != "missing" || row.FrameState != "failed" {
		t.Fatalf("first probe = %+v; want the temporary missing error recorded", row)
	}
	damaged := read(damagedID)
	if damaged.ProbeState != "failed" || damaged.ProbeError != ErrUnreadable.Error() {
		t.Fatalf("damaged video's probe = %+v; want an ordinary probe failure", damaged)
	}

	// A browser without Matroska support can only try the original until
	// probing succeeds. Keep a position saved from playing the original.
	play, err := env.media.Playback(ctx, owner, id, Capabilities{}, -1, "")
	if err != nil || play.Mode != ModeDirect || !slices.Equal(play.Qualities, []string{QualityOriginal}) {
		t.Fatalf("playback before recovery = %+v, %v; want original only", play, err)
	}
	if _, err := env.media.SaveProgress(ctx, owner, id, 42, 120); err != nil {
		t.Fatal(err)
	}
	// The ordinary scan sees the same entry, not a new file or an admin
	// command that deliberately retries every failed probe.
	if err := env.media.Scan(ctx, owner, library.ID); err != nil {
		t.Fatal(err)
	}
	pending, err := env.media.pendingVideos(ctx, library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 1 || pending[0].id != id {
		t.Errorf("pending after scan = %+v; want only the previously missing video", pending)
	}
	env.media.processPending(ctx)
	play, err = env.media.Playback(ctx, owner, id, Capabilities{}, -1, "")
	if err != nil || play.Mode != ModeRemux || play.Mime == "" || len(play.Qualities) <= 1 {
		t.Fatalf("playback after recovery = %+v, %v; want the compatible remux plan", play, err)
	}
	row = read(id)
	if row.EntryID != before.EntryID || row.Size != before.Size || !row.Modified.Equal(before.Modified) ||
		row.RootEntry != before.RootEntry || row.Folder != before.Folder || row.FileName != before.FileName ||
		row.ProbeState != "ready" || row.ProbeError != "" || row.FrameState != "ready" {
		t.Fatalf("recovered video = %+v; want the same entry and revision with a probe and frame", row)
	}
	detail, err := env.media.Video(ctx, owner, id)
	if err != nil || detail.ID != id || detail.Progress == nil || detail.Progress.Position != 42 {
		t.Fatalf("video after recovery = %+v, %v; want the same video and progress", detail, err)
	}
	if _, err := env.media.Playback(ctx, env.bob, id, Capabilities{}, -1, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("playback as a different member = %v; want the private video hidden", err)
	}
	if err := env.media.Scan(ctx, owner, library.ID); err != nil {
		t.Fatal(err)
	}
	if pending, err := env.media.pendingVideos(ctx, library.ID); err != nil || len(pending) != 0 {
		t.Fatalf("another unchanged scan requeued ready or damaged videos: %+v, %v", pending, err)
	}
}
