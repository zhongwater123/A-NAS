package media

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"
)

// heldProbe reads a file and then waits, once, until the test lets the
// result through.
type heldProbe struct {
	fakeProcessor
	probing, finish chan struct{}
	hold, release   sync.Once
}

func (p *heldProbe) Probe(ctx context.Context, file *os.File) (MediaInfo, error) {
	info, err := p.fakeProcessor.Probe(ctx, file)
	p.hold.Do(func() {
		close(p.probing)
		<-p.finish
	})
	return info, err
}

func (p *heldProbe) letThrough() { p.release.Do(func() { close(p.finish) }) }

func TestAResultForAnOldRevisionDoesNotSettleTheNewOne(t *testing.T) {
	processor := &heldProbe{probing: make(chan struct{}), finish: make(chan struct{})}
	t.Cleanup(processor.letThrough)
	env := newTestEnv(t, processor)
	owner := env.admin
	space := env.private[owner.ID]
	env.write(t, space, "电影/Replaced (2020).mkv", video("matroska,webm", "h264", "aac", 720, 120))
	library := env.library(t, owner, space, LibraryMovies, "电影")
	ctx := withSessions(t, env)
	titles, err := env.media.Titles(ctx, owner, TitleQuery{Category: "movie"})
	if err != nil || titles.Total != 1 {
		t.Fatalf("titles = %+v, %v; want the one video", titles, err)
	}
	id := titles.Items[0].ID

	done := make(chan struct{})
	go func() {
		defer close(done)
		env.media.processPending(ctx)
	}()
	select {
	case <-processor.probing:
	case <-time.After(10 * time.Second):
		t.Fatal("the processor never probed the video")
	}
	// The processor has read the 720p file. Someone replaces it with a
	// 1080p one, and a scan records the new revision before the probe
	// result comes back.
	env.write(t, space, "电影/Replaced (2020).mkv", video("matroska,webm", "h264", "aac", 1080, 120))
	if err := env.media.Scan(ctx, owner, library.ID); err != nil {
		t.Fatal(err)
	}
	processor.letThrough()
	<-done

	row, _, err := env.media.visibleVideo(ctx, owner, id)
	if err != nil {
		t.Fatal(err)
	}
	if row.ProbeState != "pending" || row.FrameState != "pending" {
		t.Fatalf("video after the old probe = %+v; want the new revision still pending", row)
	}
	env.media.processPending(ctx)
	row, _, err = env.media.visibleVideo(ctx, owner, id)
	if err != nil {
		t.Fatal(err)
	}
	if row.ProbeState != "ready" || row.Height != 1080 || row.FrameState != "ready" {
		t.Fatalf("video after the next pass = %+v; want the 1080p file probed", row)
	}
}
