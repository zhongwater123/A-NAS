package photos_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func TestTurningPeopleOffClearsWhatWasRecognisedAndKeepsNames(t *testing.T) {
	ctx := context.Background()
	service, root := newPeopleService(t)
	private, shared := libraries(t, service, alice)
	worker := newFacingEmbedder()
	imported := importPeople(t, service, private, map[string][]int{"a": {0}, "b": {0}, "c": {0}, "d": {0}, "e": {1}, "f": {1}, "g": {1}})
	organise(t, service, worker)
	red := people(t, service, alice, false)[0]
	rename(t, service, red.ID, "小明")
	if err := service.RemoveFromPerson(ctx, alice, red.ID, imported["d"].ID); err != nil {
		t.Fatal(err)
	}
	// One photo is also in the shared library, which keeps people on.
	copied, err := service.Copy(ctx, alice, imported["b"].ID, shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	organise(t, service, worker)
	cleared := inPhoto(t, service, imported["a"].ID)[0].OccurrenceID

	// Only the owner of a private library, and an administrator for the
	// shared one, may turn people off.
	if _, err := service.SetPeople(ctx, alice, shared.ID, false); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("alice's SetPeople(shared) error = %v, want forbidden", err)
	}
	for p, sharedToo := range map[*photos.Principal]bool{&alice: false, &admin: true} {
		all, err := service.Libraries(ctx, *p)
		if err != nil || !all[0].People || !all[0].CanSetPeople || !all[1].People || all[1].CanSetPeople != sharedToo {
			t.Fatalf("%s: Libraries() = %+v, %v; want people on, the shared switch theirs %v", p.UserID, all, err, sharedToo)
		}
	}
	if lib, err := service.SetPeople(ctx, alice, private.ID, false); err != nil || lib.People || !lib.CanSetPeople {
		t.Fatalf("SetPeople(off) = %+v, %v", lib, err)
	}
	if got := people(t, service, alice, true); len(got) != 0 {
		t.Errorf("People() with people off = %+v", got)
	}
	if _, err := service.PersonPhotos(ctx, alice, red.ID, "", 10); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("PersonPhotos() with people off error = %v, want not found", err)
	}
	if got := inPhoto(t, service, imported["a"].ID); len(got) != 0 {
		t.Errorf("who is in a with people off = %+v", got)
	}
	if page := search(t, service, alice, "小明"); len(page.People) != 0 {
		t.Errorf("Search(小明) with people off keeps to %v", page.People)
	}
	// The faces and avatars of photos only the private library holds are
	// gone; the shared library's copy keeps its own.
	sheets, err := filepath.Glob(filepath.Join(root, "derived", "faces-v1", "*", "*.jpg"))
	if err != nil || len(sheets) != 1 {
		t.Errorf("face sheets = %v, %v; want only the shared copy's", sheets, err)
	}
	checkAvatar(t, service, inPhoto(t, service, copied.ID)[0].OccurrenceID)
	if _, err := service.OccurrenceAvatar(ctx, alice, cleared); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("OccurrenceAvatar() of a cleared face error = %v, want not found", err)
	}
	// Nothing is scanned for it any more, and its photos count as organised.
	scanned := len(worker.faceInputs)
	importPhoto(t, service, alice, private.ID, "", "h", peoplePhoto(t, 7, 0))
	organise(t, service, worker)
	if status := aiStatus(t, service, alice); len(worker.faceInputs) != scanned || status.Pending != 0 || status.Ready != 8 {
		t.Errorf("with people off scanned %d photos and AIStatus() = %+v; want none and every photo organised", len(worker.faceInputs)-scanned, status)
	}

	// On again: the seven photos without a scan are scanned; the name and
	// what alice decided come back with the faces.
	if lib, err := service.SetPeople(ctx, alice, private.ID, true); err != nil || !lib.People {
		t.Fatalf("SetPeople(on) = %+v, %v", lib, err)
	}
	organise(t, service, worker)
	if len(worker.faceInputs) != scanned+7 {
		t.Errorf("scanned %d photos after turning on, want the 7 without a scan", len(worker.faceInputs)-scanned)
	}
	if found := people(t, service, alice, false); len(found) != 2 || found[0].ID != red.ID || found[0].Name != "小明" {
		t.Fatalf("People() after turning on = %+v; want 小明 kept", found)
	}
	if got := personPhotos(t, service, alice, red.ID); !slices.Equal(got, []string{"a", "b", "c", "h"}) {
		t.Errorf("小明's photos after turning on = %v; d stays out", got)
	}
}

// TestAnotherMembersPeopleAreIndistinguishableFromNothing checks every path a
// member has into another member's people: each fails exactly as it would for
// IDs that do not exist, changes nothing, and their names find nothing.
func TestAnotherMembersPeopleAreIndistinguishableFromNothing(t *testing.T) {
	ctx := context.Background()
	service, root := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	libraries(t, service, bob)
	libraries(t, service, admin)
	photo := importPeople(t, service, private, map[string][]int{"a": {0}, "b": {0}, "c": {0}})["a"]
	organise(t, service, newFacingEmbedder())
	person := people(t, service, alice, false)[0]
	rename(t, service, person.ID, "小明")
	occurrence := inPhoto(t, service, photo.ID)[0].OccurrenceID
	before := everythingStored(t, catalogDB(t, root))

	name := "小红"
	for what, probe := range map[string]func(library, person, asset, occurrence string) error{
		"person photos": func(_, p, _, _ string) error { _, err := service.PersonPhotos(ctx, bob, p, "", 10); return err },
		"rename": func(_, p, _, _ string) error {
			_, err := service.UpdatePerson(ctx, bob, p, photos.PersonChange{Name: &name})
			return err
		},
		"merge":        func(_, p, _, _ string) error { _, err := service.MergePeople(ctx, bob, p, "person:none"); return err },
		"remove":       func(_, p, a, _ string) error { return service.RemoveFromPerson(ctx, bob, p, a) },
		"assign":       func(_, _, a, o string) error { _, err := service.AssignOccurrence(ctx, bob, a, o, "", "x"); return err },
		"avatar":       func(_, _, _, o string) error { _, err := service.OccurrenceAvatar(ctx, bob, o); return err },
		"switch":       func(l, _, _, _ string) error { _, err := service.SetPeople(ctx, bob, l, false); return err },
		"admin avatar": func(_, _, _, o string) error { _, err := service.OccurrenceAvatar(ctx, admin, o); return err },
	} {
		hidden := probe(private.ID, person.ID, photo.ID, occurrence)
		missing := probe("library:missing", "person:missing", "photo:missing", "face:missing")
		if !errors.Is(hidden, photos.ErrNotFound) || hidden.Error() != missing.Error() {
			t.Errorf("%s: hidden error %v, missing error %v; want the same not-found", what, hidden, missing)
		}
	}
	if got := people(t, service, bob, true); len(got) != 0 {
		t.Errorf("bob's People() = %+v", got)
	}
	if page := search(t, service, bob, "小明"); len(page.People) != 0 || len(page.Assets) != 0 {
		t.Errorf("bob's Search(小明) = %v, people %v", names(page.Assets), page.People)
	}
	unchanged(t, catalogDB(t, root), before)
}
