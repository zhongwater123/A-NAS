package photos_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// fakeEmbedder is a deterministic AI Worker: the vector is derived from the
// image bytes it receives, so equal thumbnails get equal vectors.
type fakeEmbedder struct {
	mu          sync.Mutex
	model       string
	unavailable bool
	failure     error
	dimensions  int
	embedded    int
	// infos counts Info calls: each one would start the real Worker.
	infos int
}

func newFakeEmbedder() *fakeEmbedder { return &fakeEmbedder{model: "fake-1", dimensions: 4} }

func (f *fakeEmbedder) Info(context.Context) (photos.EmbedderInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.infos++
	if f.unavailable {
		return photos.EmbedderInfo{}, photos.ErrAIUnavailable
	}
	return photos.EmbedderInfo{Model: f.model, Dimensions: 4}, nil
}

func (f *fakeEmbedder) EmbedImage(_ context.Context, image *os.File) ([]float32, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failure != nil {
		return nil, f.failure
	}
	content, err := io.ReadAll(image)
	if err != nil {
		return nil, err
	}
	f.embedded++
	return f.vector(content), nil
}

func (f *fakeEmbedder) EmbedQuery(_ context.Context, text string) ([]float32, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.unavailable {
		return nil, photos.ErrAIUnavailable
	}
	return f.vector([]byte(text)), nil
}

func (f *fakeEmbedder) vector(content []byte) []float32 {
	sum := sha256.Sum256(content)
	vector := make([]float32, f.dimensions)
	for i := range vector {
		vector[i] = float32(sum[i]) / 255
	}
	return vector
}

type fakeGate struct {
	open   bool
	reason string
}

func (g *fakeGate) Open(context.Context, uint64) (bool, string) { return g.open, g.reason }

func processAI(t *testing.T, service *photos.Service, embedder photos.Embedder, gate photos.Gate) int {
	t.Helper()
	var processed int
	for {
		ok, err := service.ProcessAIJob(context.Background(), embedder, gate)
		if err != nil {
			t.Fatalf("ProcessAIJob() error = %v", err)
		}
		if !ok {
			return processed
		}
		processed++
	}
}

func aiStatus(t *testing.T, service *photos.Service, p photos.Principal) photos.AIStatus {
	t.Helper()
	status, err := service.AIStatus(context.Background(), p)
	if err != nil {
		t.Fatalf("AIStatus() error = %v", err)
	}
	return status
}

func catalogDB(t *testing.T, root string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", filepath.Join(root, "catalog.db")+"?_busy_timeout=5000")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// openAI opens the library at root, a new one unless it is given, with
// options, by a clock of its own unless they bring one.
func openAI(t *testing.T, root string, options photos.Options) *photos.Service {
	t.Helper()
	if root == "" {
		root = filepath.Join(t.TempDir(), "photos")
	}
	if options.Now == nil {
		options.Now = newClock().Now
	}
	options.DisableCapacityReserve = true
	service, err := photos.Open(root, options)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service
}

// change edits the Catalog behind the service's back.
func change(t *testing.T, db *sql.DB, statement string, args ...any) {
	t.Helper()
	if _, err := db.Exec(statement, args...); err != nil {
		t.Fatal(err)
	}
}

// stored reads rows of the Catalog as text: a row's values joined by "|",
// the rows by "; ".
func stored(t *testing.T, db *sql.DB, query string, args ...any) string {
	t.Helper()
	rows, err := db.Query(query, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for rows.Next() {
		values, targets := make([]sql.NullString, len(columns)), make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			t.Fatal(err)
		}
		cells := make([]string, len(values))
		for i, value := range values {
			if cells[i] = value.String; !value.Valid {
				cells[i] = "NULL"
			}
		}
		lines = append(lines, strings.Join(cells, "|"))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(lines, "; ")
}

// everythingStored is every row of the Catalog, by table.
func everythingStored(t *testing.T, db *sql.DB) map[string]string {
	t.Helper()
	tables := map[string]string{}
	for table := range strings.SplitSeq(stored(t, db, "SELECT name FROM sqlite_master WHERE type = 'table'"), "; ") {
		tables[table] = stored(t, db, "SELECT * FROM "+table)
	}
	return tables
}

// unchanged expects the Catalog to hold what it did.
func unchanged(t *testing.T, db *sql.DB, before map[string]string) {
	t.Helper()
	for table, now := range everythingStored(t, db) {
		if now != before[table] {
			t.Errorf("%s changed from %q\nto %q", table, before[table], now)
		}
	}
}

// everyPage follows a listing from its first page to its last.
func everyPage(t *testing.T, list func(cursor string) (assets []photos.Asset, next string, err error)) []photos.Asset {
	t.Helper()
	var all []photos.Asset
	cursor := ""
	for range 1000 {
		assets, next, err := list(cursor)
		if err != nil {
			t.Fatalf("the page after %d photos: %v", len(all), err)
		}
		all = append(all, assets...)
		if cursor = next; cursor == "" {
			return all
		}
	}
	t.Fatal("the listing never ends")
	return nil
}

// purgePhoto takes a photo to the trash and out of it for good.
func purgePhoto(t *testing.T, service *photos.Service, p photos.Principal, id string) {
	t.Helper()
	if _, err := service.Trash(context.Background(), p, id); err != nil {
		t.Fatal(err)
	}
	if err := service.Purge(context.Background(), p, id); err != nil {
		t.Fatal(err)
	}
}

// Every original gets one vector, made from its thumbnail. A copy shares
// it, a new model replaces it after the restart that its release brings, and
// it goes with the last photo. A member's status counts the photos they see.
func TestEveryOriginalGetsOneVector(t *testing.T) {
	service, clock, root := newService(t)
	private, shared := libraries(t, service, alice)
	bobs, _ := libraries(t, service, bob)
	embedder, gate := newFakeEmbedder(), &fakeGate{open: true}
	first := importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
	importPhoto(t, service, alice, private.ID, "", "b.png", encodePNG(2))
	importPhoto(t, service, bob, bobs.ID, "", "c.png", encodePNG(3))
	round := func(stage string, want int, vectors string) {
		t.Helper()
		if processed := processAI(t, service, embedder, gate); processed != want {
			t.Fatalf("%s: processed %d AI jobs, want %d", stage, processed, want)
		}
		if got := stored(t, catalogDB(t, root), "SELECT model, COUNT(*) FROM embeddings GROUP BY model"); got != vectors {
			t.Fatalf("%s: vectors by model = %q, want %q", stage, got, vectors)
		}
	}
	status := func(stage string, p photos.Principal, want photos.AIStatus) {
		t.Helper()
		if got := aiStatus(t, service, p); got != want {
			t.Fatalf("%s: %s sees %+v, want %+v", stage, p.UserID, got, want)
		}
	}

	round("without thumbnails", 0, "")
	processAll(t, service)
	status("with thumbnails", alice, photos.AIStatus{State: photos.AIIdle, Model: "fake-1", Pending: 2})
	round("with thumbnails", 3, "fake-1|3")
	status("with vectors", alice, photos.AIStatus{State: photos.AIIdle, Model: "fake-1", Ready: 2})
	status("with vectors", bob, photos.AIStatus{State: photos.AIIdle, Model: "fake-1", Ready: 1})

	twin := importPhoto(t, service, alice, shared.ID, "", "a copy.png", encodePNG(1))
	processAll(t, service)
	round("a copy", 0, "fake-1|3")

	embedder.model = "fake-2"
	_ = service.Close()
	service = openService(t, root, clock.Now)
	round("a new model", 3, "fake-2|3")

	purgePhoto(t, service, alice, first.ID)
	round("one of two copies purged", 0, "fake-2|3")
	purgePhoto(t, service, alice, twin.ID)
	round("both copies purged", 0, "fake-2|2")
	status("after the purges", alice, photos.AIStatus{State: photos.AIIdle, Model: "fake-2", Ready: 1})
}

func TestAIWaitsForTheGateAndTheWorkerWithoutSpendingAttempts(t *testing.T) {
	service, clock, root := newService(t)
	private, _ := libraries(t, service, alice)
	embedder, gate := newFakeEmbedder(), &fakeGate{reason: "foreground"}
	importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
	processAll(t, service)
	waits := func(stage string, want photos.AIStatus) {
		t.Helper()
		if processed := processAI(t, service, embedder, gate); processed != 0 {
			t.Fatalf("%s: processed %d AI jobs", stage, processed)
		}
		if got := aiStatus(t, service, alice); got != want {
			t.Fatalf("%s: status = %+v, want %+v", stage, got, want)
		}
	}
	waits("the gate is closed", photos.AIStatus{State: photos.AIPaused, Reason: "foreground", Pending: 1, Clusters: photos.ClustersPreparing})
	gate.open, embedder.unavailable = true, true
	waits("without a Worker", photos.AIStatus{State: photos.AIUnavailable, Pending: 1, Clusters: photos.ClustersPreparing})

	// The Worker goes away between describing itself and embedding, more
	// often than a job has attempts.
	embedder.unavailable, embedder.failure = false, photos.ErrAIUnavailable
	for range 5 {
		processAI(t, service, embedder, gate)
		clock.Advance(2 * time.Minute)
	}
	if state, attempts, _ := jobState(t, root, "embedding/v1"); state != "pending" || attempts != 0 {
		t.Fatalf("the job after an absent Worker = %s with %d attempts, want pending with none", state, attempts)
	}
	embedder.failure = nil
	if processed := processAI(t, service, embedder, gate); processed != 1 {
		t.Fatalf("processed %d AI jobs once the Worker returned, want 1", processed)
	}
}

// answeringEmbedder is a Worker that answers every image alike.
type answeringEmbedder struct {
	*fakeEmbedder
	vector []float32
	err    error
}

func (a answeringEmbedder) EmbedImage(context.Context, *os.File) ([]float32, error) {
	return a.vector, a.err
}

// An answer that is no vector ends as a failure the status counts: at once
// when another try would answer the same, after three tries when not.
func TestAnswersWithoutAVectorEndAsFailures(t *testing.T) {
	for name, test := range map[string]struct {
		answer   answeringEmbedder
		attempts int
		class    string
	}{
		"rejected":     {answeringEmbedder{err: photos.ErrAIRejected}, 1, "undecodable"},
		"Worker died":  {answeringEmbedder{err: errors.New("worker died")}, 3, "io"},
		"wrong size":   {answeringEmbedder{vector: []float32{1, 0, 0}}, 1, "invalid_result"},
		"not a number": {answeringEmbedder{vector: []float32{1, 0, 0, float32(math.NaN())}}, 1, "invalid_result"},
	} {
		t.Run(name, func(t *testing.T) {
			service, clock, root := newService(t)
			private, _ := libraries(t, service, alice)
			importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
			processAll(t, service)
			test.answer.fakeEmbedder = newFakeEmbedder()
			for range 5 {
				processAI(t, service, test.answer, &fakeGate{open: true})
				clock.Advance(10 * time.Minute)
			}
			if state, attempts, class := jobState(t, root, "embedding/v1"); state != "failed" || attempts != test.attempts || class != test.class {
				t.Errorf("the job = %s, %d attempts, %q; want failed, %d, %q", state, attempts, class, test.attempts, test.class)
			}
			if status := aiStatus(t, service, alice); status.Failed != 1 || status.Pending != 0 || status.Ready != 0 {
				t.Errorf("status = %+v, want one failure", status)
			}
			if got := stored(t, catalogDB(t, root), "SELECT COUNT(*) FROM embeddings"); got != "0" {
				t.Errorf("stored %s vectors", got)
			}
		})
	}
}

// Any call starts the Worker and keeps it from exiting, so rounds without
// work make none: they do not notice a new model. A search, which asks the
// Worker anyway, does and queues the vectors again.
func TestAnIdleRunnerLeavesTheWorkerAlone(t *testing.T) {
	embedder, gate := newFakeEmbedder(), &fakeGate{open: true}
	service := openAI(t, "", photos.Options{AI: embedder})
	private, _ := libraries(t, service, alice)
	importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
	processAll(t, service)
	processAI(t, service, embedder, gate)

	asked := embedder.infos
	embedder.model = "fake-2"
	for range 3 {
		if processed := processAI(t, service, embedder, gate); processed != 0 {
			t.Fatalf("processed %d AI jobs without work", processed)
		}
	}
	if embedder.infos != asked {
		t.Fatalf("idle rounds asked the Worker %d times", embedder.infos-asked)
	}
	search(t, service, alice, "cat")
	if processed := processAI(t, service, embedder, gate); processed != 1 {
		t.Fatalf("processed %d AI jobs after a search met the new model, want 1", processed)
	}
}
