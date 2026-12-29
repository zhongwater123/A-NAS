package photos_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// A member's AI assistant (ADR 0024) reads what the member owns and what the
// shared library holds. It never writes, never sees what the member could see
// only as an administrator through a viewing grant, and creates nothing.

func TestAssistantSeesOnlyTheMembersOwnAndSharedLibraries(t *testing.T) {
	ctx := context.Background()
	service, clock, root := newService(t)
	alicePrivate, shared := libraries(t, service, namedAlice)
	adminPrivate, _ := libraries(t, service, admin)
	importPhoto(t, service, namedAlice, alicePrivate.ID, "", "beach-alice.png", encodePNG(1))
	own := importPhoto(t, service, admin, adminPrivate.ID, "", "beach-admin.png", encodePNG(1))
	importPhoto(t, service, bob, shared.ID, "", "beach-shared.png", encodePNG(3))
	// The administrator is viewing alice's private library right now; bob has
	// never opened Photos.
	viewer := photos.Principal{UserID: admin.UserID, Username: "admin", Admin: true, Viewing: []photos.ViewingGrant{
		{GrantID: "grant:1", OwnerUserID: alice.UserID, ExpiresAt: clock.Now().Add(time.Hour)},
	}}
	assistantOfAdmin, assistantOfCarol := viewer, namedCarol
	assistantOfAdmin.Assistant, assistantOfCarol.Assistant = true, true
	before := everythingStored(t, catalogDB(t, root))

	for _, test := range []struct {
		assistant photos.Principal
		libraries []string
		found     []string
	}{
		{assistantOfAdmin, []string{adminPrivate.ID, shared.ID}, []string{"beach-admin.png", "beach-shared.png"}},
		{assistantOfCarol, []string{shared.ID}, []string{"beach-shared.png"}},
	} {
		all, err := service.Libraries(ctx, test.assistant)
		if err != nil {
			t.Fatalf("Libraries() error = %v", err)
		}
		var ids []string
		for _, lib := range all {
			if lib.Viewing != nil {
				t.Errorf("the assistant lists %+v through a viewing grant", lib)
			}
			ids = append(ids, lib.ID)
		}
		if !slices.Equal(ids, test.libraries) {
			t.Errorf("%s: Libraries() = %v, want %v", test.assistant.Username, ids, test.libraries)
		}
		if got := slices.Sorted(slices.Values(names(search(t, service, test.assistant, "beach").Assets))); !slices.Equal(got, test.found) {
			t.Errorf("%s: Search() = %v, want %v", test.assistant.Username, got, test.found)
		}
		if _, err := service.TagCounts(ctx, test.assistant, ""); err != nil {
			t.Errorf("%s: TagCounts() error = %v", test.assistant.Username, err)
		}
	}
	unchanged(t, catalogDB(t, root), before)

	for name, read := range map[string]func() error{
		"Search": func() error {
			_, err := service.Search(ctx, assistantOfAdmin, photos.SearchRequest{Query: "beach", Viewing: alicePrivate.ID})
			return err
		},
		"Timeline":  func() error { _, err := service.Timeline(ctx, assistantOfAdmin, alicePrivate.ID, "", 10); return err },
		"TagCounts": func() error { _, err := service.TagCounts(ctx, assistantOfAdmin, alicePrivate.ID); return err },
	} {
		if err := read(); !errors.Is(err, photos.ErrNotFound) {
			t.Errorf("%s() in the viewed library error = %v, want ErrNotFound", name, err)
		}
	}
	// Whoever else keeps the photo is told to the member alone.
	for p, want := range map[*photos.Principal][]string{&viewer: {"alice"}, &assistantOfAdmin: nil} {
		if asset, err := service.Get(ctx, *p, own.ID); err != nil || !slices.Equal(asset.AlsoKeptBy, want) {
			t.Errorf("Get() by the assistant (%v) = kept by %v too, %v; want %v", p.Assistant, asset.AlsoKeptBy, err, want)
		}
	}
}

func TestAssistantChangesNothing(t *testing.T) {
	ctx := context.Background()
	member := namedAlice
	// The assistant acts for alice; the name it carries must not rename her library.
	assistant := photos.Principal{UserID: alice.UserID, Username: "someone-else", Assistant: true}
	root, worker := filepath.Join(t.TempDir(), "photos"), newFacingEmbedder()
	service := openAI(t, root, photos.Options{AI: worker, Labels: colourLabels(t, "fake-1"),
		People: []photos.PeopleCalibration{{Kind: photos.OccurrenceFace, Model: "faces-1", Threshold: 0.9, MinCore: 3}}})
	private, shared := libraries(t, service, member)
	imported := importPeople(t, service, private, map[string][]int{"r1": {0}, "r2": {0}, "r3": {0}, "g1": {1}, "g2": {1}, "g3": {1}})
	own, tagged, trashed := imported["r1"], imported["r2"], imported["g3"]
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	directory, err := service.CreateDirectory(ctx, member, private.ID, "", "Trip")
	must(err)
	album, err := service.CreateAlbum(ctx, member, private.ID, "Trip")
	must(err)
	_, err = service.AddTag(ctx, member, tagged.ID, "青岛")
	must(err)
	_, err = service.AddToAlbum(ctx, member, album.ID, tagged.ID)
	must(err)
	organise(t, service, worker)
	found := people(t, service, assistant, false)
	if len(found) != 2 || found[0].CanChange || found[1].CanChange {
		t.Fatalf("the assistant's People() = %+v, want two it may not change", found)
	}
	face := inPhoto(t, service, own.ID)[0].OccurrenceID
	_, err = service.Trash(ctx, member, trashed.ID)
	must(err)
	before := everythingStored(t, catalogDB(t, root))

	name, hide := "Beach", true
	for what, write := range map[string]func() error{
		"tag":           func() error { _, err := service.AddTag(ctx, assistant, own.ID, "海边"); return err },
		"untag":         func() error { _, err := service.RemoveTag(ctx, assistant, tagged.ID, "青岛"); return err },
		"hide-ai-label": func() error { _, err := service.HideAILabel(ctx, assistant, own.ID, "red"); return err },
		"rename": func() error {
			_, err := service.Update(ctx, assistant, own.ID, photos.AssetUpdate{Name: &name})
			return err
		},
		"move": func() error {
			_, err := service.Update(ctx, assistant, own.ID, photos.AssetUpdate{DirectoryID: &directory.ID})
			return err
		},
		"trash":             func() error { _, err := service.Trash(ctx, assistant, own.ID); return err },
		"album":             func() error { _, err := service.CreateAlbum(ctx, assistant, private.ID, name); return err },
		"rename-album":      func() error { _, err := service.RenameAlbum(ctx, assistant, album.ID, name); return err },
		"delete-album":      func() error { return service.DeleteAlbum(ctx, assistant, album.ID) },
		"add-to-album":      func() error { _, err := service.AddToAlbum(ctx, assistant, album.ID, own.ID); return err },
		"remove-from-album": func() error { return service.RemoveFromAlbum(ctx, assistant, album.ID, tagged.ID) },
		"directory":         func() error { _, err := service.CreateDirectory(ctx, assistant, shared.ID, "", name); return err },
		"rename-directory": func() error {
			_, err := service.UpdateDirectory(ctx, assistant, directory.ID, photos.DirectoryUpdate{Name: &name})
			return err
		},
		"delete-directory": func() error { return service.DeleteDirectory(ctx, assistant, directory.ID) },
		"empty-trash":      func() error { _, err := service.EmptyTrash(ctx, assistant, private.ID, time.Now()); return err },
		"open":             func() error { _, err := service.Open(ctx, assistant, own.ID); return err },
		"thumbnail":        func() error { _, err := service.Thumbnail(ctx, assistant, own.ID); return err },
		"name-person": func() error {
			_, err := service.UpdatePerson(ctx, assistant, found[0].ID, photos.PersonChange{Name: &name})
			return err
		},
		"hide-person": func() error {
			_, err := service.UpdatePerson(ctx, assistant, found[0].ID, photos.PersonChange{Hidden: &hide})
			return err
		},
		"merge-people":       func() error { _, err := service.MergePeople(ctx, assistant, found[1].ID, found[0].ID); return err },
		"remove-from-person": func() error { return service.RemoveFromPerson(ctx, assistant, found[0].ID, own.ID) },
		"say-who": func() error {
			_, err := service.AssignOccurrence(ctx, assistant, own.ID, face, found[1].ID, "")
			return err
		},
		"people-off":        func() error { _, err := service.SetPeople(ctx, assistant, private.ID, false); return err },
		"shared-people-off": func() error { _, err := service.SetPeople(ctx, assistant, shared.ID, false); return err },
	} {
		if err := write(); !errors.Is(err, photos.ErrForbidden) {
			t.Errorf("%s error = %v, want ErrForbidden", what, err)
		}
	}
	// Restoring needs the right to change, so the trash stays out of sight.
	if _, err := service.Get(ctx, assistant, trashed.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("Get() of a trashed photo error = %v, want ErrNotFound", err)
	}
	all, err := service.Libraries(ctx, assistant)
	if err != nil || all[0].ID != private.ID || all[0].OwnerName != "alice" || all[0].CanSetPeople || all[1].CanSetPeople {
		t.Errorf("the assistant's Libraries() = %+v, %v; want alice's, still named alice, people not its to switch", all, err)
	}
	unchanged(t, catalogDB(t, root), before)
}
