package photos_test

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/objects"
)

// pettingEmbedder is a fake AI Worker whose detector finds an animal in each
// painted band of a people photo: red and green are two dogs, blue a dog the
// detector is not sure of, yellow a cat. Its animal model tells the pets
// apart by colour, and it can lose sight of dogs or have no animal model.
type pettingEmbedder struct {
	*fakeEmbedder
	mu          sync.Mutex
	detector    string
	animalModel string
	blind       bool
	detections  int
	embedded    [][4]float32
}

func newPettingEmbedder() *pettingEmbedder {
	return &pettingEmbedder{fakeEmbedder: newFakeEmbedder(), detector: "detector-1", animalModel: "animals-1"}
}

func (p *pettingEmbedder) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	info, err := p.fakeEmbedder.Info(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	if err == nil {
		info.Detector, info.Animals = p.detector, p.animalModel
	}
	return info, err
}

func (p *pettingEmbedder) Release(context.Context, bool) error { return nil }

func (p *pettingEmbedder) DetectObjects(_ context.Context, input *os.File) (string, []photos.Box, error) {
	img, _, err := image.Decode(input)
	if err != nil {
		return "", nil, photos.ErrAIRejected
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.detections++
	boxes := []photos.Box{}
	for i, painted := range paintedBands(img) {
		class, score := 93, float32(0.9)
		switch {
		case painted < 0, p.blind && painted < 3:
			continue
		case painted == 2:
			score = 0.5
		case painted == 3:
			class = 140
		}
		x0 := float32(i)/4 + 0.01
		boxes = append(boxes, photos.Box{Class: class, Score: score, X0: x0, Y0: 0.17, X1: x0 + 0.23, Y1: 0.83})
	}
	return p.detector, boxes, nil
}

func (p *pettingEmbedder) EmbedAnimals(_ context.Context, input *os.File, boxes [][4]float32) (string, [][]float32, error) {
	content, err := io.ReadAll(input)
	if err != nil {
		return "", nil, err
	}
	img, _, err := image.Decode(bytes.NewReader(content))
	if err != nil {
		return "", nil, photos.ErrAIRejected
	}
	bands := paintedBands(img)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.embedded = append(p.embedded, boxes...)
	vectors := make([][]float32, len(boxes))
	for i, box := range boxes {
		vector := make([]float32, 8)
		vector[bands[int(box[0]*4)]] = 1
		vector[4+len(content)%4] = 0.05
		normalize(vector)
		vectors[i] = vector
	}
	return p.animalModel, vectors, nil
}

// openPetService opens the photo service with a detection calibration for
// detector, which says from which score a box is a cat or a dog.
func openPetService(t *testing.T, root, detector string) *photos.Service {
	t.Helper()
	calibration, err := objects.ParseCalibration([]byte(`{"model": "` + detector + `", "weight": 0.2, "tierCoverage": 0.6,
		"fusion": [93, 140], "words": {"93": {"fusion": true, "tierScore": 0.65}, "140": {"fusion": true, "tierScore": 0.6}}}`))
	if err != nil {
		t.Fatal(err)
	}
	return openAI(t, root, photos.Options{Objects: &calibration, People: []photos.PeopleCalibration{
		{Kind: photos.OccurrenceDog, Model: "animals-1", Threshold: 0.9, MinCore: 3, Rule: photos.RuleCentroid},
		{Kind: photos.OccurrenceCat, Model: "animals-1", Threshold: 0.9, MinCore: 3, Rule: photos.RuleCentroid},
	}})
}

// newPetLibrary has photos of two dogs and a cat of alice's, not yet
// organised.
func newPetLibrary(t *testing.T) (service *photos.Service, worker *pettingEmbedder, root string) {
	t.Helper()
	root = filepath.Join(t.TempDir(), "photos")
	service = openPetService(t, root, "detector-1")
	private, _ := libraries(t, service, alice)
	// Red is in four photos and green in four; blue is never sure enough to
	// be a dog; the cat in yellow is in three.
	importPeople(t, service, private, map[string][]int{"1": {0}, "2": {0, 1}, "3": {1, -1, 0}, "4": {0, 1, 2}, "5": {3, 1}, "6": {2, 3}, "7": {-1, 3}})
	return service, newPettingEmbedder(), root
}

// allPets is what petsFound says once every pet was found.
const allPets = "cat in [5 6 7]; dog in [1 2 3 4]; dog in [2 3 4 5]"

// petsFound lists alice's people, all of them pets, by kind and photos.
func petsFound(t *testing.T, service *photos.Service) string {
	t.Helper()
	var found []string
	for _, pet := range people(t, service, alice, true) {
		found = append(found, fmt.Sprintf("%s in %v", pet.Kind, personPhotos(t, service, alice, pet.ID)))
	}
	slices.Sort(found)
	return strings.Join(found, "; ")
}

func TestCatsAndDogsClusterIntoPetsAlike(t *testing.T) {
	service, worker, root := newPetLibrary(t)
	organise(t, service, worker)
	// Only the sure pets are embedded: the 8 dogs and the 3 cats.
	if got := petsFound(t, service); got != allPets || len(worker.embedded) != 11 {
		t.Fatalf("embedded %d animals and found %s; want the 11 sure ones and %s", len(worker.embedded), got, allPets)
	}
	for _, pet := range people(t, service, alice, true) {
		checkAvatar(t, service, pet.CoverID)
	}
	if status := aiStatus(t, service, alice); status.AnimalModel != "animals-1" || status.Ready != 7 || status.Pending != 0 {
		t.Fatalf("AIStatus() = %+v; want every photo ready", status)
	}

	// A detection that no longer finds the dogs takes them out again; the
	// cat stays.
	worker.detector, worker.blind = "detector-2", true
	service = openPetService(t, root, "detector-2")
	organise(t, service, worker)
	if got, want := petsFound(t, service), "cat in [5 6 7]"; got != want {
		t.Fatalf("after the dogs left every photo found %s, want %s", got, want)
	}
}

func TestPetsDetectedBeforeTheAnimalModelAreScannedOnceItArrives(t *testing.T) {
	service, worker, root := newPetLibrary(t)
	worker.animalModel = ""
	organise(t, service, worker)
	if got := petsFound(t, service); got != "" || len(worker.embedded) != 0 {
		t.Fatalf("with no animal model embedded %d animals and found %s", len(worker.embedded), got)
	}
	detections := worker.detections

	// The animal model arrives with a release, which restarts the service.
	worker.animalModel = "animals-1"
	service = openPetService(t, root, "detector-1")
	organise(t, service, worker)
	if got := petsFound(t, service); got != allPets || worker.detections != detections {
		t.Fatalf("detected %d more times and found %s; want no detection again and %s", worker.detections-detections, got, allPets)
	}
}

func TestReconcileRescansAMissingAvatarSheetAndRemovesAStrayOne(t *testing.T) {
	service, worker, root := newPetLibrary(t)
	organise(t, service, worker)
	sheets, err := filepath.Glob(filepath.Join(root, "derived", "pets-v1", "*", "*.jpg"))
	if err != nil || len(sheets) != 7 {
		t.Fatalf("pet sheets = %v, %v; want one per photo with a pet", sheets, err)
	}
	if err := os.Remove(sheets[0]); err != nil {
		t.Fatal(err)
	}
	stray := filepath.Join(root, "derived", "faces-v1", "ab", "ab"+strings.Repeat("0", 62)+".jpg")
	writeFile(t, stray, []byte("left by a crash"))

	report, err := service.Reconcile(context.Background())
	if err != nil || report.DerivedRequeued != 1 || report.DerivedRemoved != 1 || report.UnexpectedEntries != 0 {
		t.Fatalf("Reconcile() = %+v, %v; want the missing sheet rescanned and the stray one removed", report, err)
	}
	if _, err := os.Stat(stray); !os.IsNotExist(err) {
		t.Fatalf("stray sheet kept: %v", err)
	}
	organise(t, service, worker)
	if _, err := os.Stat(sheets[0]); err != nil {
		t.Fatalf("missing sheet not rescanned: %v", err)
	}
	if got := petsFound(t, service); got != allPets {
		t.Fatalf("after the rescan found %s, want %s", got, allPets)
	}
}

func TestFacesOnADogAreNotPeople(t *testing.T) {
	service, _ := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	worker := newFacingEmbedder()
	// A dog fills the left half; a person stands over the right three
	// quarters, holding the dog's head in the second band.
	worker.boxes = []photos.Box{
		{Class: 93, Score: 0.9, X0: 0, Y0: 0, X1: 0.5, Y1: 1},
		{Class: 1, Score: 0.9, X0: 0.25, Y0: 0, X1: 1, Y1: 1},
	}
	imported := importPeople(t, service, private, map[string][]int{"dog1": {0}, "dog2": {0}, "dog3": {0},
		"held1": {-1, 2}, "held2": {-1, 2}, "held3": {-1, 2}})
	organise(t, service, worker)
	found := people(t, service, alice, true)
	if len(found) != 1 || !slices.Equal(personPhotos(t, service, alice, found[0].ID), []string{"held1", "held2", "held3"}) {
		t.Fatalf("People() = %+v; want only the person holding the dog", found)
	}
	if in := inPhoto(t, service, imported["dog1"].ID); len(in) != 0 {
		t.Fatalf("the dog's face = %+v; want none kept", in)
	}
}
