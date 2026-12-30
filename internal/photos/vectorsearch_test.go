package photos_test

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/vectorindex"
	"github.com/zhongwater123/A-NAS/internal/vectorindex/vectorindextest"
)

// fallbacks records why ranking read the Catalog instead of the index.
type fallbacks struct {
	mu      sync.Mutex
	reasons []string
}

func (f *fallbacks) record(reason string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reasons = append(f.reasons, fmt.Sprint(reason, err))
}

func (f *fallbacks) take() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	taken := f.reasons
	f.reasons = nil
	return taken
}

func queryLimits(queries []vectorindex.Query) []int {
	limits := make([]int, len(queries))
	for i, query := range queries {
		limits[i] = query.Limit
	}
	return limits
}

// answers is everything the read paths answer alice, every page of it, by
// what was asked: photos by name, which no two of them share, and what the
// first page of a search says of the whole.
func answers(t *testing.T, service *photos.Service, similarTo []string, imageSearch string) map[string]string {
	t.Helper()
	ctx := context.Background()
	all := map[string]string{}
	// 小票 finds the photos with text; png every name, p01 a few.
	for _, query := range []string{"红", "绿色的手机", "手机", "蓝色", "猫", "手机壳", "傍晚在海边散步时用手机拍下的日落",
		"小票", "png", "p01"} {
		var groups string
		found := everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
			page, err := service.Search(ctx, alice, photos.SearchRequest{Query: query, Cursor: cursor, Limit: 97})
			if cursor == "" {
				groups = fmt.Sprintf("closest %d, names %d, texts %d, objects %+v", page.Closest, page.Names, page.Texts, page.Objects)
			}
			return page.Assets, page.Next, err
		})
		all["search "+query] = groups + fmt.Sprint(names(found))
	}
	for _, id := range similarTo {
		all["similar to "+id] = fmt.Sprint(names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
			page, err := service.Similar(ctx, alice, id, photos.SimilarRequest{Cursor: cursor, Limit: 89})
			return page.Assets, page.Next, err
		})))
	}
	if imageSearch != "" {
		all["image search"] = fmt.Sprint(names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
			page, err := service.ImageSearchResults(ctx, alice, imageSearch, photos.SimilarRequest{Cursor: cursor, Limit: 83})
			return page.Assets, page.Next, err
		})))
	}
	counts, ready, err := service.LabelCounts(ctx, alice, "")
	if err != nil || !ready {
		t.Fatalf("LabelCounts() = %v, %v", ready, err)
	}
	all["label counts"] = fmt.Sprintf("%+v", counts)
	all["red cluster"] = fmt.Sprint(names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
		page, err := service.LabelPhotos(ctx, alice, "red", "", cursor, 50)
		return page.Assets, page.Next, err
	})))
	return all
}

func compareAnswers(t *testing.T, stage string, got, want map[string]string) {
	t.Helper()
	for asked := range want {
		if got[asked] != want[asked] {
			t.Errorf("%s: %s through the index = %.3000s\nfrom the Catalog %.3000s", stage, asked, got[asked], want[asked])
		}
	}
}

// Ranking through the index gives what ranking the Catalog's vectors gives:
// the same photos in the same order on every page, the same groups and the
// same clusters, also while photos wait to be indexed and when the index
// cannot answer.
func TestTheIndexRanksAsTheCatalogDoes(t *testing.T) {
	ctx := context.Background()
	vectors := vectorindex.New(vectorindextest.Start(t).Socket, vectorindex.Options{})
	t.Cleanup(func() { _ = vectors.Close() })
	worker, fell := &colorDetector{colorEmbedder: &colorEmbedder{}, model: "detector-1"}, &fallbacks{}
	root := filepath.Join(t.TempDir(), "photos")
	service := openAI(t, root, photos.Options{AI: worker, Objects: phonesAndCats(t, "detector-1", 0.6),
		Labels: colourLabels(t, "colour-1"), Vectors: vectors, OnVectorFallback: fell.record})
	private, shared := libraries(t, service, alice)
	// More photos than search keeps by similarity, each of a colour of its
	// own; some are in both libraries, and some have text, which places them
	// apart from their similarity.
	var imported []photos.Asset
	for i := range 620 {
		content := solidPNG(uint8(i*37%251), uint8(i*91%241), uint8(i*53%239))
		name, library, other := fmt.Sprintf("p%03d.png", i), private.ID, shared.ID
		if i%50 == 0 {
			name = "手机壳" + name
		}
		if i%7 == 0 {
			library, other = other, library
		}
		imported = append(imported, importPhoto(t, service, alice, library, "", name, content))
		if i%31 == 0 {
			importPhoto(t, service, alice, other, "", "copy-"+name, content)
		}
	}
	index(t, service, worker)
	syncAll(t, service, vectors)
	var similarTo []string
	db := catalogDB(t, root)
	for i, asset := range imported {
		if i%101 == 0 {
			similarTo = append(similarTo, asset.ID)
		}
		if i%13 == 5 {
			change(t, db, `INSERT INTO texts(object_id, model, kind, text, finish, fields, checks, created_at)
SELECT object_id, 'ocr-1', 'plain', '超市小票 合计 128.00', 'stop', '{}', '[]', '2026-11-06T00:00:00.000000000Z'
FROM assets WHERE id = ?`, asset.ID)
		}
	}
	imageSearch := searchByImage(t, service, alice, solidPNG(200, 40, 40))

	compare := func(stage string) {
		t.Helper()
		photos.UseVectorIndex(service, nil)
		want := answers(t, service, similarTo, imageSearch)
		photos.UseVectorIndex(service, vectors)
		compareAnswers(t, stage, answers(t, service, similarTo, imageSearch), want)
		// Asking the index for no more than it needs makes it ask again
		// below the cut for what a bonus could lift above it.
		defer photos.SetIndexOverfetch(0)()
		compareAnswers(t, stage+", no overfetch", answers(t, service, similarTo, imageSearch), want)
		// Search keeps 500 photos by similarity: the cut is where the index
		// could go wrong.
		if strings.Count(want["search 蓝色"], ".png") < 500 || want["red cluster"] == "[]" || strings.Contains(want["search 小票"], "texts 0") {
			t.Fatalf("%s: the library is too small to tell: 蓝色 %.100s, 小票 %.100s, red cluster %.100s", stage,
				want["search 蓝色"], want["search 小票"], want["red cluster"])
		}
	}
	compare("synced")
	// Photos the outbox queues are scored from the Catalog beside the index.
	for i := range 5 {
		importPhoto(t, service, alice, private.ID, "", fmt.Sprintf("late%d.png", i), solidPNG(250, uint8(10+i), 3))
	}
	index(t, service, worker)
	if _, err := service.Trash(ctx, alice, imported[3].ID); err != nil {
		t.Fatal(err)
	}
	compare("queued")
	if reasons := fell.take(); len(reasons) != 0 {
		t.Fatalf("with an index in line or nearly so, ranking read the Catalog: %v", reasons)
	}
	syncAll(t, service, vectors)
	if err := vectors.DeleteCollection(ctx, imagesCollection(t, vectors)); err != nil {
		t.Fatal(err)
	}
	compare("collection lost")
	if reasons := fell.take(); len(reasons) == 0 || !strings.Contains(reasons[0], "no such collection") {
		t.Fatalf("without the collection, ranking read the Catalog for %v", reasons)
	}
}

// Ranking says why it reads the Catalog when the index cannot answer for
// the model, and either way finds the same.
func TestRankingSaysWhyItReadsTheCatalog(t *testing.T) {
	vectors := vectorindex.New(vectorindextest.Start(t).Socket, vectorindex.Options{})
	t.Cleanup(func() { _ = vectors.Close() })
	worker, fell, clock := &colorEmbedder{}, &fallbacks{}, newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service := openAI(t, root, photos.Options{Now: clock.Now, AI: worker, Labels: colourLabels(t, "colour-1"),
		Vectors: vectors, OnVectorFallback: fell.record})
	private, _ := libraries(t, service, alice)
	var imported []photos.Asset
	for i := range 73 {
		imported = append(imported, importPhoto(t, service, alice, private.ID, "", fmt.Sprintf("red%03d.png", i), solidPNG(250, uint8(i), 5)))
	}
	index(t, service, worker)
	for _, stage := range []struct {
		name    string
		prepare func()
		reasons []string
	}{
		{"before the first sync", func() {}, []string{"the vector index has no collection for the model<nil>"}},
		{"synced", func() { syncAll(t, service, vectors) }, nil},
		// The index still holds the 70 photos most like the red label, more
		// than it is first asked for: what fills its answer may not be found.
		{"most of the best trashed", func() {
			for _, asset := range imported[:70] {
				if _, err := service.Trash(context.Background(), alice, asset.ID); err != nil {
					t.Fatal(err)
				}
			}
		}, nil},
		// One more than ranking scores beside the index's answer.
		{"many waiting", func() {
			change(t, catalogDB(t, root), `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2001)
INSERT INTO vector_outbox(object_id) SELECT 'object:waiting-' || i FROM n`)
		}, []string{"too many photos wait for the vector index<nil>"}},
	} {
		stage.prepare()
		photos.UseVectorIndex(service, nil)
		want := answers(t, service, nil, "")
		photos.UseVectorIndex(service, vectors)
		compareAnswers(t, stage.name, answers(t, service, nil, ""), want)
		if reasons := fell.take(); !slices.Equal(reasons, stage.reasons) {
			t.Errorf("%s: ranking read the Catalog for %q, want %q once", stage.name, reasons, stage.reasons)
		}
		// A reason is reported again after a while.
		clock.Advance(time.Hour)
	}
}

// memoryIndex is a vector index in memory, for tests in a synctest bubble.
// fail, when set, says how it answers a question by the question's number;
// asked and prepared count the questions and the requests to start.
type memoryIndex struct {
	photos.VectorIndex
	mu              sync.Mutex
	collections     map[string]map[string]vectorindex.Point
	fail            func(question int) error
	asked, prepared int
}

func (m *memoryIndex) Collections(context.Context) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var names []string
	for name := range m.collections {
		names = append(names, name)
	}
	return names, nil
}

func (m *memoryIndex) CreateCollection(_ context.Context, collection vectorindex.Collection) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.collections[collection.Name] = map[string]vectorindex.Point{}
	return nil
}

func (m *memoryIndex) DeleteCollection(_ context.Context, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.collections, name)
	return nil
}

func (m *memoryIndex) Upsert(_ context.Context, collection string, points []vectorindex.Point) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, point := range points {
		m.collections[collection][point.Key] = point
	}
	return nil
}

func (m *memoryIndex) Delete(_ context.Context, collection string, keys []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, key := range keys {
		delete(m.collections[collection], key)
	}
	return nil
}

func (m *memoryIndex) SearchBatch(_ context.Context, collection string, queries []vectorindex.Query) ([][]vectorindex.Hit, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.asked++
	if m.fail != nil {
		if err := m.fail(m.asked); err != nil {
			return nil, err
		}
	}
	points, ok := m.collections[collection]
	if !ok {
		return nil, vectorindex.ErrNoCollection
	}
	found := make([][]vectorindex.Hit, len(queries))
	for i, query := range queries {
		for key, point := range points {
			hit := vectorindex.Hit{Key: key}
			for d, value := range point.Vector {
				hit.Score += value * query.Vector[d]
			}
			within := slices.ContainsFunc(point.Keywords[query.Scope.Field], func(value string) bool { return slices.Contains(query.Scope.Values, value) })
			if within && (query.Floor == nil || hit.Score >= *query.Floor) {
				found[i] = append(found[i], hit)
			}
		}
		slices.SortFunc(found[i], func(a, b vectorindex.Hit) int { return cmp.Compare(b.Score, a.Score) })
		found[i] = found[i][:min(len(found[i]), query.Limit)]
	}
	return found, nil
}

func (m *memoryIndex) Scan(_ context.Context, collection string, _ []string, visit func(vectorindex.Entry) error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for key, point := range m.collections[collection] {
		if err := visit(vectorindex.Entry{Key: key, Keywords: point.Keywords}); err != nil {
			return err
		}
	}
	return nil
}

func (m *memoryIndex) Prepare(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.prepared++
	return nil
}

// memoryIndexed opens a library of three photos of alice's that ranks
// through an index in memory, in line with it.
func memoryIndexed(t *testing.T) (*photos.Service, *memoryIndex, *clocktest.Clock, *fallbacks) {
	t.Helper()
	vectors := &memoryIndex{collections: map[string]map[string]vectorindex.Point{}}
	embedder, clock, fell := newFakeEmbedder(), newClock(), &fallbacks{}
	service := openAI(t, "", photos.Options{Now: clock.Now, AI: embedder, Vectors: vectors, OnVectorFallback: fell.record})
	private, _ := libraries(t, service, alice)
	for shade := range uint8(3) {
		importPhoto(t, service, alice, private.ID, "", "p.png", encodePNG(shade+1))
	}
	index(t, service, embedder)
	syncAll(t, service, vectors)
	return service, vectors, clock, fell
}

// findsAll searches and expects the three photos, wherever they are ranked.
func findsAll(t *testing.T, service *photos.Service) {
	t.Helper()
	if page := search(t, service, alice, "猫"); !page.Semantic || len(page.Assets) != 3 {
		t.Fatalf("Search() = %v, semantic %v; want the three photos by meaning", names(page.Assets), page.Semantic)
	}
}

// Requests start the index ahead of a search, but not each one of them.
func TestPreparingTheIndexIsSpaced(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, vectors, _, _ := memoryIndexed(t)
		for want := 1; want <= 2; want++ {
			for range 5 {
				service.PrepareVectors()
			}
			synctest.Wait()
			if vectors.prepared != want {
				t.Fatalf("prepared %d times, want %d", vectors.prepared, want)
			}
			time.Sleep(20 * time.Second)
		}
	})
}

// An index that fails is left alone for a while, longer after each failure
// in a row up to half an hour: searches read the Catalog meanwhile, without
// waiting for the index or starting it.
func TestAFailingIndexIsLeftAloneForAWhile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, vectors, clock, fell := memoryIndexed(t)
		vectors.fail = func(int) error { return errors.New("the index is broken") }
		asked := func(wait time.Duration, want int) {
			t.Helper()
			clock.Advance(wait)
			findsAll(t, service)
			if vectors.asked != want {
				t.Fatalf("%v later the index was asked %d times in all, want %d", wait, vectors.asked, want)
			}
		}
		asked(0, 1)
		if reasons := fell.take(); !slices.Equal(reasons, []string{"the vector index failedthe index is broken"}) {
			t.Errorf("fallbacks = %v, want the failure", reasons)
		}
		service.PrepareVectors()
		synctest.Wait()
		if vectors.prepared != 0 {
			t.Error("a request started the index while it rests")
		}
		asked(59*time.Second, 1)
		asked(time.Second, 2)
		asked(119*time.Second, 2)
		asked(time.Second, 3)
		for want := 4; want < 12; want++ {
			asked(30*time.Minute, want)
		}
		// Once it answers, it is asked at every search again.
		vectors.fail = nil
		asked(30*time.Minute, 12)
		asked(0, 13)
	})
}

// A collection the index lost is made again as soon as a search finds it
// missing, though the gate keeps the sync loop from filling it.
func TestALostCollectionIsMadeAgainAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, vectors, clock, fell := memoryIndexed(t)
		lost := imagesCollection(t, vectors)
		clear(vectors.collections)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var events []photos.VectorSyncEvent
		go service.RunVectorSync(ctx, vectors, &fakeGate{}, time.Hour, func(event photos.VectorSyncEvent) { events = append(events, event) },
			func(err error) { t.Error(err) })

		findsAll(t, service)
		synctest.Wait()
		if len(events) != 1 || events[0].Kind != "created" || events[0].Queued != 3 || events[0].Collection == lost {
			t.Fatalf("events = %+v, want a new collection with the three photos queued", events)
		}
		if reasons := fell.take(); len(reasons) != 1 || !strings.Contains(reasons[0], "no such collection") {
			t.Errorf("fallbacks = %v, want one for the missing collection", reasons)
		}
		// Filled, it answers again once the index has rested.
		syncAll(t, service, vectors)
		clock.Advance(time.Minute)
		findsAll(t, service)
		if reasons := fell.take(); len(reasons) != 0 {
			t.Errorf("with the collection made again, ranking read the Catalog: %v", reasons)
		}
	})
}

// A search is checked in the background at most once per interval, and a
// check that fails counts like one that succeeds, so that a broken index is
// neither asked nor logged after every search.
func TestFailedChecksAreSpaced(t *testing.T) {
	for name, fail := range map[string]func(question int) error{
		"a check that succeeds": nil,
		// The search's own question succeeds; the check's, which follows
		// it, fails.
		"a check that fails": func(question int) error {
			if question == 2 {
				return errors.New("the index is broken")
			}
			return nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				service, vectors, clock, _ := memoryIndexed(t)
				vectors.fail = fail
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				checked, failed := 0, 0
				go service.RunVectorCheck(ctx, time.Hour, func(photos.VectorCheck) { checked++ }, func(error) { failed++ })
				synctest.Wait()
				counts := func(stage string, want int) {
					t.Helper()
					findsAll(t, service)
					synctest.Wait()
					if checked+failed != want || (failed > 0) != (fail != nil) {
						t.Fatalf("%s: %d checks succeeded and %d failed, want %d in all", stage, checked, failed, want)
					}
				}
				counts("the first search", 1)
				clock.Advance(59 * time.Minute)
				counts("within the hour", 1)
				clock.Advance(time.Minute)
				counts("after the hour", 2)
			})
		})
	}
}

// A check of a search's first page shows an index out of line with the
// Catalog, and in line again after reconciliation. What the index should not
// hold is never found.
func TestChecksCompareSearchesWithTheCatalog(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service, vectors, _, _ := memoryIndexed(t)
		private, _ := libraries(t, service, alice)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var checks []photos.VectorCheck
		go service.RunVectorCheck(ctx, 0, func(check photos.VectorCheck) { checks = append(checks, check) }, func(err error) { t.Error(err) })
		synctest.Wait()
		collection := vectors.collections[imagesCollection(t, vectors)]
		// Every page is asked for; the first alone is checked.
		overlap := func(stage string, want int, share float64) {
			t.Helper()
			checks = nil
			found := everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
				page, err := service.Search(ctx, alice, photos.SearchRequest{Query: "猫", Limit: 1, Cursor: cursor})
				synctest.Wait()
				return page.Assets, page.Next, err
			})
			if len(found) != want {
				t.Errorf("%s: found %d photos, want %d", stage, len(found), want)
			}
			if len(checks) != 1 || checks[0].Candidates != 3 || checks[0].Overlap[10] != share || checks[0].Overlap[500] != share {
				t.Errorf("%s: checks = %+v, want one of three candidates and an overlap of %v", stage, checks, share)
			}
		}
		overlap("in line", 3, 1)
		for key := range collection {
			delete(collection, key)
			break
		}
		overlap("a point missing", 2, 2.0/3)
		if event := reconcile(t, service, vectors); event.Queued != 1 {
			t.Fatalf("reconciling a missing point = %+v", event)
		}
		syncAll(t, service, vectors)
		overlap("reconciled", 3, 1)
		collection["stray"] = vectorindex.Point{Key: "stray", Vector: []float32{1, 1, 1, 1}, Keywords: map[string][]string{"libraries": {private.ID}}}
		overlap("a stray point", 3, 1)
	})
}
