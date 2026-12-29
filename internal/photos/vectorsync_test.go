package photos_test

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/vectorindex"
	"github.com/zhongwater123/A-NAS/internal/vectorindex/vectorindextest"
)

// vectorLibrary is a library whose vectors go to a real vector index.
type vectorLibrary struct {
	service         *photos.Service
	embedder        *fakeEmbedder
	index           *vectorindex.Client
	db              *sql.DB
	root            string
	private, shared photos.Library
	// photos are alice's private ones, objects their originals.
	photos  []photos.Asset
	objects []string
}

// newVectorLibrary has count photos of alice's with a vector each, not yet
// in the index.
func newVectorLibrary(t *testing.T, count int) *vectorLibrary {
	t.Helper()
	l := &vectorLibrary{index: vectorindex.New(vectorindextest.Start(t).Socket, vectorindex.Options{}), embedder: newFakeEmbedder()}
	t.Cleanup(func() { _ = l.index.Close() })
	l.service, _, l.root = newService(t)
	l.db = catalogDB(t, l.root)
	l.private, l.shared = libraries(t, l.service, alice)
	for i := range count {
		asset := importPhoto(t, l.service, alice, l.private.ID, "", "p.png", encodePNG(uint8(i+1)))
		l.photos, l.objects = append(l.photos, asset), append(l.objects, objectOf(t, l.db, asset.ID))
	}
	index(t, l.service, l.embedder)
	return l
}

func objectOf(t *testing.T, db *sql.DB, assetID string) string {
	t.Helper()
	return stored(t, db, "SELECT object_id FROM assets WHERE id = ?", assetID)
}

// syncAll brings the index fully in line with the Catalog.
func syncAll(t *testing.T, service *photos.Service, index photos.VectorIndex) []photos.VectorSyncEvent {
	t.Helper()
	var events []photos.VectorSyncEvent
	for range 100 {
		worked, err := service.SyncVectors(context.Background(), index, func(event photos.VectorSyncEvent) { events = append(events, event) })
		if err != nil {
			t.Fatalf("SyncVectors() error = %v", err)
		}
		if !worked {
			return events
		}
	}
	t.Fatal("SyncVectors() never caught up")
	return nil
}

// reconcile compares the index with the Catalog and returns the one thing
// that came of it.
func reconcile(t *testing.T, service *photos.Service, index photos.VectorIndex) photos.VectorSyncEvent {
	t.Helper()
	var events []photos.VectorSyncEvent
	if err := service.ReconcileVectors(context.Background(), index, func(event photos.VectorSyncEvent) { events = append(events, event) }); err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 {
		t.Fatalf("reconciling did %+v, want one thing", events)
	}
	return events[0]
}

// imagesCollection is the one collection of image vectors in the index.
func imagesCollection(t *testing.T, index photos.VectorIndex) string {
	t.Helper()
	names, err := index.Collections(context.Background())
	if err != nil || len(names) != 1 || !strings.HasPrefix(names[0], "images_v1_") {
		t.Fatalf("collections = %v, %v; want one of image vectors", names, err)
	}
	return names[0]
}

// holds checks which objects the index finds within libraries.
func (l *vectorLibrary) holds(t *testing.T, stage string, libraries []string, want ...string) {
	t.Helper()
	hits, err := l.index.Search(context.Background(), imagesCollection(t, l.index), vectorindex.Query{Vector: []float32{0.5, 0.5, 0.5, 0.5},
		Scope: vectorindex.Scope{Field: "libraries", Values: libraries}, Limit: 100, Exact: true})
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	for _, hit := range hits {
		keys = append(keys, hit.Key)
	}
	slices.Sort(keys)
	want = slices.Sorted(slices.Values(want))
	if !slices.Equal(keys, want) {
		t.Errorf("%s: the index finds %v, want %v", stage, keys, want)
	}
}

// Every change to a vector or to the libraries holding a photo of an object
// queues the object in the same transaction, whichever path makes it.
func TestVectorOutboxFollowsTheCatalog(t *testing.T) {
	ctx := context.Background()
	service, clock, root := newService(t)
	db := catalogDB(t, root)
	private, shared := libraries(t, service, alice)
	embedder := newFakeEmbedder()
	asset := importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
	object := objectOf(t, db, asset.ID)
	// queued says whether the step queued the object, and empties the queue.
	queued := func(step string, want bool) {
		t.Helper()
		if got := stored(t, db, "SELECT object_id FROM vector_outbox"); (got == object) != want {
			t.Errorf("after %s the queue holds %q, want the object: %v", step, got, want)
		}
		change(t, db, "DELETE FROM vector_outbox")
	}
	done := func(_ photos.Asset, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	queued("an import", true)
	index(t, service, embedder)
	queued("storing its vector", true)

	// A new model stores the vector over the old one while the object is
	// still queued, under a version a running sync has not read.
	change(t, db, "INSERT INTO vector_outbox(object_id) VALUES(?)", object)
	embedder.model = "fake-2"
	_ = service.Close()
	service = openService(t, root, clock.Now)
	index(t, service, embedder)
	if got := stored(t, db, "SELECT version > 1 FROM vector_outbox"); got != "1" {
		t.Errorf("a new model's vector left the queued object as it was")
	}
	queued("a new model's vector", true)

	done(service.Trash(ctx, alice, asset.ID))
	queued("trashing", true)
	done(service.Restore(ctx, alice, asset.ID))
	queued("restoring", true)
	twin, err := service.Copy(ctx, alice, asset.ID, shared.ID, "")
	done(twin, err)
	queued("copying to another library", true)
	done(service.Update(ctx, alice, asset.ID, photos.AssetUpdate{Name: new("renamed.png")}))
	queued("renaming", false)

	// The vector goes with the last photo by cascade; the queue keeps the
	// object, for the index to drop it.
	purgePhoto(t, service, alice, asset.ID)
	change(t, db, "DELETE FROM vector_outbox")
	purgePhoto(t, service, alice, twin.ID)
	if got := stored(t, db, "SELECT COUNT(*) FROM embeddings"); got != "0" {
		t.Errorf("vectors after the purge = %s", got)
	}
	queued("the purge", true)
}

func TestVectorIndexFollowsTheCatalog(t *testing.T) {
	ctx := context.Background()
	l := newVectorLibrary(t, 2)
	a, b := l.objects[0], l.objects[1]
	bobs, _ := libraries(t, l.service, bob)
	inShared := importPhoto(t, l.service, alice, l.shared.ID, "", "c.png", encodePNG(3))
	ofBob := importPhoto(t, l.service, bob, bobs.ID, "", "d.png", encodePNG(4))
	index(t, l.service, l.embedder)
	c, d := objectOf(t, l.db, inShared.ID), objectOf(t, l.db, ofBob.ID)
	private, shared, bobPrivate := []string{l.private.ID}, []string{l.shared.ID}, []string{bobs.ID}

	events := syncAll(t, l.service, l.index)
	collection := imagesCollection(t, l.index)
	if want := []photos.VectorSyncEvent{
		{Kind: "created", Collection: collection, Queued: 4},
		{Kind: "synced", Collection: collection, Upserted: 4},
	}; !slices.Equal(events, want) {
		t.Fatalf("the first sync did %+v, want %+v", events, want)
	}
	l.holds(t, "first sync", private, a, b)
	l.holds(t, "first sync", []string{l.private.ID, l.shared.ID}, a, b, c)
	l.holds(t, "first sync", bobPrivate, d)

	if _, err := l.service.Trash(ctx, alice, l.photos[0].ID); err != nil {
		t.Fatal(err)
	}
	syncAll(t, l.service, l.index)
	l.holds(t, "a trashed", private, b)
	if _, err := l.service.Restore(ctx, alice, l.photos[0].ID); err != nil {
		t.Fatal(err)
	}
	twin, err := l.service.Copy(ctx, alice, l.photos[1].ID, l.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	purgePhoto(t, l.service, bob, ofBob.ID)
	syncAll(t, l.service, l.index)
	l.holds(t, "a restored, b copied, d purged", private, a, b)
	l.holds(t, "a restored, b copied, d purged", shared, b, c)
	l.holds(t, "a restored, b copied, d purged", bobPrivate)

	// The index goes with the last vector.
	for _, id := range []string{l.photos[0].ID, l.photos[1].ID, inShared.ID, twin.ID} {
		purgePhoto(t, l.service, alice, id)
	}
	syncAll(t, l.service, l.index)
	if names, err := l.index.Collections(ctx); err != nil || len(names) != 0 {
		t.Errorf("collections after the last photo went = %v, %v", names, err)
	}
	if got := stored(t, l.db, "SELECT (SELECT COUNT(*) FROM vector_outbox), (SELECT COUNT(*) FROM vector_index_state)"); got != "0|0" {
		t.Errorf("queued and recorded after the last photo went = %s", got)
	}
}

// Reconciliation finds what the queue cannot know: an instance that lost its
// storage, as after a version change, lost points, points of photos the
// Catalog does not have, and libraries out of date.
func TestReconciliationRebuildsTheIndexFromTheCatalog(t *testing.T) {
	ctx := context.Background()
	l := newVectorLibrary(t, 3)
	syncAll(t, l.service, l.index)
	private := []string{l.private.ID}

	first := imagesCollection(t, l.index)
	if err := l.index.DeleteCollection(ctx, first); err != nil {
		t.Fatal(err)
	}
	// With nothing queued a sync round calls no method of the index, so that
	// its instance can stop while the library does not change.
	var untouched struct{ photos.VectorIndex }
	if worked, err := l.service.SyncVectors(ctx, untouched, nil); worked || err != nil {
		t.Fatalf("an idle SyncVectors() = %v, %v", worked, err)
	}
	if event := reconcile(t, l.service, l.index); event.Kind != "created" || event.Collection == first || event.Queued != 3 {
		t.Fatalf("reconciling a lost index = %+v, want a new collection with the three vectors queued", event)
	}
	syncAll(t, l.service, l.index)
	l.holds(t, "rebuilt", private, l.objects...)

	collection := imagesCollection(t, l.index)
	if err := l.index.Delete(ctx, collection, l.objects[:1]); err != nil {
		t.Fatal(err)
	}
	if err := l.index.Upsert(ctx, collection, []vectorindex.Point{
		{Key: "stray", Vector: []float32{1, 0, 0, 0}, Keywords: map[string][]string{"libraries": private}},
		{Key: l.objects[1], Vector: []float32{0, 1, 0, 0}, Keywords: map[string][]string{"libraries": {l.shared.ID}}},
	}); err != nil {
		t.Fatal(err)
	}
	if event, want := reconcile(t, l.service, l.index), (photos.VectorSyncEvent{Kind: "reconciled", Collection: collection, Queued: 3}); event != want {
		t.Fatalf("reconciling an index out of line = %+v, want %+v", event, want)
	}
	syncAll(t, l.service, l.index)
	l.holds(t, "reconciled", private, l.objects...)
	l.holds(t, "reconciled", []string{l.shared.ID})
}

// A vector the index refuses leaves the queue without holding up the rest.
// The collection has the size most vectors have, not that of the newest,
// which may be the damaged one.
func TestADamagedVectorDoesNotHoldUpTheRest(t *testing.T) {
	l := newVectorLibrary(t, 3)
	change(t, l.db, "UPDATE embeddings SET vector = substr(vector, 1, 12), created_at = '9999' WHERE object_id = ?", l.objects[2])
	events := syncAll(t, l.service, l.index)
	if last := events[len(events)-1]; len(events) != 2 || last.Upserted != 2 || last.Rejected != 1 {
		t.Errorf("sync events = %+v, want the damaged vector alone rejected", events)
	}
	if got := stored(t, l.db, "SELECT COUNT(*) FROM vector_outbox"); got != "0" {
		t.Errorf("%s objects still queued", got)
	}
	l.holds(t, "one damaged", []string{l.private.ID}, l.objects[:2]...)
}

func TestVectorSyncWaitsLongerAfterEachFailure(t *testing.T) {
	for failures, want := range map[int]time.Duration{1: time.Minute, 2: 2 * time.Minute, 5: 16 * time.Minute, 6: 30 * time.Minute, 40: 30 * time.Minute} {
		if got := photos.VectorSyncBackoff(time.Minute, failures); got != want {
			t.Errorf("after %d failures sync waits %v, want %v", failures, got, want)
		}
	}
}

// changingIndex changes the Catalog while a sync round writes to the index,
// as a member who restores a photo meanwhile would.
type changingIndex struct {
	*vectorindex.Client
	during func()
}

func (x changingIndex) Upsert(ctx context.Context, collection string, points []vectorindex.Point) error {
	x.during()
	return x.Client.Upsert(ctx, collection, points)
}

// An object that changes after a round has read it stays queued, so that the
// index learns of the change.
func TestAChangeDuringSyncStaysQueued(t *testing.T) {
	ctx := context.Background()
	l := newVectorLibrary(t, 1)
	syncAll(t, l.service, l.index)
	if _, err := l.service.Trash(ctx, alice, l.photos[0].ID); err != nil {
		t.Fatal(err)
	}
	changing := changingIndex{Client: l.index, during: func() {
		if _, err := l.service.Restore(ctx, alice, l.photos[0].ID); err != nil {
			t.Error(err)
		}
	}}
	if _, err := l.service.SyncVectors(ctx, changing, nil); err != nil {
		t.Fatal(err)
	}
	l.holds(t, "read as trashed", []string{l.private.ID})
	syncAll(t, l.service, l.index)
	l.holds(t, "restored meanwhile", []string{l.private.ID}, l.objects[0])
}

// Another model's vectors go to a new collection, and the old one goes.
func TestANewModelGetsANewCollection(t *testing.T) {
	l := newVectorLibrary(t, 1)
	syncAll(t, l.service, l.index)
	first := imagesCollection(t, l.index)

	l.embedder.model = "fake-2"
	_ = l.service.Close()
	l.service = openService(t, l.root, newClock().Now)
	index(t, l.service, l.embedder)
	syncAll(t, l.service, l.index)
	if second := imagesCollection(t, l.index); second == first {
		t.Error("the new model's vectors went to the old collection")
	}
	l.holds(t, "a new model", []string{l.private.ID}, l.objects[0])
}

// Without an index its queues would only grow; a later index starts anew.
func TestForgettingTheVectorIndex(t *testing.T) {
	service, _, root := newService(t)
	db := catalogDB(t, root)
	private, _ := libraries(t, service, alice)
	importPhoto(t, service, alice, private.ID, "", "a.png", encodePNG(1))
	change(t, db, "INSERT INTO window_outbox(object_id) SELECT object_id FROM assets")
	change(t, db, "INSERT INTO vector_index_state VALUES('images', 'images_v1_x', 'm', '')")
	if err := service.ForgetVectorIndex(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := stored(t, db, `SELECT (SELECT COUNT(*) FROM vector_outbox), (SELECT COUNT(*) FROM window_outbox),
(SELECT COUNT(*) FROM vector_index_state)`); got != "0|0|0" {
		t.Fatalf("queued photos, queued videos and records left = %s", got)
	}
}
