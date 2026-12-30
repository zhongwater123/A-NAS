package photos_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/labels"
)

// colourLabels shows red and blue for the colour embedder; green only takes
// part in search.
func colourLabels(t *testing.T, model string) *labels.Set {
	t.Helper()
	set, err := labels.Parse(
		[]byte(`{"version": 1, "labels": [
			{"id": "red", "name": "红色", "synonyms": [], "category": "object"},
			{"id": "blue", "name": "蓝色", "synonyms": [], "category": "object"},
			{"id": "green", "name": "绿色", "synonyms": [], "category": "object"}]}`),
		[]byte(`{"labels": 1, "model": "`+model+`", "phrase": "{}", "synonyms": false,
			"thresholds": {"red": 0.9, "blue": 0.9}}`))
	if err != nil {
		t.Fatal(err)
	}
	return &set
}

// labelService opens a new library with the colour labels, calibrated for
// model, and imports photos of alice's.
func labelService(t *testing.T, model string, contents map[string][]byte) (*photos.Service, *colorEmbedder, string, map[string]photos.Asset) {
	t.Helper()
	root, embedder := filepath.Join(t.TempDir(), "photos"), &colorEmbedder{}
	service := openAI(t, root, photos.Options{AI: embedder, Labels: colourLabels(t, model)})
	private, _ := libraries(t, service, namedAlice)
	imported := map[string]photos.Asset{}
	for name, content := range contents {
		imported[name] = importPhoto(t, service, namedAlice, private.ID, "", name, content)
	}
	return service, embedder, root, imported
}

// cluster lists every page of a label's cluster.
func cluster(t *testing.T, service *photos.Service, p photos.Principal, label string) []string {
	t.Helper()
	return names(everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
		page, err := service.LabelPhotos(context.Background(), p, label, "", cursor, 1)
		return page.Assets, page.Next, err
	}))
}

// A cluster holds the photos above its label's threshold, clearest first.
// The label texts are encoded once, before any photo, and kept: the status
// tells when, and after a restart clusters list without the Worker.
func TestClustersHoldOnlyPhotosAboveTheirThresholds(t *testing.T) {
	service, embedder, root, _ := labelService(t, "colour-1", map[string][]byte{
		"a.png": red, "crimson.png": solidPNG(250, 5, 5), "b.png": blue, "c.png": green})
	if got := aiStatus(t, service, namedAlice).Clusters; got != photos.ClustersPreparing {
		t.Fatalf("clusters before the label texts = %q, want preparing", got)
	}
	index(t, service, embedder)
	if got := aiStatus(t, service, namedAlice).Clusters; got != photos.ClustersReady {
		t.Fatalf("clusters after the label texts = %q, want ready", got)
	}
	if !slices.Equal(embedder.queries, []string{"红色", "蓝色"}) {
		t.Fatalf("label texts encoded = %v", embedder.queries)
	}
	// Green has no threshold, so it has no cluster.
	for _, label := range []string{"green", "missing"} {
		if _, err := service.LabelPhotos(context.Background(), namedAlice, label, "", "", 0); !errors.Is(err, photos.ErrNotFound) {
			t.Errorf("LabelPhotos(%s) error = %v, want ErrNotFound", label, err)
		}
	}
	_ = service.Close()
	embedder.setUnavailable(true)
	service = openAI(t, root, photos.Options{AI: embedder, Labels: colourLabels(t, "colour-1")})
	for label, want := range map[string][]string{"red": {"crimson.png", "a.png"}, "blue": {"b.png"}} {
		if got := cluster(t, service, namedAlice, label); !slices.Equal(got, want) {
			t.Errorf("%s cluster = %v, want %v", label, got, want)
		}
	}
}

// A photo taken out of a cluster stays out, on that photo only, through a
// copy and a restart: corrections are user data.
func TestCorrectionsTakeOnePhotoOutOfACluster(t *testing.T) {
	ctx := context.Background()
	service, embedder, root, imported := labelService(t, "colour-1", map[string][]byte{"a.png": red, "b.png": solidPNG(240, 20, 20)})
	_, shared := libraries(t, service, namedAlice)
	index(t, service, embedder)
	wrong := imported["a.png"].ID

	for name, refused := range map[string]struct {
		p     photos.Principal
		label string
	}{"an unknown label": {namedAlice, "no-such-label"}, "another member's photo": {namedBob, "red"}} {
		if _, err := service.HideAILabel(ctx, refused.p, wrong, refused.label); !errors.Is(err, photos.ErrNotFound) {
			t.Errorf("HideAILabel() with %s error = %v, want not found", name, err)
		}
	}
	if got := cluster(t, service, namedAlice, "red"); !slices.Equal(got, []string{"b.png", "a.png"}) {
		t.Fatalf("red cluster after the refusals = %v, want both photos", got)
	}
	if _, err := service.HideAILabel(ctx, namedAlice, wrong, "red"); err != nil {
		t.Fatalf("HideAILabel() error = %v", err)
	}
	if _, err := service.Copy(ctx, namedAlice, wrong, shared.ID, ""); err != nil {
		t.Fatal(err)
	}
	_ = service.Close()
	service = openAI(t, root, photos.Options{AI: embedder, Labels: colourLabels(t, "colour-1")})
	if got := cluster(t, service, namedAlice, "red"); !slices.Equal(got, []string{"b.png"}) {
		t.Fatalf("red cluster = %v, want the photo taken out left out", got)
	}
}

// Label counts cover a search's scope: the caller's and the shared library,
// without photos in the trash or taken out of a cluster.
func TestLabelCountsCoverTheSearchScope(t *testing.T) {
	ctx := context.Background()
	service, embedder, _, imported := labelService(t, "colour-1", map[string][]byte{
		"clearest.png": solidPNG(250, 5, 5), "red.png": red, "hiding.png": red, "blue.png": blue,
		"trashed.png": solidPNG(255, 0, 0)})
	alicePrivate, shared := libraries(t, service, namedAlice)
	bobPrivate, _ := libraries(t, service, namedBob)
	importPhoto(t, service, namedBob, shared.ID, "", "shared.png", red)
	importPhoto(t, service, namedBob, bobPrivate.ID, "", "bob.png", red)
	if counts, ready, err := service.LabelCounts(ctx, namedAlice, ""); err != nil || ready || len(counts) != 0 {
		t.Fatalf("LabelCounts() before label vectors = %v ready=%v, %v", counts, ready, err)
	}
	index(t, service, embedder)
	if _, err := service.HideAILabel(ctx, namedAlice, imported["hiding.png"].ID, "red"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Trash(ctx, namedAlice, imported["trashed.png"].ID); err != nil {
		t.Fatal(err)
	}
	counts, ready, err := service.LabelCounts(ctx, namedAlice, "")
	want := []photos.LabelCount{
		{ID: "red", Name: "红色", Category: "object", Photos: 3, CoverID: imported["clearest.png"].ID},
		{ID: "blue", Name: "蓝色", Category: "object", Photos: 1, CoverID: imported["blue.png"].ID},
	}
	if err != nil || !ready || !slices.Equal(counts, want) {
		t.Fatalf("LabelCounts() = %+v ready=%v, %v; want %+v", counts, ready, err, want)
	}
	if _, _, err := service.LabelCounts(ctx, namedBob, alicePrivate.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("LabelCounts() naming another member's library error = %v, want ErrNotFound", err)
	}
}

// The red line (docs/specs/photo-library.md): labels made from the vectors
// never take part in search. A query naming a calibrated label ranks every
// photo by its likeness, also those below the threshold, and a photo taken
// out of the label's cluster still matches.
func TestSearchNeverUsesClusters(t *testing.T) {
	service, embedder, _, imported := labelService(t, "colour-1", map[string][]byte{"red.png": red, "rust.png": solidPNG(150, 60, 60),
		"blue.png": blue, "红色的车.png": solidPNG(20, 20, 210), "hiding.png": solidPNG(230, 15, 15)})
	index(t, service, embedder)
	if _, err := service.HideAILabel(context.Background(), namedAlice, imported["hiding.png"].ID, "red"); err != nil {
		t.Fatal(err)
	}
	if got := names(search(t, service, namedAlice, "红色").Assets); !slices.Equal(got, []string{"红色的车.png", "hiding.png", "red.png", "rust.png", "blue.png"}) {
		t.Fatalf("Search(红色) = %v", got)
	}
}

// Thresholds hold only for the model they were calibrated for: with another
// there are no clusters, none to prepare, and search goes on.
func TestLabelsHoldOnlyForTheCalibratedModel(t *testing.T) {
	service, embedder, _, _ := labelService(t, "another model", map[string][]byte{"a.png": red})
	index(t, service, embedder)
	if len(embedder.queries) != 0 {
		t.Errorf("encoded label texts %v for a model they were not calibrated for", embedder.queries)
	}
	if got := cluster(t, service, namedAlice, "red"); len(got) != 0 {
		t.Errorf("a cluster calibrated for another model holds %v", got)
	}
	if counts, ready, err := service.LabelCounts(context.Background(), namedAlice, ""); err != nil || ready || len(counts) != 0 {
		t.Errorf("LabelCounts() with another model = %v ready=%v, %v", counts, ready, err)
	}
	if got := aiStatus(t, service, namedAlice).Clusters; got != "" {
		t.Errorf("clusters for another model = %q, want none", got)
	}
	if got := names(search(t, service, namedAlice, "红色").Assets); !slices.Equal(got, []string{"a.png"}) {
		t.Errorf("Search(红色) with another model = %v", got)
	}
}
