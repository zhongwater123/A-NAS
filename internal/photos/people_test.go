package photos_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// A people photo is four vertical bands on white; a band painted in one of
// the palette's colours is that person's face. The fake face models read the
// bands back from the AI input, so a test says who is in each photo.
var palette = []color.RGBA{
	{R: 200, G: 30, B: 30, A: 255},
	{R: 30, G: 200, B: 30, A: 255},
	{R: 30, G: 30, B: 200, A: 255},
	{R: 200, G: 200, B: 30, A: 255},
}

const bandWidth, photoHeight = 40, 60

// peoplePhoto paints the people named by palette index into bands, left to
// right; -1 leaves a band empty. variant makes otherwise equal photos differ.
func peoplePhoto(t *testing.T, variant uint8, people ...int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4*bandWidth, photoHeight))
	for x := range 4 * bandWidth {
		for y := range photoHeight {
			img.Set(x, y, color.White)
		}
	}
	for band, person := range people {
		if person < 0 {
			continue
		}
		for x := band * bandWidth; x < (band+1)*bandWidth; x++ {
			for y := 10; y < 50; y++ {
				img.Set(x, y, palette[person])
			}
		}
	}
	img.Set(0, photoHeight-1, color.RGBA{R: variant, G: variant, B: variant, A: 255})
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

// facingEmbedder is a fake AI Worker with an object detector and face models
// that find the people of a people photo. Person k's vector is the k-th unit
// vector with a little noise from the photo, so the same person is the same
// in every photo and different people are far apart.
type facingEmbedder struct {
	*detectingEmbedder
	mu         sync.Mutex
	faceModel  string
	faceInputs [][]byte
	// angles, when set, puts person k at angles[k] degrees in one plane
	// instead, with no noise: look-alikes a few degrees apart.
	angles []float64
}

func newFacingEmbedder() *facingEmbedder {
	detecting := newDetectingEmbedder()
	// The people are people to the detector too.
	detecting.boxes = []photos.Box{{Class: 1, Score: 0.9, X0: 0, Y0: 0, X1: 1, Y1: 1}}
	return &facingEmbedder{detectingEmbedder: detecting, faceModel: "faces-1"}
}

func (f *facingEmbedder) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	info, err := f.detectingEmbedder.Info(ctx)
	f.mu.Lock()
	defer f.mu.Unlock()
	if err == nil {
		info.Faces = f.faceModel
	}
	return info, err
}

func (f *facingEmbedder) setFaceModel(model string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.faceModel = model
}

func (f *facingEmbedder) DetectFaces(_ context.Context, input *os.File) (string, []photos.Face, error) {
	content, err := io.ReadAll(input)
	if err != nil {
		return "", nil, err
	}
	img, _, err := image.Decode(bytes.NewReader(content))
	if err != nil {
		return "", nil, photos.ErrAIRejected
	}
	f.mu.Lock()
	f.faceInputs = append(f.faceInputs, content)
	model := f.faceModel
	f.mu.Unlock()
	var faces []photos.Face
	for i, person := range paintedBands(img) {
		if person < 0 {
			continue
		}
		vector := make([]float32, 8)
		if f.angles != nil {
			radians := f.angles[person] * math.Pi / 180
			vector[0], vector[1] = float32(math.Cos(radians)), float32(math.Sin(radians))
		} else {
			vector[person] = 1
			// A little noise from the photo, never the same twice.
			vector[4+i%4] = float32(len(content)%7) * 0.01
		}
		normalize(vector)
		x0 := float32(i) / 4
		faces = append(faces, photos.Face{
			Box:       [4]float32{x0, 0.17, x0 + 0.25, 0.83},
			Landmarks: [10]float32{x0 + 0.08, 0.4, x0 + 0.17, 0.4, x0 + 0.12, 0.5, x0 + 0.09, 0.6, x0 + 0.16, 0.6},
			Score:     0.95,
			Vector:    vector,
		})
	}
	return model, faces, nil
}

// paintedBands reads a people photo back: the palette index painted in each
// band, or -1 where it is empty.
func paintedBands(img image.Image) []int {
	bounds := img.Bounds()
	band := bounds.Dx() / 4
	bands := make([]int, 4)
	for i := range bands {
		var r, g, b, n float64
		for x := bounds.Min.X + i*band; x < bounds.Min.X+(i+1)*band; x++ {
			for y := bounds.Min.Y + bounds.Dy()/3; y < bounds.Min.Y+2*bounds.Dy()/3; y++ {
				cr, cg, cb, _ := img.At(x, y).RGBA()
				r, g, b, n = r+float64(cr>>8), g+float64(cg>>8), b+float64(cb>>8), n+1
			}
		}
		r, g, b = r/n, g/n, b/n
		bands[i] = -1
		if r > 180 && g > 180 && b > 180 {
			continue
		}
		best := math.Inf(1)
		for k, c := range palette {
			if d := math.Abs(r-float64(c.R)) + math.Abs(g-float64(c.G)) + math.Abs(b-float64(c.B)); d < best {
				bands[i], best = k, d
			}
		}
	}
	return bands
}

func normalize(vector []float32) {
	var norm float64
	for _, value := range vector {
		norm += float64(value) * float64(value)
	}
	for i := range vector {
		vector[i] /= float32(math.Sqrt(norm))
	}
}

func newPeopleService(t *testing.T) (*photos.Service, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "photos")
	return openPeopleService(t, root), root
}

// openPeopleService opens the photo service on root, as a release does when it
// starts; new models reach the service with a release.
func openPeopleService(t *testing.T, root string) *photos.Service {
	t.Helper()
	return openAI(t, root, photos.Options{People: []photos.PeopleCalibration{
		{Kind: photos.OccurrenceFace, Model: "faces-1", Threshold: 0.9, MinCore: 3},
		{Kind: photos.OccurrenceFace, Model: "faces-2", Threshold: 0.9, MinCore: 3},
	}})
}

// organise runs thumbnails, then every AI job and clustering until nothing is
// left.
func organise(t *testing.T, service *photos.Service, worker photos.Embedder) {
	t.Helper()
	index(t, service, worker)
}

func people(t *testing.T, service *photos.Service, p photos.Principal, hidden bool) []photos.Person {
	t.Helper()
	found, err := service.People(context.Background(), p, "", hidden)
	if err != nil {
		t.Fatalf("People() error = %v", err)
	}
	return found
}

// importPeople imports people photos of alice's, in the order of their
// names, by the people painted in them.
func importPeople(t *testing.T, service *photos.Service, library photos.Library, paintings map[string][]int) map[string]photos.Asset {
	t.Helper()
	imported := map[string]photos.Asset{}
	for i, name := range slices.Sorted(maps.Keys(paintings)) {
		imported[name] = importPhoto(t, service, alice, library.ID, "", name, peoplePhoto(t, uint8(i), paintings[name]...))
	}
	return imported
}

// twoPeople has organised three photos of red and three of green, alice's.
func twoPeople(t *testing.T) (service *photos.Service, imported map[string]photos.Asset, red, green photos.Person) {
	t.Helper()
	service, _ = newPeopleService(t)
	private, _ := libraries(t, service, alice)
	imported = importPeople(t, service, private, map[string][]int{"r1": {0}, "r2": {0}, "r3": {0}, "both": {0, 1}, "g1": {1}, "g2": {1}})
	organise(t, service, newFacingEmbedder())
	found := people(t, service, alice, false)
	if len(found) != 2 || found[0].Photos != 4 || found[1].Photos != 3 {
		t.Fatalf("People() = %+v; want red in four photos and green in three", found)
	}
	return service, imported, found[0], found[1]
}

func rename(t *testing.T, service *photos.Service, personID, name string) {
	t.Helper()
	if _, err := service.UpdatePerson(context.Background(), alice, personID, photos.PersonChange{Name: &name}); err != nil {
		t.Fatalf("UpdatePerson() error = %v", err)
	}
}

func personPhotos(t *testing.T, service *photos.Service, p photos.Principal, personID string) []string {
	t.Helper()
	page, err := service.PersonPhotos(context.Background(), p, personID, "", 100)
	if err != nil {
		t.Fatalf("PersonPhotos() error = %v", err)
	}
	return slices.Sorted(slices.Values(names(page.Assets)))
}

// inPhoto is who a photo's details say is in it.
func inPhoto(t *testing.T, service *photos.Service, assetID string) []photos.AssetPerson {
	t.Helper()
	details, err := service.Get(context.Background(), alice, assetID)
	if err != nil {
		t.Fatal(err)
	}
	return details.People
}

// checkAvatar expects a square picture of the face or pet.
func checkAvatar(t *testing.T, service *photos.Service, occurrence string) {
	t.Helper()
	avatar, err := service.OccurrenceAvatar(context.Background(), alice, occurrence)
	if err != nil {
		t.Fatalf("OccurrenceAvatar() error = %v", err)
	}
	if config, _, err := image.DecodeConfig(bytes.NewReader(avatar)); err != nil || config.Width != config.Height {
		t.Fatalf("avatar = %+v, %v; want a square JPEG", config, err)
	}
}

func TestFacesShareTheDetectionInputAndClusterIntoPeople(t *testing.T) {
	service, _ := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	worker := newFacingEmbedder()
	// Red is in four photos, green in three, blue only twice: too few.
	importPeople(t, service, private, map[string][]int{"1": {0}, "2": {0, 1}, "3": {1, -1, 0}, "4": {2, 0, 1}, "5": {2}})
	organise(t, service, worker)

	if len(worker.faceInputs) != 5 || len(worker.inputs) != 5 {
		t.Fatalf("face scans %d, detections %d; want one of each per photo", len(worker.faceInputs), len(worker.inputs))
	}
	for i, input := range worker.faceInputs {
		config, _, err := image.DecodeConfig(bytes.NewReader(input))
		if err != nil || config != worker.inputs[i] {
			t.Fatalf("face input %d = %+v, %v; want the detection's input %+v", i, config, err, worker.inputs[i])
		}
	}
	found := people(t, service, alice, false)
	if len(found) != 2 {
		t.Fatalf("People() = %+v; want red and green", found)
	}
	for i, want := range [][]string{{"1", "2", "3", "4"}, {"2", "3", "4"}} {
		person := found[i]
		checkAvatar(t, service, person.CoverID)
		if same := (photos.Person{ID: person.ID, LibraryID: private.ID, Kind: photos.PersonKindPerson, Photos: len(want),
			CoverID: person.CoverID, CanChange: true}); person != same {
			t.Errorf("person %d = %+v, want %+v", i, person, same)
		}
		if got := personPhotos(t, service, alice, person.ID); !slices.Equal(got, want) {
			t.Errorf("person %d is in %v, want %v", i, got, want)
		}
	}
}

func TestTwoFacesOfOnePhotoNeverShareAPerson(t *testing.T) {
	service, _ := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	// Two red faces in each photo: twins, or one person twice.
	imported := importPeople(t, service, private, map[string][]int{"a": {0, 0}, "b": {0, 0}, "c": {0, 0}})
	organise(t, service, newFacingEmbedder())
	if found := people(t, service, alice, true); len(found) != 2 || found[0].Photos != 3 || found[1].Photos != 3 {
		t.Fatalf("People() = %+v; want the two faces as two people in three photos", found)
	}
	for name, asset := range imported {
		if in := inPhoto(t, service, asset.ID); len(in) != 2 || in[0].PersonID == "" || in[0].PersonID == in[1].PersonID {
			t.Errorf("%s holds %+v, want two people", name, in)
		}
	}
}

func TestNamesMergesAndRemovalsSurviveARescan(t *testing.T) {
	ctx := context.Background()
	service, root := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	worker := newFacingEmbedder()
	removed := importPeople(t, service, private, map[string][]int{"a": {0}, "b": {0}, "c": {0}, "d": {0}})["d"]
	organise(t, service, worker)
	red := people(t, service, alice, false)[0]
	rename(t, service, red.ID, "小明")
	if err := service.RemoveFromPerson(ctx, alice, red.ID, removed.ID); err != nil {
		t.Fatalf("RemoveFromPerson() error = %v", err)
	}
	// Clustering may not give the photo back, nor may new face models, which
	// come with a release and scan every photo again.
	kept := func(stage string, scans int) {
		t.Helper()
		organise(t, service, worker)
		if len(worker.faceInputs) != scans {
			t.Fatalf("%s: %d face scans, want %d", stage, len(worker.faceInputs), scans)
		}
		found := people(t, service, alice, false)
		if len(found) != 1 || found[0].ID != red.ID || found[0].Name != "小明" {
			t.Fatalf("%s: People() = %+v; want 小明 kept", stage, found)
		}
		if got := personPhotos(t, service, alice, red.ID); !slices.Equal(got, []string{"a", "b", "c"}) {
			t.Fatalf("%s: 小明's photos = %v", stage, got)
		}
	}
	kept("after the removal", 4)
	worker.setFaceModel("faces-2")
	_ = service.Close()
	service = openPeopleService(t, root)
	kept("after the rescan", 8)
	in := inPhoto(t, service, removed.ID)
	if len(in) != 1 || in[0].PersonID != "" {
		t.Fatalf("the removed photo holds %+v; want its face with nobody", in)
	}

	// Saying who the face is puts it back.
	details, err := service.AssignOccurrence(ctx, alice, removed.ID, in[0].OccurrenceID, red.ID, "")
	if err != nil || details.People[0].Name != "小明" {
		t.Fatalf("AssignOccurrence() = %+v, %v", details.People, err)
	}
	if got := personPhotos(t, service, alice, red.ID); !slices.Equal(got, []string{"a", "b", "c", "d"}) {
		t.Fatalf("小明's photos after assigning = %v", got)
	}
}

// Merging keeps the name and moves every photo; of a photo with both of
// them, the merged one's face stays with nobody, since two faces of one photo
// are not one person. A hidden person is listed only on request.
func TestMergingPeopleKeepsTheNameAndEveryPhoto(t *testing.T) {
	ctx := context.Background()
	service, imported, red, green := twoPeople(t)
	rename(t, service, green.ID, "奶奶")
	merged, err := service.MergePeople(ctx, alice, green.ID, red.ID)
	if err != nil || merged.ID != red.ID || merged.Name != "奶奶" || merged.Photos != 6 {
		t.Fatalf("MergePeople() = %+v, %v; want 奶奶 in 6 photos", merged, err)
	}
	if got := people(t, service, alice, true); len(got) != 1 || got[0] != merged {
		t.Fatalf("People() after merging = %+v, want %+v alone", got, merged)
	}
	var with []string
	for _, person := range inPhoto(t, service, imported["both"].ID) {
		with = append(with, person.PersonID)
	}
	if !slices.Equal(with, []string{red.ID, ""}) {
		t.Errorf("the photo with both holds %q, want red's face and one with nobody", with)
	}
	hide := true
	if hidden, err := service.UpdatePerson(ctx, alice, merged.ID, photos.PersonChange{Hidden: &hide}); err != nil || !hidden.Hidden {
		t.Fatalf("hiding = %+v, %v", hidden, err)
	}
	if shown, all := people(t, service, alice, false), people(t, service, alice, true); len(shown) != 0 || len(all) != 1 {
		t.Fatalf("a hidden person: People() = %+v, with the hidden %+v", shown, all)
	}
}

// Saying a face is someone new makes that person, with the face alone, and a
// member picks which face stands for a person.
func TestMembersSayWhoAFaceIsAndPickTheCover(t *testing.T) {
	ctx := context.Background()
	service, imported, red, green := twoPeople(t)
	face := inPhoto(t, service, imported["r1"].ID)[0].OccurrenceID
	details, err := service.AssignOccurrence(ctx, alice, imported["r1"].ID, face, "", " 小明 ")
	if err != nil || len(details.People) != 1 || details.People[0].Name != "小明" || details.People[0].OccurrenceID != face {
		t.Fatalf("AssignOccurrence(someone new) = %+v, %v", details.People, err)
	}
	cover := inPhoto(t, service, imported["r2"].ID)[0].OccurrenceID
	if red.CoverID == cover {
		cover = inPhoto(t, service, imported["r3"].ID)[0].OccurrenceID
	}
	red.Photos, red.CoverID = 3, cover
	if changed, err := service.UpdatePerson(ctx, alice, red.ID, photos.PersonChange{CoverID: &cover}); err != nil || changed != red {
		t.Fatalf("UpdatePerson(cover) = %+v, %v; want %+v", changed, err, red)
	}
	ming := photos.Person{ID: details.People[0].PersonID, LibraryID: red.LibraryID, Kind: red.Kind, Name: "小明", Photos: 1, CoverID: face, CanChange: true}
	got := people(t, service, alice, false)
	if len(got) != 3 || got[0] != ming || !slices.Contains(got, red) || !slices.Contains(got, green) {
		t.Fatalf("People() = %+v\nwant %+v first, then %+v and %+v", got, ming, red, green)
	}
}

func TestPeopleRefuseWhatMakesNoSense(t *testing.T) {
	ctx := context.Background()
	service, imported, red, green := twoPeople(t)
	longest, photo := strings.Repeat("名", photos.MaxPersonNameRunes), imported["r1"].ID
	long := longest + "名"
	face := inPhoto(t, service, photo)[0].OccurrenceID
	for name, refused := range map[string]struct {
		do   func() error
		want error
	}{
		"a long name": {func() error {
			_, err := service.UpdatePerson(ctx, alice, red.ID, photos.PersonChange{Name: &long})
			return err
		}, photos.ErrInvalidName},
		"another person's cover": {func() error {
			_, err := service.UpdatePerson(ctx, alice, red.ID, photos.PersonChange{CoverID: &green.CoverID})
			return err
		}, photos.ErrConflict},
		"merging with itself": {func() error { _, err := service.MergePeople(ctx, alice, red.ID, red.ID); return err }, photos.ErrConflict},
		"a face for nobody new": {func() error {
			_, err := service.AssignOccurrence(ctx, alice, photo, face, "", " ")
			return err
		}, photos.ErrInvalidName},
	} {
		if err := refused.do(); !errors.Is(err, refused.want) {
			t.Errorf("%s: error = %v, want %v", name, err, refused.want)
		}
	}
	if got := people(t, service, alice, true); !slices.Equal(got, []photos.Person{red, green}) {
		t.Errorf("People() after the refusals = %+v", got)
	}
	rename(t, service, red.ID, longest)
}

func TestEveryMemberMaintainsTheSharedLibrarysPeople(t *testing.T) {
	ctx := context.Background()
	service, _ := newPeopleService(t)
	private, shared := libraries(t, service, alice)
	importPeople(t, service, shared, map[string][]int{"a": {2}, "b": {2}, "c": {2}})
	importPeople(t, service, private, map[string][]int{"d": {3}, "e": {3}, "f": {3}})
	organise(t, service, newFacingEmbedder())
	seen := people(t, service, bob, false)
	if len(seen) != 1 || seen[0].LibraryID != shared.ID || !seen[0].CanChange {
		t.Fatalf("bob's People() = %+v; want the shared library's person, changeable", seen)
	}
	name := "旺财"
	if changed, err := service.UpdatePerson(ctx, bob, seen[0].ID, photos.PersonChange{Name: &name}); err != nil || changed.Name != name {
		t.Fatalf("bob's UpdatePerson() = %+v, %v", changed, err)
	}
	// An administrator viewing alice's private library sees her people but
	// may not change them.
	viewer := photos.Principal{UserID: admin.UserID, Admin: true, Viewing: []photos.ViewingGrant{
		{GrantID: "grant:1", OwnerUserID: alice.UserID, ExpiresAt: newClock().Now().Add(time.Hour)}}}
	viewed, err := service.People(ctx, viewer, private.ID, false)
	hers := slices.IndexFunc(viewed, func(person photos.Person) bool { return person.LibraryID == private.ID })
	if err != nil || hers < 0 || viewed[hers].CanChange {
		t.Fatalf("viewing admin's People() = %+v, %v; want alice's person, read-only", viewed, err)
	}
	if _, err := service.UpdatePerson(ctx, viewer, viewed[hers].ID, photos.PersonChange{Name: &name}); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("viewing admin's UpdatePerson() error = %v, want forbidden", err)
	}
}

func TestFacesWithoutACalibrationFindNobody(t *testing.T) {
	service := openAI(t, "", photos.Options{})
	private, _ := libraries(t, service, alice)
	worker := newFacingEmbedder()
	importPeople(t, service, private, map[string][]int{"a": {0}, "b": {0}, "c": {0}})
	organise(t, service, worker)
	if got := people(t, service, alice, true); len(worker.faceInputs) != 3 || len(got) != 0 {
		t.Fatalf("%d face scans and People() = %+v; want every photo scanned and nobody found", len(worker.faceInputs), got)
	}
}

func TestAPersonsNameKeepsSearchToTheirPhotos(t *testing.T) {
	service, _, red, green := twoPeople(t)
	rename(t, service, red.ID, "小明")
	rename(t, service, green.ID, "小红")
	for query, want := range map[string]struct{ people, photos []string }{
		"小明":    {[]string{"小明"}, []string{"both", "r1", "r2", "r3"}},
		"小明 小红": {[]string{"小明", "小红"}, []string{"both"}},
		// Nobody's name: an ordinary search, by the photos' names.
		"g": {nil, []string{"g1", "g2"}},
	} {
		page := search(t, service, alice, query)
		found := slices.Sorted(slices.Values(names(page.Assets)))
		if !slices.Equal(slices.Sorted(slices.Values(page.People)), want.people) || !slices.Equal(found, want.photos) || page.Closest != len(want.photos) {
			t.Errorf("Search(%s) = %v, people %v, closest %d; want %v of %v", query, found, page.People, page.Closest, want.photos, want.people)
		}
	}
	// The rest of the query ranks the person's photos; here by name.
	if got := names(search(t, service, alice, "小明 r2").Assets); len(got) == 0 || got[0] != "r2" {
		t.Errorf("Search(小明 r2) = %v, want r2 first", got)
	}
}

// Each look-alike is 6 degrees from the one before: neighbours one by one,
// but the last is 18 degrees from the first.
func TestTheCentroidRuleStopsAChainOfLookAlikes(t *testing.T) {
	for rule, want := range map[string]int{photos.RuleNearest: 1, photos.RuleCentroid: 2} {
		clock := newClock()
		service := openAI(t, "", photos.Options{Now: clock.Now, People: []photos.PeopleCalibration{
			{Kind: photos.OccurrenceFace, Model: "faces-1", Threshold: math.Cos(7 * math.Pi / 180), MinCore: 2, Rule: rule}}})
		private, _ := libraries(t, service, alice)
		worker := newFacingEmbedder()
		worker.angles = []float64{0, 6, 12, 18}
		// They arrive in this order.
		for i, person := range []int{0, 0, 1, 2, 3} {
			importPhoto(t, service, alice, private.ID, "", string(rune('a'+i)), peoplePhoto(t, uint8(i), person))
			clock.Advance(time.Minute)
		}
		organise(t, service, worker)
		if found := people(t, service, alice, true); len(found) != want {
			t.Errorf("%s: People() = %+v; want %d", rule, found, want)
		}
	}
}

func TestNewModelsUndoAnOlderModelsMergeAndKeepTheName(t *testing.T) {
	service, root := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	worker := newFacingEmbedder()
	// The old models cannot tell red from green: both at 0 degrees.
	worker.angles = []float64{0, 0}
	imported := importPeople(t, service, private, map[string][]int{"r1": {0}, "r2": {0}, "r3": {0}, "g1": {1}, "g2": {1}, "g3": {1}})
	organise(t, service, worker)
	mixed := people(t, service, alice, false)
	if len(mixed) != 1 || mixed[0].Photos != 6 {
		t.Fatalf("People() under the old models = %+v; want one mixed person", mixed)
	}
	// The member names the person from a red photo, confirming that face.
	photo := imported["r1"].ID
	if _, err := service.AssignOccurrence(context.Background(), alice, photo, inPhoto(t, service, photo)[0].OccurrenceID, mixed[0].ID, ""); err != nil {
		t.Fatal(err)
	}
	rename(t, service, mixed[0].ID, "小红")

	// New models, with a release, tell them apart: the name stays with red,
	// green leaves.
	worker.setFaceModel("faces-2")
	worker.angles = []float64{0, 90}
	_ = service.Close()
	service = openPeopleService(t, root)
	organise(t, service, worker)
	if got := personPhotos(t, service, alice, mixed[0].ID); !slices.Equal(got, []string{"r1", "r2", "r3"}) {
		t.Fatalf("小红's photos after the new models = %v", got)
	}
	if found := people(t, service, alice, false); len(found) != 2 || found[0].Name != "小红" || found[1].Name != "" || found[1].Photos != 3 {
		t.Fatalf("People() after the new models = %+v; want 小红 and green apart", found)
	}
}
