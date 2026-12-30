package app_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"maps"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/external"
)

// Picking shots by their pictures (docs/specs/venus-pick-by-pictures.md):
// the planner of these tests asks what comes next, takes the sheets and
// answers, as root's planner does, on a job waiting for VNAS.

const pictureModel = "deepseek-flash"

// cells stands in for the FFmpeg Worker's frames: a JPEG of one colour for
// each time asked, upright when portrait.
type cells struct {
	app.Editing
	mu       sync.Mutex
	asked    []ffmpegworker.FramesRequest
	portrait bool
	soft     map[float64]bool // the moments out of focus
	err      error
}

func (c *cells) Frames(_ context.Context, _ *os.File, request ffmpegworker.FramesRequest, each func([]byte) error) (ffmpegworker.FramesResult, error) {
	c.mu.Lock()
	c.asked = append(c.asked, request)
	portrait, soft, err := c.portrait, c.soft, c.err
	c.mu.Unlock()
	if err != nil {
		return ffmpegworker.FramesResult{}, err
	}
	size := image.Rect(0, 0, 512, 288)
	if portrait {
		size = image.Rect(0, 0, 288, 512)
	}
	for _, at := range request.Times {
		frame := image.NewRGBA(size)
		draw.Draw(frame, size, image.NewUniform(color.RGBA{R: 220, G: 30, B: 30, A: 255}), image.Point{}, draw.Src)
		if soft[at] {
			frame = blocks(size, 1, false)
		}
		var out bytes.Buffer
		if err := jpeg.Encode(&out, frame, nil); err != nil {
			return ffmpegworker.FramesResult{}, err
		}
		if err := each(out.Bytes()); err != nil {
			return ffmpegworker.FramesResult{}, err
		}
	}
	return ffmpegworker.FramesResult{Times: request.Times}, nil
}

// taken are the frames asked for since the last call.
func (c *cells) taken() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, request := range c.asked {
		n += len(request.Times)
	}
	c.asked = nil
	return n
}

type pictureEnv struct {
	*uploadEnv
	frames  *cells
	project domain.VenusProject
	job     string
	claim   domain.Claim
}

// newPictureEnv is a store whose member's VNAS plans; its photo library's
// videos have the cards described gives.
func newPictureEnv(t *testing.T) *pictureEnv {
	t.Helper()
	return newPictureEnvSearching(t, nil)
}

// newPictureEnvSearching is newPictureEnv whose photo library searches
// windows with search (nil for none).
func newPictureEnvSearching(t *testing.T, search app.WindowSearch) *pictureEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)}
	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	markers := filepath.Join(root, "plans")
	if err := os.Mkdir(markers, 0o750); err != nil {
		t.Fatal(err)
	}
	lib, frames := newLibrary(), &cells{}
	store, err := app.Open(t.Context(), root, app.Options{Grants: lib, JobCompute: &compute{}, Editing: frames,
		Markers: external.PlanMarkers{Dir: markers}, Now: c.now, Plans: 1, WindowSearch: search})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	store.UseMusic(music{})
	return &pictureEnv{uploadEnv: &uploadEnv{venusEnv: &venusEnv{t: t, store: store, clock: c}, lib: lib, root: root, keys: map[string]string{}}, frames: frames}
}

// round runs the project's job until it waits for VNAS and claims and starts
// a round for it, with no conversation yet.
func (e *pictureEnv) round() {
	e.t.Helper()
	if err := e.store.RegisterPlanGrant(e.t.Context(), "user:alice", "alice"); err != nil {
		e.t.Fatal(err)
	}
	for range 6 {
		if !e.store.RunOnce(e.t.Context()) {
			e.clock.advance(time.Minute)
		}
	}
	claim, err := e.store.ClaimRound(e.t.Context(), "user:alice")
	if err != nil {
		project := e.standing()
		e.t.Fatalf("ClaimRound() = %v; %s", err, project)
	}
	if err := e.store.StartRound(e.t.Context(), "user:alice", claim.RoundID, ""); err != nil {
		e.t.Fatal(err)
	}
	e.claim, e.job = claim, claim.JobID
}

// standing is how the project and its job stand, for a failure's message.
func (e *pictureEnv) standing() string {
	job, state := e.venusJob(e.project.ID)
	project := e.uploadEnv.project("user:alice", e.project.ID)
	return fmt.Sprintf("project %s %+v, job %s %s", project.State, project.Failure, job, state)
}

// fail ends the job as a failure does, its project with it.
func (e *pictureEnv) fail() {
	e.t.Helper()
	e.store.Exec(e.t, "UPDATE jobs SET state = 'failed' WHERE id = ?", e.job)
	e.store.Exec(e.t, "UPDATE rounds SET state = 'ended' WHERE id = ?", e.claim.RoundID)
	e.store.Exec(e.t, "UPDATE venus_projects SET state = 'failed', failure_step = 'generate', failure_reason = 'busy' WHERE id = ?", e.project.ID)
}

// again generates the project anew after change, back on the prepare page,
// up to the round of its new job.
func (e *pictureEnv) again(key string, change func()) {
	e.t.Helper()
	was := e.job
	e.fail()
	if _, err := e.store.PrepareVenus(e.t.Context(), "user:alice", e.project.ID); err != nil {
		e.t.Fatal(err)
	}
	change()
	if _, err := e.store.GenerateVenus(e.t.Context(), "user:alice", e.project.ID, key); err != nil {
		e.t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	e.round()
	if e.job == was {
		e.t.Fatal("generated with the same job")
	}
}

// planning is an env whose project of names waits in a round.
func planning(t *testing.T, names ...string) *pictureEnv {
	t.Helper()
	e := newPictureEnv(t)
	e.project = e.generating("k", names...)
	e.sweepAfter(time.Second)
	e.round()
	return e
}

type nextRequest struct {
	Status         string
	Step, Key      string
	Batch, Batches int
	Pictures       []struct {
		ID              string
		Seconds, Source float64
	}
	Sheets [][]string
	Scores map[string]float64
	Kept   []string
}

func (e *pictureEnv) next(model string) (nextRequest, []byte) {
	e.t.Helper()
	said, err := e.store.NextPictures(e.t.Context(), "user:alice", e.job, e.claim.AttemptToken, model)
	if err != nil {
		e.t.Fatalf("NextPictures() = %v", err)
	}
	encoded, err := json.Marshal(said)
	if err != nil {
		e.t.Fatal(err)
	}
	var request nextRequest
	if err := json.Unmarshal(encoded, &request); err != nil {
		e.t.Fatal(err)
	}
	return request, encoded
}

func (e *pictureEnv) answer(key, model string, answer any) (string, []string) {
	e.t.Helper()
	encoded, err := json.Marshal(answer)
	if err != nil {
		e.t.Fatal(err)
	}
	said, err := e.store.AnswerPictures(e.t.Context(), "user:alice", e.job, e.claim.AttemptToken, key, model, encoded)
	if err != nil {
		e.t.Fatalf("AnswerPictures() = %v", err)
	}
	var status struct {
		Status  string
		Reasons []string
	}
	encoded, _ = json.Marshal(said)
	_ = json.Unmarshal(encoded, &status)
	return status.Status, status.Reasons
}

func (e *pictureEnv) sheet(key string, n int) (image.Image, error) {
	e.t.Helper()
	data, err := e.store.PictureSheet(e.t.Context(), "user:alice", e.job, e.claim.AttemptToken, key, n)
	if err != nil {
		return nil, err
	}
	sheet, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		e.t.Fatal(err)
	}
	return sheet, nil
}

// scored scores every picture shown 8 and answers.
func (e *pictureEnv) scored(model string) nextRequest {
	e.t.Helper()
	request, _ := e.next(model)
	if request.Step != app.StepScore {
		e.t.Fatalf("next is %+v", request)
	}
	scores := map[string]float64{}
	for _, picture := range request.Pictures {
		scores[picture.ID] = 8
	}
	if status, reasons := e.answer(request.Key, model, map[string]any{"scores": scores}); status != "accepted" {
		e.t.Fatalf("the scores: %s %q", status, reasons)
	}
	return request
}

// compared answers that nothing repeats.
func (e *pictureEnv) compared(model string) nextRequest {
	e.t.Helper()
	request, _ := e.next(model)
	if request.Step != app.StepDedup {
		e.t.Fatalf("next is %+v", request)
	}
	if status, reasons := e.answer(request.Key, model, map[string]any{"groups": [][]string{}}); status != "accepted" {
		e.t.Fatalf("the groups: %s %q", status, reasons)
	}
	return request
}

// VideoCut's requests and answers are the shared sample's, which the
// planner's tests read too: three videos whose cards are the sample's
// pictures.
func TestTheRoundOfPicturesIsAsTheSharedSampleSays(t *testing.T) {
	data, err := os.ReadFile("../domain/testdata/picture-rounds.json")
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Next struct {
			Request            struct{ Model string }
			Score, Dedup, Film map[string]any
			Over               []map[string]any
		}
		Answer struct {
			Score, Dedup       struct{ Answer json.RawMessage }
			Accepted, Rejected map[string]any
		}
		Film struct {
			Request            struct{ Answer json.RawMessage }
			Accepted, Rejected map[string]any
		}
	}
	if err := json.Unmarshal(data, &sample); err != nil {
		t.Fatal(err)
	}
	e := newPictureEnv(t)
	describe(e.lib, map[string][]card{
		"asset:k:a.mov": {{0, 5600, []float64{1, 3.2}}},
		"asset:k:b.mov": {{0, 5000, []float64{0.5}}},
		"asset:k:c.mov": {{2000, 6100, []float64{2.5}}},
	})
	e.project = e.generating("k", "a.mov", "b.mov", "c.mov")
	for i, seconds := range []float64{12, 5, 30.5} {
		e.lib.last(fmt.Sprintf("asset:k:%c.mov", 'a'+i), seconds, i+1)
	}
	e.sweepAfter(time.Second)
	e.round()
	model := sample.Next.Request.Model
	same := func(name string, got []byte, want map[string]any, key string) {
		t.Helper()
		want = maps.Clone(want)
		if key != "" {
			// The sample's key only shows what one looks like.
			if was, _ := want["key"].(string); len(was) != len(key) {
				t.Errorf("%s: a key of %d characters, the sample's %d", name, len(key), len(was))
			}
			want["key"] = key
		}
		var said map[string]any
		if err := json.Unmarshal(got, &said); err != nil || !reflect.DeepEqual(said, want) {
			t.Errorf("%s is\n%s\nthe sample\n%v", name, got, want)
		}
	}
	raw := func(said any, err error) []byte {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(said)
		return encoded
	}
	answer := func(key string, answer json.RawMessage) []byte {
		t.Helper()
		return raw(e.store.AnswerPictures(t.Context(), "user:alice", e.job, e.claim.AttemptToken, key, model, answer))
	}
	score, said := e.next(model)
	same("score", said, sample.Next.Score, score.Key)
	short := bytes.Replace(sample.Answer.Score.Answer, []byte(`"3/1"`), []byte(`"1/1"`), 1)
	same("one short", answer(score.Key, short), sample.Answer.Rejected, "")
	same("the scores", answer(score.Key, sample.Answer.Score.Answer), sample.Answer.Accepted, "")
	dedup, said := e.next(model)
	same("dedup", said, sample.Next.Dedup, dedup.Key)
	same("the groups", answer(dedup.Key, sample.Answer.Dedup.Answer), sample.Answer.Accepted, "")
	if picked, due := e.store.Picked(t, "user:alice", e.job, model); due != "" || !slices.Equal(picked.Good, []string{"1/1", "3/1"}) ||
		!slices.Equal(picked.Rest, []string{"2/1"}) {
		t.Errorf("picked %+v, still due %q", picked, due)
	}
	// The sample's film: two bars of two and a half seconds, the third video
	// starred.
	e.store.Exec(t, `UPDATE steps SET result_json = json_set(result_json, '$.length', 'short', '$.lengths', json('[{"length":"short","music":{"span":{"start":0,"end":5},
		"parts":[{"start":0,"end":5,"level":"中等","label":"verse","section":"verse","slots":[{"start":0,"end":2.5,"bars":1},{"start":2.5,"end":5,"bars":1}]}]}}]'))
		WHERE job_id = ? AND name = ?`, e.job, app.StepVenusSong)
	e.store.Exec(t, `UPDATE jobs SET settings_json = json_set(settings_json, '$.venus.starred', json('["asset:k:c.mov"]')) WHERE id = ?`, e.job)
	film, said := e.next(model)
	same("film", said, sample.Next.Film, film.Key)
	submit := func(answer json.RawMessage) []byte {
		t.Helper()
		return raw(e.store.SubmitFilm(t.Context(), "user:alice", e.job, e.claim.AttemptToken, answer))
	}
	short = bytes.Replace(sample.Film.Request.Answer, []byte(`"1/1",`), nil, 1)
	same("a film one short", submit(short), sample.Film.Rejected, "")
	same("the film", submit(sample.Film.Request.Answer), sample.Film.Accepted, "")
	_, said = e.next(model)
	same("after the film", said, sample.Next.Over[0], "")
}

// card is a card of a stand-in video: its span in milliseconds and its key
// frames in seconds, each a beat's.
type card struct {
	start, end int
	times      []float64
}

// describe makes the library's videos have these cards.
func describe(lib *library, cards map[string][]card) {
	lib.described = func(assetID string, analysis *photos.GrantAnalysis) {
		analysis.CardList, analysis.Descriptions = nil, nil
		for i, c := range cards[assetID] {
			analysis.CardList = append(analysis.CardList, photos.CardAnalysis{Index: i, StartMs: c.start, EndMs: c.end, Times: c.times, Quality: &photos.CardQuality{}})
			var beats []string
			for n := range c.times {
				beats = append(beats, fmt.Sprintf(`{"frames":[%d,%d],"shot_size":"远景","what":"海"}`, n+1, n+1))
			}
			analysis.Descriptions = append(analysis.Descriptions, photos.CardDescription{Card: i,
				Description: json.RawMessage(`{"beats":[` + strings.Join(beats, ",") + `]}`)})
		}
	}
}

// last makes the library's video id last seconds, taken on day.
func (l *library) last(id string, seconds float64, day int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	v := l.videos[id]
	v.seconds, v.takenAt = seconds, time.Date(2026, 8, day, 12, 0, 0, 0, time.UTC)
	l.videos[id] = v
}

// Nothing the planner gets names a video.
func TestNoVideoIsNamedToThePlanner(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	for range 2 {
		request, said := e.next(pictureModel)
		for _, name := range []string{"asset:", "object:", ".mov", "v1-", "v2-"} {
			if bytes.Contains(said, []byte(name)) {
				t.Errorf("%s names %q: %s", request.Step, name, said)
			}
		}
		if request.Step == app.StepScore {
			e.scored(pictureModel)
		}
	}
}

// The step takes every picture's frame ahead, each video opened once; the
// sheets then take none. A frame lost is taken again, and only that sheet's.
func TestTheSheetsAreMadeOfTheFramesTakenAhead(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov") // 12 pictures, two sheets
	if len(e.frames.asked) != 3 || !slices.Equal(e.frames.asked[0].Times, []float64{1, 3, 5, 8}) || e.frames.asked[0].LongEdge != 960 ||
		e.frames.asked[0].Format != ffmpegworker.FormatJPEG {
		t.Fatalf("asked %+v", e.frames.asked)
	}
	e.frames.taken()
	if _, skipped, _, err := e.store.TakePictures(t, "user:alice", e.job); err != nil || !skipped {
		t.Fatalf("again: skipped %v, %v", skipped, err)
	}
	request, _ := e.next(pictureModel)
	if len(request.Sheets) != 2 || len(request.Sheets[0]) != 9 || len(request.Sheets[1]) != 3 {
		t.Fatalf("sheets %v", request.Sheets)
	}
	first, err := e.sheet(request.Key, 0)
	if err != nil {
		t.Fatal(err)
	}
	last, err := e.sheet(request.Key, 1)
	if err != nil {
		t.Fatal(err)
	}
	if first.Bounds().Size() != image.Pt(1536, 960) || last.Bounds().Size() != image.Pt(1536, 320) || e.frames.taken() != 0 {
		t.Fatalf("sheets of %v and %v", first.Bounds(), last.Bounds())
	}
	// The strip has the number in white on black, the cell the picture.
	if !isRed(first.At(256, 32+144)) || !isRed(first.At(512+256, 320+32+144)) || !hasWhite(first, image.Rect(0, 0, 60, 32)) {
		t.Fatal("the sheet does not show its pictures and their numbers")
	}
	e.store.DropPictures(t, e.job)
	if _, err := e.sheet(request.Key, 1); err != nil || e.frames.taken() != 3 {
		t.Fatalf("a sheet whose frames are lost: %v", err)
	}
	if _, err := e.sheet(request.Key, 1); err != nil || e.frames.taken() != 0 {
		t.Fatalf("the sheet again: %v", err)
	}
	for name, ask := range map[string]struct {
		key  string
		n    int
		want error
	}{
		"past the last":   {request.Key, 2, domain.ErrNotFound},
		"before":          {request.Key, -1, domain.ErrInvalid},
		"another request": {strings.Repeat("0", 64), 0, domain.ErrNotFound},
		"a path":          {"../" + request.Key[3:], 0, domain.ErrInvalid},
	} {
		if _, err := e.sheet(ask.key, ask.n); !errors.Is(err, ask.want) {
			t.Errorf("%s: %v, want %v", name, err, ask.want)
		}
	}
}

func isRed(c color.Color) bool {
	r, g, b, _ := c.RGBA()
	return r>>8 > 180 && g>>8 < 80 && b>>8 < 80
}

func hasWhite(img image.Image, within image.Rectangle) bool {
	for y := within.Min.Y; y < within.Max.Y; y++ {
		for x := within.Min.X; x < within.Max.X; x++ {
			if r, g, b, _ := img.At(x, y).RGBA(); min(r, g, b)>>8 > 200 {
				return true
			}
		}
	}
	return false
}

// An upright picture is shown whole, black on both sides.
func TestAnUprightPictureIsShownWhole(t *testing.T) {
	e := newPictureEnv(t)
	e.frames.portrait = true
	e.project = e.generating("k", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	e.round()
	request, _ := e.next(pictureModel)
	sheet, err := e.sheet(request.Key, 0)
	if err != nil {
		t.Fatal(err)
	}
	// 288×512 in 512×288 is 162 wide, from 175.
	for _, y := range []int{36, 176, 316} {
		if !isRed(sheet.At(256, y)) || isRed(sheet.At(165, y)) || isRed(sheet.At(347, y)) {
			t.Fatalf("at %d: %v %v %v", y, sheet.At(165, y), sheet.At(256, y), sheet.At(347, y))
		}
	}
}

// A round cut off after the scores goes on from comparing, in another round
// too.
func TestAnotherRoundGoesOnFromWhatWasAnswered(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	score := e.scored(pictureModel)
	// The answer again, as after a lost response, changes nothing.
	if status, _ := e.answer(score.Key, pictureModel, map[string]any{"scores": map[string]float64{"1/1": 0}}); status != "accepted" {
		t.Fatalf("the scores again: %s", status)
	}
	if err := e.store.EndRound(t.Context(), "user:alice", e.claim.RoundID, "the connection was cut", "interrupted"); err != nil {
		t.Fatal(err)
	}
	if request, _ := e.next(pictureModel); request.Status != "round_over" {
		t.Fatalf("the round that ended: %+v", request)
	}
	if status, _ := e.answer(score.Key, pictureModel, map[string]any{}); status != "round_over" {
		t.Fatalf("an answer in the round that ended: %s", status)
	}
	if _, err := e.sheet(score.Key, 0); !errors.Is(err, domain.ErrRoundOver) {
		t.Fatalf("a sheet in the round that ended: %v", err)
	}
	e.clock.advance(2 * time.Minute)
	e.round()
	dedup := e.compared(pictureModel)
	if len(dedup.Kept) != 8 || dedup.Scores["1/1"] != 8 {
		t.Fatalf("dedup %+v", dedup)
	}
	if request, _ := e.next(pictureModel); request.Step != "film" {
		t.Fatalf("after both: %+v", request)
	}
	// Another model answers for itself.
	if request, _ := e.next("another-model"); request.Step != app.StepScore || request.Key == score.Key {
		t.Fatalf("another model: %+v", request)
	}
}

// The third answer refused in a row ends the round; one taken starts the
// count over.
func TestThreeRefusedAnswersAboutPicturesEndTheRound(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	request, _ := e.next(pictureModel)
	bad := map[string]any{"scores": map[string]float64{}}
	for range 2 {
		if status, reasons := e.answer(request.Key, pictureModel, bad); status != "rejected" || len(reasons) != 1 {
			t.Fatalf("refused: %s %q", status, reasons)
		}
	}
	e.scored(pictureModel)
	dedup, _ := e.next(pictureModel)
	bad = map[string]any{"groups": [][]string{{"1/1", "9/9"}}}
	for n := range 3 {
		if status, reasons := e.answer(dedup.Key, pictureModel, bad); status != "rejected" || len(reasons) != 1+n/2 {
			t.Fatalf("refusal %d: %s %q", n+1, status, reasons)
		}
	}
	if request, _ := e.next(pictureModel); request.Status != "round_over" {
		t.Fatalf("after three: %+v", request)
	}
}

// Another song scores nothing again and takes only the frames the film may
// use; other videos, or other content of one, score again.
func TestTheSamePicturesAreScoredOnce(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov")
	request, _ := e.next(pictureModel)
	scores := map[string]float64{}
	for i, picture := range request.Pictures {
		scores[picture.ID] = float64(i % 8) // six and seven stay
	}
	if status, reasons := e.answer(request.Key, pictureModel, map[string]any{"scores": scores}); status != "accepted" {
		t.Fatalf("%s %q", status, reasons)
	}
	e.compared(pictureModel)
	e.frames.taken()
	song := "demo-medium"
	e.again("generate:another-song", func() {
		if _, err := e.store.SetVenusSettings(t.Context(), "user:alice", e.project.ID, app.VenusSettingsChange{BuiltinSong: &song}); err != nil {
			t.Fatal(err)
		}
	})
	if picked, due := e.store.Picked(t, "user:alice", e.job, pictureModel); due != "" || len(picked.Good) != 2 || len(picked.Rest) != 10 {
		t.Fatalf("another song: due %q, %+v", due, picked)
	}
	if taken := e.frames.taken(); taken != 2 {
		t.Fatalf("another song took %d frames", taken)
	}
	// One of the videos is another version now; the aspect makes it a new
	// job, and changes no picture.
	portrait := domain.VenusPortrait
	e.again("generate:another-version", func() {
		if _, err := e.store.SetVenusSettings(t.Context(), "user:alice", e.project.ID, app.VenusSettingsChange{Aspect: &portrait}); err != nil {
			t.Fatal(err)
		}
		e.store.Exec(t, "UPDATE venus_files SET object_id = 'object:new' WHERE asset_id = 'asset:k:b.mov'")
		e.lib.add("asset:k:b.mov", "user:alice", "object:new", 2)
	})
	changed, _ := e.next(pictureModel)
	if changed.Step != app.StepScore || changed.Key == request.Key || len(changed.Pictures) != 12 {
		t.Fatalf("another version: %+v", changed)
	}
	// And one fewer.
	e.again("generate:one-fewer", func() {
		if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", e.project.ID, []app.VenusSelection{choose(e.project.Files[1].ID, no(), nil)}); err != nil {
			t.Fatal(err)
		}
	})
	fewer, _ := e.next(pictureModel)
	if fewer.Step != app.StepScore || len(fewer.Pictures) != 8 || fewer.Key == changed.Key {
		t.Fatalf("one video fewer: %+v", fewer)
	}
}

// What one project's pictures were given is no other project's, nor another
// member's to read.
func TestAnotherProjectOrMemberDoesNotReadTheAnswers(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	request := e.scored(pictureModel)
	e.compared(pictureModel)
	ctx := t.Context()
	for name, call := range map[string]func() error{
		"next": func() error {
			_, err := e.store.NextPictures(ctx, "user:bob", e.job, e.claim.AttemptToken, pictureModel)
			return err
		},
		"sheet": func() error {
			_, err := e.store.PictureSheet(ctx, "user:bob", e.job, e.claim.AttemptToken, request.Key, 0)
			return err
		},
		"answer": func() error {
			_, err := e.store.AnswerPictures(ctx, "user:bob", e.job, e.claim.AttemptToken, request.Key, pictureModel, nil)
			return err
		},
		"another token": func() error {
			_, err := e.store.NextPictures(ctx, "user:alice", e.job, strings.Repeat("0", 32), pictureModel)
			return err
		},
	} {
		if err := call(); !errors.Is(err, domain.ErrNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The same content in another project of hers makes the same request, and
	// is scored there anew.
	first := e.project
	e.fail()
	e.project = e.generating("k2", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	e.round()
	if other, _ := e.next(pictureModel); other.Step != app.StepScore || other.Key != request.Key {
		t.Fatalf("another project: %+v, the first asked %s", other, request.Key)
	}
	if n := e.store.Count(t, "SELECT COUNT(*) FROM venus_picture_answers"); n != 2 {
		t.Fatalf("%d answers kept", n)
	}
	e.store.Exec(t, "DELETE FROM venus_projects WHERE id = ?", first.ID)
	if n := e.store.Count(t, "SELECT COUNT(*) FROM venus_picture_answers"); n != 0 {
		t.Fatalf("%d answers after their project", n)
	}
}

// The frames go when the job ends, and at the start after a stop.
func TestThePicturesGoWithTheirJob(t *testing.T) {
	for name, end := range map[string]func(e *pictureEnv){
		"failed": func(e *pictureEnv) {
			if err := e.store.EndRound(t.Context(), "user:alice", e.claim.RoundID, "", app.RoundComplete); err != nil {
				t.Fatal(err)
			}
			e.store.Exec(t, "UPDATE rounds SET failure = 'key_refused' WHERE id = ?", e.claim.RoundID)
			e.store.RunOnce(t.Context())
		},
		"cancelled": func(e *pictureEnv) {
			e.store.Exec(t, "UPDATE jobs SET cancel_requested = 1 WHERE id = ?", e.job)
			if err := e.store.RecoverJobs(t.Context()); err != nil {
				t.Fatal(err)
			}
		},
		"the project deleted": func(e *pictureEnv) {
			if err := e.store.DeleteVenusProject(t.Context(), "user:alice", e.project.ID); err != nil {
				t.Fatal(err)
			}
		},
		"ended while the service was stopped": func(e *pictureEnv) {
			e.store.Exec(t, "UPDATE jobs SET state = 'done' WHERE id = ?", e.job)
			if err := e.store.RecoverJobs(t.Context()); err != nil {
				t.Fatal(err)
			}
		},
	} {
		e := planning(t, "a.mov", "b.mov")
		if _, _, _, err := e.store.TakePictures(t, "user:alice", e.job); err != nil {
			t.Fatal(err)
		}
		e.next(pictureModel)
		if err := e.store.RecoverJobs(t.Context()); err != nil {
			t.Fatal(err)
		}
		if len(e.store.PictureFiles(e.job, ".jpg")) != 8 || len(e.store.PictureFiles(e.job, ".json")) != 1 {
			t.Fatalf("%s: a job going on keeps %v", name, e.store.PictureFiles(e.job, ""))
		}
		end(e)
		if e.store.JobDirKept(e.job) {
			t.Errorf("%s: the job's directory is still there, job %s", name, e.store.Text(t, "SELECT state FROM jobs WHERE id = ?", e.job))
		}
	}
}

// A video gone or changed is not shown: the step waits for the job to look
// again, and a sheet ends the planner's asking.
func TestAVideoGoneIsNotShown(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov")
	request, _ := e.next(pictureModel)
	e.store.DropPictures(t, e.job)
	e.lib.add("asset:k:b.mov", "user:alice", "object:other", 2)
	if _, _, waits, err := e.store.TakePictures(t, "user:alice", e.job); err != nil || !waits {
		t.Fatalf("the step: waits %v, %v", waits, err)
	}
	if _, err := e.sheet(request.Key, 0); !errors.Is(err, domain.ErrRoundOver) {
		t.Fatalf("the sheet: %v", err)
	}
	for range 3 {
		e.store.RunOnce(t.Context())
	}
	if request, _ := e.next(pictureModel); request.Status != "round_over" {
		t.Fatalf("the round after the job looked again: %+v", request)
	}
}

// Nor from the frames kept: each sheet asks whether the member may still see
// its videos, and only its own.
func TestAFrameKeptIsNotShownOnceItsVideoIsGone(t *testing.T) {
	for name, change := range map[string]struct {
		do   func(e *pictureEnv)
		want error
	}{
		"in the trash":         {func(e *pictureEnv) { e.lib.trash("asset:k:b.mov") }, domain.ErrRoundOver},
		"of other content":     {func(e *pictureEnv) { e.lib.add("asset:k:b.mov", "user:alice", "object:other", 2) }, domain.ErrRoundOver},
		"not the member's now": {func(e *pictureEnv) { e.lib.set(func() { delete(e.lib.videos, "asset:k:b.mov") }) }, domain.ErrRoundOver},
		"the grant revoked": {func(e *pictureEnv) {
			granted, _ := e.lib.grantOf(e.project.ID)
			if err := e.lib.Revoke(e.t.Context(), granted.ID); err != nil {
				e.t.Fatal(err)
			}
		}, domain.ErrRoundOver},
		"the library away": {func(e *pictureEnv) { e.lib.setDown(true) }, domain.ErrPhotosUnavailable},
	} {
		t.Run(name, func(t *testing.T) {
			e := planning(t, "a.mov", "b.mov", "c.mov")
			request, _ := e.next(pictureModel)
			if _, err := e.sheet(request.Key, 0); err != nil {
				t.Fatal(err)
			}
			kept := len(e.store.PictureFiles(e.job, ".jpg"))
			change.do(e)
			if _, err := e.sheet(request.Key, 0); !errors.Is(err, change.want) {
				t.Errorf("a sheet of kept frames: %v, want %v", err, change.want)
			}
			if kept != 12 || len(e.store.PictureFiles(e.job, ".jpg")) != kept {
				t.Errorf("%d frames kept before, %d after", kept, len(e.store.PictureFiles(e.job, ".jpg")))
			}
		})
	}
}

// The photo library or the FFmpeg Worker away is said so, not a lost video;
// with no room, the frames are taken as the sheets ask.
func TestWhatKeepsAPictureFromBeingTaken(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	request, _ := e.next(pictureModel)
	e.store.DropPictures(t, e.job)
	e.frames.err = errors.New("the worker is restarting")
	if _, err := e.sheet(request.Key, 0); !errors.Is(err, domain.ErrMediaUnavailable) {
		t.Errorf("no FFmpeg Worker: %v", err)
	}
	if _, _, _, err := e.store.TakePictures(t, "user:alice", e.job); !errors.Is(err, domain.ErrMediaUnavailable) {
		t.Errorf("the step without the FFmpeg Worker: %v", err)
	}
	e.frames.err = nil
	e.store.SetRoom(false)
	if taken, _, _, err := e.store.TakePictures(t, "user:alice", e.job); err != nil || taken != 0 {
		t.Errorf("no room: %d, %v", taken, err)
	}
	if again, _ := e.next(pictureModel); again.Key != request.Key {
		t.Errorf("no room: %+v", again)
	}
	if _, err := e.sheet(request.Key, 0); err != nil || len(e.store.PictureFiles(e.job, ".jpg")) != 0 {
		t.Errorf("a sheet with no room: %v", err)
	}
	if _, err := e.store.NextPictures(t.Context(), "user:alice", e.job, e.claim.AttemptToken, "a model\n"); !errors.Is(err, domain.ErrInvalid) {
		t.Errorf("a model's name: %v", err)
	}
}

// Sheets asked for at once, their frames lost, are each whole.
func TestSheetsAskedForAtOnce(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov")
	request, _ := e.next(pictureModel)
	var asking sync.WaitGroup
	for n := range 6 {
		asking.Go(func() {
			data, err := e.store.PictureSheet(t.Context(), "user:alice", e.job, e.claim.AttemptToken, request.Key, n%2)
			if err != nil || len(data) == 0 {
				t.Errorf("sheet %d: %v", n%2, err)
			}
		})
	}
	asking.Wait()
}

// A round starts before its conversation opens, and is named once.
func TestARoundStartedWithoutAConversationIsNamedOnce(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	ctx := t.Context()
	started := e.store.Text(t, "SELECT started_at FROM rounds WHERE id = ?", e.claim.RoundID)
	e.clock.advance(time.Minute)
	name := func(ref string) error { return e.store.StartRound(ctx, "user:alice", e.claim.RoundID, ref) }
	if err := name(""); !errors.Is(err, domain.ErrRoundOver) {
		t.Fatalf("started again without a name: %v", err)
	}
	if err := name("conversation:1"); err != nil {
		t.Fatal(err)
	}
	if err := name("conversation:2"); !errors.Is(err, domain.ErrRoundOver) {
		t.Fatalf("named again: %v", err)
	}
	if got := e.store.Text(t, "SELECT run_ref || ' ' || started_at || ' ' || state FROM rounds WHERE id = ?", e.claim.RoundID); got != "conversation:1 "+started+" started" {
		t.Fatalf("the round is %s", got)
	}
	if err := e.store.EndRound(ctx, "user:alice", e.claim.RoundID, "", app.RoundComplete); err != nil {
		t.Fatal(err)
	}
	if err := name("conversation:3"); !errors.Is(err, domain.ErrRoundOver) {
		t.Fatalf("named once over: %v", err)
	}
}

// A full request of the most detailed sheets there can be is within what the
// model takes: noise, which JPEG hardly makes smaller.
func TestASheetStaysWithinItsBytes(t *testing.T) {
	noise := image.NewRGBA(image.Rect(0, 0, 512, 288))
	r := rand.New(rand.NewPCG(1, 2))
	for i := range noise.Pix {
		noise.Pix[i] = uint8(r.Uint32())
	}
	ids, cells := make([]string, domain.VenusSheetPictures), make([]image.Image, domain.VenusSheetPictures)
	for i := range ids {
		ids[i], cells[i] = fmt.Sprintf("1/%d", i+1), noise
	}
	sheet, err := app.DrawSheet(ids, cells)
	if err != nil {
		t.Fatal(err)
	}
	if len(sheet) > domain.VenusSheetBytes {
		t.Errorf("a sheet of %d bytes", len(sheet))
	}
	if _, err := jpeg.Decode(bytes.NewReader(sheet)); err != nil {
		t.Error(err)
	}
	const taken = 28_000_000 // bytes of a request the model took
	if most := domain.VenusBatchPictures / domain.VenusSheetPictures * base64.StdEncoding.EncodedLen(domain.VenusSheetBytes); most > taken {
		t.Errorf("a request of up to %d bytes", most)
	}
}
