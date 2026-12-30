package photos_test

import (
	"context"
	"fmt"
	"image"
	"os"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/objects"
)

// colorDetector adds a detector to colorEmbedder that finds a phone in red
// photos, a faint one in green photos and nothing in blue ones. released
// counts how often it is told to let go.
type colorDetector struct {
	*colorEmbedder
	model    string
	released int
}

func (d *colorDetector) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	info, err := d.colorEmbedder.Info(ctx)
	info.Detector = d.model
	return info, err
}

func (d *colorDetector) DetectObjects(_ context.Context, input *os.File) (string, []photos.Box, error) {
	img, _, err := image.Decode(input)
	if err != nil {
		return "", nil, photos.ErrAIRejected
	}
	r, g, _, _ := img.At(img.Bounds().Dx()/2, img.Bounds().Dy()/2).RGBA()
	phone := photos.Box{Class: 62, X0: 0.4, Y0: 0.4, X1: 0.45, Y1: 0.45}
	switch {
	case r > 0x8000:
		phone.Score = 0.9
	case g > 0x8000:
		phone.Score = 0.3
	default:
		return d.model, []photos.Box{}, nil
	}
	return d.model, []photos.Box{phone}, nil
}

func (d *colorDetector) Release(context.Context, bool) error {
	d.released++
	return nil
}

// phonesAndCats has phones measured to be found from a score of phoneFrom,
// cats from 0.6 and 花 measured to hurt, for the detector named model.
func phonesAndCats(t *testing.T, model string, phoneFrom float64) *objects.Calibration {
	t.Helper()
	calibration, err := objects.ParseCalibration(fmt.Appendf(nil, `{"model": %q, "weight": 0.2, "tierCoverage": 0.6,
		"fusion": [62, 140], "words": {"62": {"fusion": true, "tierScore": %v}, "140": {"fusion": true, "tierScore": 0.6},
		"24": {"fusion": false}}}`, model, phoneFrom))
	if err != nil {
		t.Fatal(err)
	}
	return &calibration
}

// objectSearchService searches by the objects of a detector calibrated under
// the name calibrated; its Worker's is detector-1.
func objectSearchService(t *testing.T, calibrated string, phoneFrom float64) (*photos.Service, *colorDetector) {
	t.Helper()
	worker := &colorDetector{colorEmbedder: &colorEmbedder{}, model: "detector-1"}
	return openAI(t, "", photos.Options{AI: worker, Objects: phonesAndCats(t, calibrated, phoneFrom)}), worker
}

// summary is a page of results with what it says of all of them.
func summary(page photos.SearchPage) string {
	objects := "none asked for"
	if page.Objects != nil {
		objects = fmt.Sprintf("%+v", *page.Objects)
	}
	return fmt.Sprintf("%v, closest %d, objects %s", names(page.Assets), page.Closest, objects)
}

// A query about a thing lists the photos it is found in after the name
// matches and before the rest, and says how many they are.
func TestAQueryAboutAThingPutsThePhotosItIsFoundInFirst(t *testing.T) {
	service, worker := objectSearchService(t, "detector-1", 0.6)
	private, _ := libraries(t, service, alice)
	for name, content := range map[string][]byte{"blue.png": blue, "green.png": green, "red.png": red, "手机壳.png": solidPNG(20, 20, 200)} {
		importPhoto(t, service, alice, private.ID, "", name, content)
	}
	index(t, service, worker)
	for query, want := range map[string]string{
		"手机": "[手机壳.png red.png green.png blue.png], closest 2, objects {Words:[手机] Detected:1 Undetected:0}",
		// Nothing has a cat: the closest are those by meaning.
		"猫": "[green.png red.png 手机壳.png blue.png], closest 2, objects {Words:[猫] Detected:0 Undetected:0}",
		// A sentence that only mentions a phone is not about it, and a
		// disabled word is nothing to look for.
		"傍晚在海边散步时用手机拍下的日落": "[green.png red.png 手机壳.png blue.png], closest 2, objects none asked for",
		"花": "[green.png red.png 手机壳.png blue.png], closest 2, objects none asked for",
	} {
		if got := summary(search(t, service, alice, query)); got != want {
			t.Errorf("Search(%s) = %s\nwant %s", query, got, want)
		}
	}

	// Pages cross from group to group, and each says the same of the whole.
	all := search(t, service, alice, "手机")
	paged := everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
		page, err := service.Search(context.Background(), alice, photos.SearchRequest{Query: "手机", Cursor: cursor, Limit: 1})
		if page.Closest != 2 || page.Objects == nil || page.Objects.Detected != 1 {
			t.Errorf("a page says %s", summary(page))
		}
		return page.Assets, page.Next, err
	})
	if !slices.Equal(names(paged), names(all.Assets)) {
		t.Errorf("paged %v, want %v", names(paged), names(all.Assets))
	}
}

// Each thing is found from the score measured for it, with the detector it
// was measured with only.
func TestThingsAreFoundAsTheirDetectorWasCalibrated(t *testing.T) {
	for _, test := range []struct {
		calibrated string
		phoneFrom  float64
		want       string
	}{
		{"detector-1", 0.6, "[red.png green.png blue.png], closest 1, objects {Words:[手机] Detected:1 Undetected:0}"},
		{"detector-1", 0.25, "[red.png green.png blue.png], closest 2, objects {Words:[手机] Detected:2 Undetected:0}"},
		{"another-detector", 0.25, "[green.png red.png blue.png], closest 2, objects none asked for"},
	} {
		service, worker := objectSearchService(t, test.calibrated, test.phoneFrom)
		private, _ := libraries(t, service, alice)
		importPhoto(t, service, alice, private.ID, "", "red.png", red)
		importPhoto(t, service, alice, private.ID, "", "green.png", green)
		importPhoto(t, service, alice, private.ID, "", "blue.png", blue)
		index(t, service, worker)
		if got := summary(search(t, service, alice, "手机")); got != test.want {
			t.Errorf("calibrated for %s from %v: Search(手机) = %s\nwant %s", test.calibrated, test.phoneFrom, got, test.want)
		}
	}
}

func TestTheDetectedGroupNeedsNoWorkerAndCountsWhatIsStillWaiting(t *testing.T) {
	service, worker := objectSearchService(t, "detector-1", 0.6)
	private, _ := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	importPhoto(t, service, alice, private.ID, "", "red.png", red)
	importPhoto(t, service, alice, private.ID, "", "blue.png", blue)
	index(t, service, worker)
	// Not yet detected: one of alice's, and bob's, which her search never counts.
	importPhoto(t, service, alice, private.ID, "", "later.png", green)
	importPhoto(t, service, bob, bobPrivate.ID, "", "bob.png", green)
	processAll(t, service)

	worker.setUnavailable(true)
	page := search(t, service, alice, "手机")
	if got, want := summary(page), "[red.png], closest 1, objects {Words:[手机] Detected:1 Undetected:1}"; page.Semantic || got != want {
		t.Fatalf("without the Worker (semantic %v) Search(手机) = %s\nwant %s", page.Semantic, got, want)
	}
}
