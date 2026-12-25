package photos

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
)

// Several videos of the montage center's analysis are under way at once
// (docs/architecture/photo-ai.md#任务与调度): Options.MontageLanes lanes each
// take one chunk of windows, one video's cards or one card's quality after
// another, so FFmpeg takes the frames of some videos while the AI Worker
// encodes those of another. The Workers still answer one call of the
// analysis at a time (turns). With one lane, rounds do it all in turn.

// lanePoll is how often a lane with nothing to do looks for work a grant
// added while the others are still busy.
const lanePoll = time.Second

// laneThreads decode the frames of one lane beside another (lanesFrames).
const laneThreads = 2

// lanesFrames takes the frames of the analysis while lanes run: under the
// priority with room for a second video, and with fewer threads each. More
// of them would hold up the device's other work, whose pressure stops the
// analysis. A machine of one lane takes them as ever.
type lanesFrames struct{ FrameTaker }

func (l lanesFrames) Frames(ctx context.Context, file *os.File, request ffmpegworker.FramesRequest, each func([]byte) error) (ffmpegworker.FramesResult, error) {
	request.Threads = laneThreads
	return l.FrameTaker.Frames(ffmpegworker.WithPriority(ctx, ffmpegworker.Analysis), file, request, each)
}

// frames is taker as the runner's lanes use it.
func (r *aiRunner) frames(taker FrameTaker) FrameTaker {
	if r.lanes < 2 {
		return taker
	}
	return lanesFrames{taker}
}

// turns lets one caller through at a time.
type turns chan struct{}

func newTurns() turns { return make(turns, 1) }

// take waits for the caller's turn and returns how to end it.
func (t turns) take(ctx context.Context) (over func(), err error) {
	select {
	case t <- struct{}{}:
		return func() { <-t }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// computeTurns is the montage compute Worker asked one call at a time, as it
// answers: the calls of several lanes queue here, not at the Worker, where
// what VideoCut asks it for a member would wait behind all of them.
type computeTurns struct {
	worker MontageCompute
	turns  turns
}

// takingTurns is worker asked one call at a time, or nil for none.
func takingTurns(worker MontageCompute) MontageCompute {
	if worker == nil {
		return nil
	}
	return computeTurns{worker: worker, turns: newTurns()}
}

func (c computeTurns) Cards(ctx context.Context, windows []CardWindow, vectors []float32, dimensions int, flat []bool) ([]ComputedCard, error) {
	over, err := c.turns.take(ctx)
	if err != nil {
		return nil, err
	}
	defer over()
	return c.worker.Cards(ctx, windows, vectors, dimensions, flat)
}

func (c computeTurns) ShakeMoves(ctx context.Context, frames []byte, count int) ([][2]float64, error) {
	over, err := c.turns.take(ctx)
	if err != nil {
		return nil, err
	}
	defer over()
	return c.worker.ShakeMoves(ctx, frames, count)
}

func (c computeTurns) Keyframe(ctx context.Context, jpeg []byte) (blocked, light float64, err error) {
	over, err := c.turns.take(ctx)
	if err != nil {
		return 0, 0, err
	}
	defer over()
	return c.worker.Keyframe(ctx, jpeg)
}

func (c computeTurns) SharpPoints(ctx context.Context, frame []byte, width, height int) (float64, error) {
	over, err := c.turns.take(ctx)
	if err != nil {
		return 0, err
	}
	defer over()
	return c.worker.SharpPoints(ctx, frame, width, height)
}

func (c computeTurns) Quality(ctx context.Context, measures CardMeasures) (CardQuality, error) {
	over, err := c.turns.take(ctx)
	if err != nil {
		return CardQuality{}, err
	}
	defer over()
	return c.worker.Quality(ctx, measures)
}

// montagePhase is what the lanes of one phase share.
type montagePhase struct {
	mu sync.Mutex
	// working counts the lanes at work, whose work may leave more to do;
	// ended counts the pieces of work ended so far, and changed is closed,
	// and replaced, whenever one ends.
	working, ended int
	changed        chan struct{}
	worked         bool
	err            error
}

// begin counts the lane as working and returns the pieces ended before.
func (p *montagePhase) begin() (ended int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.working++
	return p.ended
}

// end records what the lane's piece of work came to.
func (p *montagePhase) end(worked bool, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.working--
	p.worked = p.worked || worked
	p.err = errors.Join(p.err, err)
	if worked {
		p.ended++
	}
	close(p.changed)
	p.changed = make(chan struct{})
}

// wait is for a lane that found nothing to do in a look begun after seen
// pieces of work had ended. It returns true once there may be something, and
// false when no other lane works on anything that could leave more.
func (p *montagePhase) wait(ctx context.Context, seen int) bool {
	p.mu.Lock()
	ended, working, changed := p.ended, p.working, p.changed
	p.mu.Unlock()
	if ended != seen {
		return true
	}
	if working == 0 {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case <-changed:
	case <-time.After(lanePoll):
	}
	return true
}

// montagePictures runs the lanes until the windows, cards and quality that
// are due are done, or the gate holds them all back. A round follows, so
// that the descriptions and the photos' own work still come after every
// picture, and it does what the lanes leave: it asks the Worker for its
// model first, reports why work waits and unloads the models. It reports
// whether the lanes did any work.
func (r *aiRunner) montagePictures(ctx context.Context, embedder Embedder, gate Gate) (bool, error) {
	if r.lanes < 2 {
		return false, nil
	}
	due, err := r.lib.montagePicturesDue(ctx)
	if err != nil {
		return false, err
	}
	if !due {
		return false, nil
	}
	// The detection rendered ahead waits for the phase to end, so its job
	// goes back to the queue, as in a round of montage work.
	if err := r.lib.returnDetection(context.WithoutCancel(ctx), r.ahead.take()); err != nil {
		return false, err
	}
	montage, _ := forMember(gate)
	phase := &montagePhase{changed: make(chan struct{})}
	var lanes sync.WaitGroup
	for lane := range r.lanes {
		lanes.Go(func() { r.montageLane(ctx, embedder, montage, phase, lane == 0) })
	}
	lanes.Wait()
	return phase.worked, phase.err
}

// montageLane does one piece of work after another, each after asking the
// gate, until nothing is left, the gate closes, or its work is hung up or
// fails. The first lane takes windows before cards, so the AI Worker, which
// only it may keep busy, seldom waits; the others finish the videos whose
// windows are done before they start on more.
func (r *aiRunner) montageLane(ctx context.Context, embedder Embedder, gate Gate, phase *montagePhase, windowsFirst bool) {
	detector, _ := embedder.(Detector)
	cards := func() (worked, ended bool, err error) { return r.montageCards(ctx, gate, detector) }
	windows := func() (worked, ended bool, err error) { return r.knownWindowsChunk(ctx, embedder, gate) }
	first, second := cards, windows
	if windowsFirst {
		first, second = windows, cards
	}
	for ctx.Err() == nil {
		if open, _ := gate.Open(ctx, 0); !open {
			return
		}
		seen := phase.begin()
		worked, ended, err := first()
		if !worked && !ended && err == nil {
			worked, ended, err = second()
		}
		phase.end(worked, err)
		if ended || err != nil {
			return
		}
		if !worked && !phase.wait(ctx, seen) {
			return
		}
	}
}

// knownWindowsChunk is montageWindows for a lane, with the models the last
// round saw. It leaves the windows to a round while the runner has not asked
// the Worker, or the Worker now has other models: the round queues what they
// make stale. Models the gate finds no memory for leave the lane to the
// cards, which need none.
func (r *aiRunner) knownWindowsChunk(ctx context.Context, embedder Embedder, gate Gate) (worked, ended bool, err error) {
	known := r.knownInfo()
	if known.Model == "" {
		return false, false, nil
	}
	if due, err := r.lib.montageWorkWaiting(ctx); err != nil || !due {
		return false, false, err
	}
	if open, _ := gate.Open(ctx, known.MemoryBytes); !open {
		return false, false, nil
	}
	over, err := r.encoding.take(ctx)
	if err != nil {
		// Stopping, before anything was claimed.
		return false, true, nil
	}
	info, err := embedder.Info(ctx)
	over()
	switch {
	case errors.Is(err, ErrAIUnavailable), ctx.Err() != nil:
		return false, false, nil
	case err != nil:
		return false, false, err
	case info.Model != known.Model || info.Dimensions != known.Dimensions:
		return false, false, nil
	}
	return r.montageWindows(ctx, embedder, gate, known)
}

// knownInfo is what the last round learnt of the Worker's models, or nothing
// before the first one and once a model has changed.
func (r *aiRunner) knownInfo() EmbedderInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.model == "" {
		return EmbedderInfo{}
	}
	return r.info
}
