package photos_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// crowd counts how many calls are under way at once, and the most there were.
type crowd struct {
	mu        sync.Mutex
	now, most int
}

func (c *crowd) enter() (leave func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now++
	c.most = max(c.most, c.now)
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.now--
	}
}

func (c *crowd) current() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *crowd) peak() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.most
}

// lanesVideo is framedVideo with the requests for frames counted, and each
// one held until together of them are under way at once, or held until its
// context ends while hold is set.
type lanesVideo struct {
	*framedVideo
	crowd    crowd
	together int
	met      chan struct{}
	meet     sync.Once
	hold     bool
	held     chan struct{}
	// step, when set, holds each request until it gives a turn or is closed.
	step chan struct{}
}

func (v *lanesVideo) Frames(ctx context.Context, file *os.File, request ffmpegworker.FramesRequest, each func([]byte) error) (ffmpegworker.FramesResult, error) {
	defer v.crowd.enter()()
	v.mu.Lock()
	hold := v.hold
	v.mu.Unlock()
	if hold {
		v.held <- struct{}{}
		<-ctx.Done()
		return ffmpegworker.FramesResult{}, ctx.Err()
	}
	if v.step != nil {
		v.held <- struct{}{}
		select {
		case <-v.step:
		case <-ctx.Done():
			return ffmpegworker.FramesResult{}, ctx.Err()
		}
	}
	if v.together > 0 {
		if v.crowd.peak() >= v.together {
			v.meet.Do(func() { close(v.met) })
		}
		select {
		case <-v.met:
		case <-time.After(10 * time.Second):
			return ffmpegworker.FramesResult{}, fmt.Errorf("never %d requests for frames at once", v.together)
		}
	}
	return v.framedVideo.Frames(ctx, file, request, each)
}

// countedEmbedder counts the frames being encoded at once.
type countedEmbedder struct {
	*describingEmbedder
	crowd crowd
}

func (e *countedEmbedder) EmbedImage(ctx context.Context, image *os.File) ([]float32, error) {
	defer e.crowd.enter()()
	time.Sleep(time.Millisecond)
	return e.describingEmbedder.EmbedImage(ctx, image)
}

// lanesFixture is a store with lanes lanes and videos of Alice's that one
// project asked for.
func lanesFixture(t *testing.T, lanes, videos int) (montageFixture, *lanesVideo) {
	t.Helper()
	f := newMontageFixture(t)
	video := &lanesVideo{framedVideo: f.video, met: make(chan struct{}), held: make(chan struct{}, 64)}
	f.media, f.compute, f.lanes = video, &fakeCompute{}, lanes
	f.restart(t)
	private, _ := libraries(t, f.service, namedAlice)
	for i := range videos {
		asset := importPhoto(t, f.service, namedAlice, private.ID, "", fmt.Sprintf("%d.mp4", i), mp4Bytes(byte(i+1)))
		f.grant(t, namedAlice, "project:lanes", asset)
	}
	return f, video
}

// learn does the first round, a chunk of one video's windows, which asks the
// Worker for its models: the lanes need to know them.
func (f montageFixture) learn(t *testing.T, embedder photos.Embedder) {
	t.Helper()
	if worked, err := f.service.ProcessAIJob(context.Background(), embedder, f.gate); !worked || err != nil {
		t.Fatalf("the first round = %v, %v", worked, err)
	}
}

// run runs the AI runner until stop, which waits for it to end.
func (f *montageFixture) run(embedder photos.Embedder) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	service, gate := f.service, f.gate
	go func() {
		defer close(stopped)
		service.RunAI(ctx, embedder, gate, 10*time.Millisecond, nil)
	}()
	return func() { cancel(); <-stopped }
}

// until waits for query to count want rows.
func (f montageFixture) until(t *testing.T, want int, query string, args ...any) {
	t.Helper()
	got := -1
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if got = f.count(t, query, args...); got == want {
			return
		}
	}
	t.Fatalf("%s = %d after 20 s, want %d", query, got, want)
}

const (
	pictureJobs  = "SELECT COUNT(*) FROM jobs WHERE derivation IN ('montage-windows/v1', 'montage-cards/v1', 'montage-quality/v1')"
	untouched    = pictureJobs + " AND state = 'pending' AND attempts = 0"
	everyMontage = "SELECT COUNT(*) FROM jobs WHERE derivation LIKE 'montage-%'"
)

// results are everything the analysis stored, in an order of its own.
func (f montageFixture) results(t *testing.T) []string {
	t.Helper()
	db := catalog(t, f.root)
	var out []string
	for _, query := range []string{
		"SELECT object_id, idx, start_ms, end_ms, flat, hex(vector), identity FROM video_windows ORDER BY 1, 2",
		"SELECT object_id, card, start_ms, end_ms, keyframes, beats, identity FROM video_cards ORDER BY 1, 2",
		"SELECT object_id, card, result, identity, '', '', '' FROM video_card_quality ORDER BY 1, 2",
		"SELECT object_id, cards_identity, quality_identity, '', '', '', '' FROM montage_card_results ORDER BY 1",
	} {
		lines := storedRows(t, db, query)
		if len(lines) == 0 {
			t.Fatalf("%s: no rows", query)
		}
		out = append(out, lines...)
	}
	return out
}

// storedRows is each row of query as JSON.
func storedRows(t *testing.T, db *sql.DB, query string) (lines []string) {
	t.Helper()
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		columns, targets := make([]sql.NullString, 7), make([]any, 7)
		for i := range columns {
			targets[i] = &columns[i]
		}
		if err := rows.Scan(targets...); err != nil {
			t.Fatal(err)
		}
		line, err := json.Marshal(columns)
		if err != nil {
			t.Fatal(err)
		}
		lines = append(lines, string(line))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return lines
}

// Several videos are analysed at once, each Worker still asked one thing at
// a time, and what is stored is what one lane stores.
func TestLanesStoreWhatOneLaneDoes(t *testing.T) {
	var want []string
	for _, lanes := range []int{1, 3} {
		f, video := lanesFixture(t, lanes, 6)
		var asked crowd
		f.compute.hook = func(context.Context, string) error {
			defer asked.enter()()
			time.Sleep(time.Millisecond)
			return nil
		}
		embedder := &countedEmbedder{describingEmbedder: newDescribingEmbedder()}
		f.learn(t, embedder)
		video.together = lanes
		stop := f.run(embedder)
		f.until(t, 0, everyMontage)
		stop()
		if frames, encoding, computing := video.crowd.peak(), embedder.crowd.peak(), asked.peak(); frames != lanes || encoding != 1 || computing != 1 {
			t.Fatalf("%d lanes: %d videos' frames at once, %d frames at the AI Worker, %d calls at the compute Worker", lanes, frames, encoding, computing)
		}
		got := f.results(t)
		if want == nil {
			want = got
		} else if !reflect.DeepEqual(got, want) {
			t.Fatalf("%d lanes stored %d rows that differ from one lane's %d", lanes, len(got), len(want))
		}
	}
}

// Someone waits for the pictures; the words about them come after the last
// one, however many lanes take the pictures.
func TestDescriptionsWaitForEveryLanesPictures(t *testing.T) {
	f, video := lanesFixture(t, 3, 5)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.together = 3
	left := make(chan int, 64)
	embedder.answer = func(int, photos.CardLayout) (json.RawMessage, error) {
		left <- f.count(t, pictureJobs)
		return json.RawMessage(numbersAnswer), nil
	}
	stop := f.run(embedder)
	f.until(t, 0, everyMontage)
	stop()
	close(left)
	described := 0
	for pictures := range left {
		described++
		if pictures != 0 {
			t.Fatalf("a card was described with the pictures of %d videos still to do", pictures)
		}
	}
	if described != 10 {
		t.Fatalf("%d cards described, want 10", described)
	}
}

// A service that stops gives every lane's job back unspent, and the next
// one goes on with them.
func TestStoppingGivesEveryLanesJobBack(t *testing.T) {
	f, video := lanesFixture(t, 3, 5)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.hold = true
	stop := f.run(embedder)
	for range 3 {
		select {
		case <-video.held:
		case <-time.After(10 * time.Second):
			t.Fatal("three lanes never had frames under way")
		}
	}
	if running := f.count(t, pictureJobs+" AND state = 'running'"); running != 3 {
		t.Fatalf("%d jobs running in three lanes", running)
	}
	stop()
	if left := f.count(t, untouched); left != 5 {
		t.Fatalf("%d of 5 jobs back in their place with no attempt spent", left)
	}
	f.restart(t)
	video.mu.Lock()
	video.hold = false
	video.mu.Unlock()
	stop = f.run(embedder)
	defer stop()
	f.until(t, 0, everyMontage)
}

// Short memory hangs up every lane at once, with no attempt spent, and the
// analysis goes on when there is memory again.
func TestShortMemoryHangsUpEveryLane(t *testing.T) {
	f, video := lanesFixture(t, 3, 5)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.hold = true
	stop := f.run(embedder)
	defer func() { stop() }()
	for range 3 {
		select {
		case <-video.held:
		case <-time.After(10 * time.Second):
			t.Fatal("three lanes never had frames under way")
		}
	}
	f.gate.set(false, "memory_low")
	f.until(t, 5, untouched)
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		status := aiStatus(t, f.service, namedAlice)
		if status.State == photos.AIPaused && status.Reason == "memory_low" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("status with short memory = %+v", status)
		}
	}
	if len(video.held) != 0 {
		t.Fatal("a lane took more work with memory short")
	}
	video.mu.Lock()
	video.hold = false
	video.mu.Unlock()
	f.gate.set(true, "")
	f.until(t, 0, everyMontage)
}

// blinkingGate says once, when armed, that memory is short, and is open
// again for whoever asks next.
type blinkingGate struct {
	mu    sync.Mutex
	armed bool
}

func (g *blinkingGate) arm() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.armed = true
}

func (g *blinkingGate) Open(context.Context, uint64) (bool, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.armed {
		g.armed = false
		return false, "memory_low"
	}
	return true, ""
}

// watchedRelease says how many requests for frames were under way at each
// release of the Worker's models.
type watchedRelease struct {
	*describingEmbedder
	video    *lanesVideo
	underWay chan int
}

func (e *watchedRelease) Release(context.Context, bool) error {
	e.underWay <- e.video.crowd.current()
	return nil
}

// Memory one lane found short stops them all before the models go, once, and
// the runner then waits its interval, though memory is there again at once:
// going on would load the models only to run short again.
func TestMemoryShortForAMomentStopsEveryLaneUntilTheNextLook(t *testing.T) {
	f, video := lanesFixture(t, 3, 5)
	embedder := &watchedRelease{describingEmbedder: newDescribingEmbedder(), video: video, underWay: make(chan int, 64)}
	f.learn(t, embedder)
	f.service.MarkReaderLoaded()
	f.service.ForgetWake()
	video.step = make(chan struct{})
	gate := &blinkingGate{}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		f.service.RunAI(ctx, embedder, gate, time.Hour, nil)
	}()
	defer func() { cancel(); <-stopped }()
	held := func(want int) {
		t.Helper()
		for range want {
			select {
			case <-video.held:
			case <-time.After(10 * time.Second):
				t.Fatal("the lanes never had their frames under way")
			}
		}
	}
	// Each lane does a chunk first: a run that did work looks again at once.
	held(3)
	for range 3 {
		video.step <- struct{}{}
	}
	held(3)
	gate.arm()
	select {
	case underWay := <-embedder.underWay:
		if underWay != 0 {
			t.Fatalf("the models were released with %d lanes at work", underWay)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("short memory released nothing")
	}
	select {
	case <-video.held:
		t.Fatal("work went on right after it was hung up")
	case <-embedder.underWay:
		t.Fatal("the models were released twice")
	case <-time.After(500 * time.Millisecond):
	}
	if status := aiStatus(t, f.service, namedAlice); status.State != photos.AIPaused || status.Reason != "memory_low" {
		t.Fatalf("status after the hang-up = %+v", status)
	}
	if running := f.count(t, pictureJobs+" AND (state = 'running' OR attempts > 0)"); running != 0 {
		t.Fatalf("%d jobs not back in their place", running)
	}
}

// shortGate has too little memory to start work, though not to go on, until
// the models are released.
type shortGate struct {
	mu    sync.Mutex
	short bool
}

func (g *shortGate) set(short bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.short = short
}

func (g *shortGate) Open(context.Context, uint64) (bool, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.short {
		return false, "memory_low"
	}
	return true, ""
}

func (g *shortGate) Continue(context.Context, uint64) (bool, string) { return true, "" }

// freeingWorker gives its memory back when it is released.
type freeingWorker struct {
	*describingEmbedder
	gate     *shortGate
	released chan struct{}
}

func (e *freeingWorker) Release(context.Context, bool) error {
	e.gate.set(false)
	e.released <- struct{}{}
	return nil
}

// Memory that runs short between two chunks, and is there again once the
// round has released the models, also leaves the work to the next look.
func TestMemoryShortBetweenChunksWaitsForTheNextLook(t *testing.T) {
	f, video := lanesFixture(t, 2, 5)
	gate := &shortGate{}
	embedder := &freeingWorker{describingEmbedder: newDescribingEmbedder(), gate: gate, released: make(chan struct{}, 64)}
	f.learn(t, embedder)
	f.service.MarkReaderLoaded()
	f.service.ForgetWake()
	video.step = make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		f.service.RunAI(ctx, embedder, gate, time.Hour, nil)
	}()
	defer func() { cancel(); <-stopped }()
	for range 2 {
		select {
		case <-video.held:
		case <-time.After(10 * time.Second):
			t.Fatal("the lanes never had their frames under way")
		}
	}
	gate.set(true)
	for range 2 {
		video.step <- struct{}{}
	}
	select {
	case <-embedder.released:
	case <-time.After(10 * time.Second):
		t.Fatal("short memory released nothing")
	}
	select {
	case <-video.held:
		t.Fatal("work went on right after the models were released")
	case <-time.After(500 * time.Millisecond):
	}
}

// A lane that pressure held back works again once it passes, while the
// other lane never stopped.
func TestALaneComesBackAfterPressure(t *testing.T) {
	f, video := lanesFixture(t, 2, 5)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.step = make(chan struct{})
	stop := f.run(embedder)
	defer stop()
	defer close(video.step)
	held := func(what string) {
		t.Helper()
		select {
		case <-video.held:
		case <-time.After(10 * time.Second):
			t.Fatal(what)
		}
	}
	held("no lane had frames under way")
	held("the second lane had no frames under way")
	f.gate.set(false, "cpu_pressure")
	video.step <- struct{}{}
	f.until(t, 1, pictureJobs+" AND state = 'running'")
	time.Sleep(50 * time.Millisecond)
	f.gate.set(true, "")
	held("the lane did not come back beside the other")
}

// Processor pressure lets the lanes finish what they are at and take no
// more until it is over.
func TestPressureHoldsEveryLaneBack(t *testing.T) {
	defer photos.SetPressureRecheck(10 * time.Millisecond)()
	f, video := lanesFixture(t, 3, 6)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.together = 3
	var once sync.Once
	video.during = func(int) { once.Do(func() { f.gate.set(false, "cpu_pressure") }) }
	stop := f.run(embedder)
	defer func() { stop() }()
	select {
	case <-video.met:
	case <-time.After(10 * time.Second):
		t.Fatal("three lanes never had frames under way")
	}
	// The three chunks end and are kept.
	f.until(t, 0, pictureJobs+" AND state = 'running'")
	time.Sleep(50 * time.Millisecond)
	if busy := f.count(t, pictureJobs+" AND state = 'running'"); busy != 0 {
		t.Fatalf("%d jobs taken under pressure", busy)
	}
	if kept := f.count(t, "SELECT COUNT(*) FROM video_windows"); kept < 90 {
		t.Fatalf("%d windows kept of the chunks under way when the pressure came", kept)
	}
	f.gate.set(true, "")
	f.until(t, 0, everyMontage)
}

// A compute Worker that is away holds back only what needs it: the windows
// of every video are made, and the photos' own work goes on.
func TestLanesGoOnWithoutTheComputeWorker(t *testing.T) {
	f, _ := lanesFixture(t, 3, 4)
	f.compute.hook = func(context.Context, string) error { return photos.ErrComputeUnavailable }
	private, _ := libraries(t, f.service, namedAlice)
	importPhoto(t, f.service, namedAlice, private.ID, "", "a.png", encodePNG(1))
	processAll(t, f.service)
	stop := f.run(newDescribingEmbedder())
	defer stop()
	f.until(t, 4*35, "SELECT COUNT(*) FROM video_windows")
	f.until(t, 1, "SELECT COUNT(*) FROM embeddings")
	if waiting := f.count(t, pictureJobs+" AND derivation = 'montage-cards/v1' AND state = 'pending' AND attempts = 0"); waiting != 4 {
		t.Fatalf("%d of 4 videos' cards wait for the Worker with no attempt spent", waiting)
	}
}

// A model that changes while the lanes work is a round's to deal with: no
// window made with another model is left.
func TestLanesLeaveANewModelToARound(t *testing.T) {
	f, video := lanesFixture(t, 3, 5)
	embedder := newDescribingEmbedder()
	f.learn(t, embedder)
	video.together = 3
	var once sync.Once
	video.during = func(asked int) {
		if asked < 60 {
			return
		}
		once.Do(func() {
			embedder.dmu.Lock()
			defer embedder.dmu.Unlock()
			embedder.embedding = "colour-2"
		})
	}
	stop := f.run(embedder)
	f.until(t, 0, everyMontage)
	stop()
	if made := f.count(t, "SELECT COUNT(*) FROM video_windows WHERE identity LIKE 'colour-2|%'"); made != 5*35 {
		t.Fatalf("%d of %d windows made with the new model", made, 5*35)
	}
}
