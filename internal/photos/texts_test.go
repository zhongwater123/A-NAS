package photos_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/textroute"
)

// readingEmbedder is the colour Worker with a text reader and no detection
// models: every photo it is asked to read is a receipt, or the document set,
// whose fields it reads with a template. Its release frees the reader, as the
// Worker's does.
type readingEmbedder struct {
	*colorEmbedder
	mu    sync.Mutex
	model string
	reads []string
	// text and answer, when set, are the whole text and the fields' answer
	// in place of the receipt's.
	text, answer string
	// fieldsFinish is how the fields' answer ends; "stop" when empty.
	fieldsFinish string
	// failure, when set, is what every reading fails with.
	failure  error
	released []bool
	// during, when set, runs in each reading with its context.
	during func(context.Context)
}

func newReadingEmbedder() *readingEmbedder {
	return &readingEmbedder{colorEmbedder: &colorEmbedder{}, model: "reader-1"}
}

func (r *readingEmbedder) DetectObjects(context.Context, *os.File) (string, []photos.Box, error) {
	return "", nil, errors.New("no detector")
}

func (r *readingEmbedder) Release(_ context.Context, all bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.released = append(r.released, all)
	return nil
}

func (r *readingEmbedder) releases() []bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]bool(nil), r.released...)
}

func (r *readingEmbedder) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	info, err := r.colorEmbedder.Info(ctx)
	r.mu.Lock()
	defer r.mu.Unlock()
	info.OCR, info.OCRMemoryBytes = r.model, 1<<30
	return info, err
}

func (r *readingEmbedder) ReadText(ctx context.Context, _ *os.File, schema json.RawMessage) (string, photos.Reading, error) {
	r.mu.Lock()
	r.reads = append(r.reads, string(schema))
	model, during, finish, failure, text, answer := r.model, r.during, r.fieldsFinish, r.failure, r.text, r.answer
	r.mu.Unlock()
	if during != nil {
		during(ctx)
	}
	if err := errors.Join(failure, ctx.Err()); err != nil {
		return "", photos.Reading{}, err
	}
	if text == "" {
		text, answer = "某某超市\n2024年05月06日\n合计 ¥35.50\n实收 50.00", `{"商户": "某某超市", "日期": "2024年05月06日", "合计": "¥35.80"}`
	}
	if schema == nil {
		return model, photos.Reading{Text: text, Finish: "stop"}, nil
	}
	if finish == "" {
		finish = "stop"
	}
	return model, photos.Reading{Text: answer, Finish: finish, Tokens: []photos.TokenProb{{Token: answer}}}, nil
}

// redRoute reads the text of red photos for the colour embedder: red stands
// for the documents the real route finds.
func redRoute(t *testing.T, model string) *textroute.Route {
	t.Helper()
	route, err := textroute.Parse([]byte(`{"model": "` + model + `", "queries": ["红色"], "threshold": 0.9}`))
	if err != nil {
		t.Fatal(err)
	}
	return &route
}

func routeService(t *testing.T, root string, embedder photos.Embedder, route *textroute.Route) *photos.Service {
	t.Helper()
	return openAI(t, root, photos.Options{AI: embedder, Labels: colourLabels(t, "other"), TextRoute: route})
}

// textLibrary is a library of alice's whose red photo is a document.
type textLibrary struct {
	service         *photos.Service
	embedder        *readingEmbedder
	root            string
	private, shared photos.Library
	document, sea   photos.Asset
}

// newTextLibrary has embedder's document and a photo without text in alice's
// private library, neither looked at yet.
func newTextLibrary(t *testing.T, embedder *readingEmbedder) *textLibrary {
	t.Helper()
	l := &textLibrary{embedder: embedder, root: filepath.Join(t.TempDir(), "photos")}
	l.service = routeService(t, l.root, embedder, redRoute(t, "colour-1"))
	libraries(t, l.service, namedBob)
	l.private, l.shared = libraries(t, l.service, namedAlice)
	l.document = importPhoto(t, l.service, namedAlice, l.private.ID, "", "document.png", red)
	l.sea = importPhoto(t, l.service, namedAlice, l.private.ID, "", "sea.png", blue)
	return l
}

func (l *textLibrary) read(t *testing.T) {
	t.Helper()
	index(t, l.service, l.embedder)
}

// restart starts the service again, as a release does, and lets it work.
func (l *textLibrary) restart(t *testing.T) {
	t.Helper()
	_ = l.service.Close()
	l.service = routeService(t, l.root, l.embedder, redRoute(t, "colour-1"))
	if _, err := l.service.RecoverJobs(context.Background()); err != nil {
		t.Fatal(err)
	}
	l.read(t)
}

// readers lists the model of every reading kept.
func (l *textLibrary) readers(t *testing.T) string {
	t.Helper()
	return stored(t, catalogDB(t, l.root), "SELECT model FROM texts")
}

// fieldNamed returns a field of a photo's text.
func fieldNamed(t *testing.T, text photos.PhotoText, name string) photos.TextField {
	t.Helper()
	for _, field := range text.Fields {
		if field.Name == name {
			return field
		}
	}
	t.Fatalf("no field %s in %+v", name, text)
	return photos.TextField{}
}

// A photo whose vector looks like text waits to be read, and each member's
// status counts those they can see.
func TestPhotosWhoseVectorLooksLikeTextAreQueuedForReading(t *testing.T) {
	embedder := &colorEmbedder{}
	service := routeService(t, "", embedder, redRoute(t, "colour-1"))
	alicePrivate, shared := libraries(t, service, namedAlice)
	bobPrivate, _ := libraries(t, service, namedBob)
	if status := aiStatus(t, service, namedAlice); status.TextPhotos != nil || status.Texts != nil {
		t.Fatalf("status before the route's queries have vectors = %+v, want no word of text", status)
	}
	receipt := importPhoto(t, service, namedAlice, alicePrivate.ID, "", "receipt.png", red)
	importPhoto(t, service, namedAlice, alicePrivate.ID, "", "crimson.png", solidPNG(250, 5, 5))
	importPhoto(t, service, namedAlice, alicePrivate.ID, "", "sea.png", blue)
	importPhoto(t, service, namedBob, shared.ID, "", "shared.png", solidPNG(240, 10, 10))
	importPhoto(t, service, namedBob, bobPrivate.ID, "", "bob.png", solidPNG(230, 20, 20))
	index(t, service, embedder)

	if !slices.Equal(embedder.queries, []string{"红色"}) {
		t.Fatalf("queries encoded = %v, want the route's once", embedder.queries)
	}
	for p, want := range map[*photos.Principal]int{&namedAlice: 3, &namedBob: 2} {
		status := aiStatus(t, service, *p)
		if status.TextPhotos == nil || *status.TextPhotos != want || *status.Texts != (photos.TextProgress{Queued: want}) {
			t.Errorf("%s's status = %v of %+v, want %d queued", p.Username, status.TextPhotos, status.Texts, want)
		}
	}
	if details, err := service.Get(context.Background(), namedAlice, receipt.ID); err != nil || details.Text != photos.TextQueued {
		t.Errorf("the receipt's details: Text = %q, %v; want queued", details.Text, err)
	}
}

// Vectors stored before the route applied are routed once it does.
func TestVectorsStoredEarlierAreRoutedOnce(t *testing.T) {
	embedder, root := &colorEmbedder{}, filepath.Join(t.TempDir(), "photos")
	service := routeService(t, root, embedder, redRoute(t, "another-model"))
	private, _ := libraries(t, service, namedAlice)
	importPhoto(t, service, namedAlice, private.ID, "", "receipt.png", red)
	importPhoto(t, service, namedAlice, private.ID, "", "sea.png", blue)
	index(t, service, embedder)
	if status := aiStatus(t, service, namedAlice); status.Texts != nil {
		t.Fatalf("texts with a route for another model = %+v, want absent", status.Texts)
	}
	_ = service.Close()

	service = routeService(t, root, embedder, redRoute(t, "colour-1"))
	index(t, service, embedder)
	if status := aiStatus(t, service, namedAlice); status.Texts == nil || *status.Texts != (photos.TextProgress{Queued: 1}) {
		t.Fatalf("texts once the route applies = %+v, want the red photo queued", status.Texts)
	}
}

func TestRoutedPhotosAreReadTypedAndChecked(t *testing.T) {
	l := newTextLibrary(t, newReadingEmbedder())
	l.read(t)
	// The total was not in the whole text, which said 35.50: a person looks.
	want := "reader-1|receipt|某某超市\n2024年05月06日\n合计 ¥35.50\n实收 50.00|stop|" +
		`{"合计":"¥35.80","商户":"某某超市","日期":"2024年05月06日"}|` +
		`{"合计":{"passed":false,"reasons":["not_in_text"]},"商户":{"passed":true},"日期":{"passed":true}}`
	if got := stored(t, catalogDB(t, l.root), "SELECT model, kind, text, finish, fields, checks FROM texts"); got != want {
		t.Fatalf("readings = %s\nwant the document's alone, %s", got, want)
	}
	// The whole text, then the receipt's fields with its template.
	if len(l.embedder.reads) != 2 || l.embedder.reads[0] != "" || l.embedder.reads[1] == "" {
		t.Errorf("reads = %q, want one without a template and one with", l.embedder.reads)
	}
	// With nothing left to read, the reader is freed.
	if releases := l.embedder.releases(); !slices.Equal(releases, []bool{false}) {
		t.Errorf("releases = %v, want the reader freed once", releases)
	}
	// The details say which photo has text, so that the viewer asks for it.
	for asset, want := range map[string]string{l.document.ID: photos.TextRead, l.sea.ID: ""} {
		if details, err := l.service.Get(context.Background(), namedAlice, asset); err != nil || details.Text != want {
			t.Errorf("Get(%s).Text = %q, %v; want %q", asset, details.Text, err, want)
		}
	}
	if status := aiStatus(t, l.service, namedAlice); *status.TextPhotos != 1 || *status.Texts != (photos.TextProgress{Read: 1}) {
		t.Errorf("text progress = %+v, want the document read", status.Texts)
	}

	// A new reader, which comes with a new release, reads the photo again.
	l.embedder.model = "reader-2"
	l.restart(t)
	if got := l.readers(t); got != "reader-2" {
		t.Errorf("readers after the new one = %q", got)
	}
}

func TestAReadingStopsWhenTheGateClosesAndKeepsItsAttempt(t *testing.T) {
	for reason, wantReleases := range map[string][]bool{
		// Processor pressure passes within seconds: the reader stays loaded.
		"cpu_pressure": nil,
		// Memory pressure frees the whole Worker.
		"memory_pressure": {true},
	} {
		t.Run(reason, func(t *testing.T) {
			l := newTextLibrary(t, newReadingEmbedder())
			gate := &switchGate{open: true}
			l.embedder.during = func(ctx context.Context) {
				gate.set(false, reason)
				<-ctx.Done()
			}
			processAll(t, l.service)
			processAI(t, l.service, l.embedder, gate)
			if state, attempts, _ := jobState(t, l.root, "ocr/v1"); state != "pending" || attempts != 0 || l.readers(t) != "" {
				t.Fatalf("the stopped reading's job is %s after %d attempts, want pending after none", state, attempts)
			}
			if status := aiStatus(t, l.service, namedAlice); status.State != photos.AIPaused || status.Reason != reason {
				t.Fatalf("status = %s (%s), want paused (%s)", status.State, status.Reason, reason)
			}
			if releases := l.embedder.releases(); !slices.Equal(releases, wantReleases) {
				t.Fatalf("releases = %v, want %v", releases, wantReleases)
			}

			gate.set(true, "")
			l.embedder.during = nil
			processAI(t, l.service, l.embedder, gate)
			if got := l.readers(t); got != "reader-1" {
				t.Fatalf("readers once the gate opened = %q", got)
			}
		})
	}
}

// A fields' answer cut off keeps the text, and no field of it passes. One
// that does not say whether it is whole gives no reading to keep (#365).
func TestAnAnswerNotKnownToBeWholeIsNotTrusted(t *testing.T) {
	for finish, want := range map[string]struct{ checks, job string }{
		"length": {`{"合计":{"passed":false,"reasons":["not_in_text","unfinished"]},"商户":{"passed":false,"reasons":["unfinished"]},` +
			`"日期":{"passed":false,"reasons":["unfinished"]}}`, ""},
		"unknown": {"", "failed|invalid_result"},
	} {
		l := newTextLibrary(t, newReadingEmbedder())
		l.embedder.fieldsFinish = finish
		l.read(t)
		db := catalogDB(t, l.root)
		if got := stored(t, db, "SELECT checks FROM texts"); got != want.checks {
			t.Errorf("%s: checks = %s\nwant %s", finish, got, want.checks)
		}
		if got := stored(t, db, "SELECT state, error_class FROM jobs WHERE derivation = 'ocr/v1'"); got != want.job {
			t.Errorf("%s: jobs left = %q, want %q", finish, got, want.job)
		}
	}
}

// A reading that failed is not tried again on every start: it fails where
// the reader fails on that photo, and each try takes minutes. A reader the
// photo service has not seen before tries it again.
func TestAFailedReadingWaitsForANewReader(t *testing.T) {
	l := newTextLibrary(t, newReadingEmbedder())
	l.embedder.failure = errors.New("llama-server failed mid-answer")
	l.read(t)
	// Its attempts used up.
	db := catalogDB(t, l.root)
	change(t, db, "UPDATE jobs SET state = 'failed' WHERE derivation = 'ocr/v1' AND error_class = 'io'")
	if status := aiStatus(t, l.service, namedAlice); *status.Texts != (photos.TextProgress{Failed: 1}) {
		t.Fatalf("text progress = %+v, want one failed", status.Texts)
	}
	l.embedder.failure = nil
	l.restart(t)
	if got := stored(t, db, "SELECT state, error_class FROM jobs WHERE derivation = 'ocr/v1'"); got != "failed|io" {
		t.Fatalf("after a restart the reading is %q, want still failed", got)
	}
	l.embedder.model = "reader-2"
	l.restart(t)
	if got := l.readers(t); got != "reader-2" {
		t.Fatalf("readers with a new one = %q", got)
	}
}

// Turning a library's reading off clears what was read there and nothing is
// read for it any more; a copy in a library that reads is. On again, the
// photo is read again and a correction made before stands.
func TestTurningReadingOffClearsReadingsAndKeepsCorrections(t *testing.T) {
	ctx := context.Background()
	l := newTextLibrary(t, newReadingEmbedder())
	l.read(t)
	if _, err := l.service.CorrectText(ctx, namedAlice, l.document.ID, "合计", "¥35.50"); err != nil {
		t.Fatal(err)
	}
	// Only the owner of a private library, an administrator for the shared one.
	if _, err := l.service.SetTexts(ctx, namedAlice, l.shared.ID, false); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("a member turning the shared library off: error = %v", err)
	}
	// Both switches in one request, in one transaction.
	off := false
	library, err := l.service.SetSwitches(ctx, namedAlice, l.private.ID, photos.LibrarySwitches{People: &off, Texts: &off})
	if err != nil || library.Texts || library.People {
		t.Fatalf("SetSwitches(people and texts off) = %+v, %v", library, err)
	}
	// A photo routed while no library that reads holds it.
	late := importPhoto(t, l.service, namedAlice, l.private.ID, "", "late.png", solidPNG(250, 5, 5))
	for _, stage := range []string{"at once", "after more work"} {
		if got := stored(t, catalogDB(t, l.root), "SELECT (SELECT COUNT(*) FROM texts), (SELECT COUNT(*) FROM text_corrections)"); got != "0|1" {
			t.Fatalf("readings and corrections with reading off, %s = %s, want 0|1", stage, got)
		}
		l.read(t)
	}
	if text, err := l.service.Text(ctx, namedAlice, l.document.ID); err != nil || text.Status != photos.TextOff {
		t.Fatalf("Text() while off = %+v, %v", text, err)
	}
	copied, err := l.service.Copy(ctx, namedAlice, late.ID, l.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	l.read(t)
	if text, err := l.service.Text(ctx, namedBob, copied.ID); err != nil || text.Status != photos.TextRead {
		t.Fatalf("Text() of the copy in the shared library = %+v, %v", text, err)
	}

	if _, err := l.service.SetTexts(ctx, namedAlice, l.private.ID, true); err != nil {
		t.Fatal(err)
	}
	l.read(t)
	text, err := l.service.Text(ctx, namedAlice, l.document.ID)
	if err != nil {
		t.Fatal(err)
	}
	if total := fieldNamed(t, text, "合计"); total.Value != "¥35.50" || total.Read != "¥35.80" || total.Correction == nil {
		t.Fatalf("合计 after turning on again = %+v", total)
	}
}
