package photos_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// photoErr is the error of a call whose result the test does not read.
func photoErr[T any](_ T, err error) error { return err }

// commits returns a value that changes with every commit to the catalog of
// root, so that a test can show that a refusal wrote nothing at all.
func commits(t *testing.T, root string) func() int {
	t.Helper()
	db := catalogDB(t, root)
	db.SetMaxOpenConns(1)
	return func() int {
		t.Helper()
		var version int
		if err := db.QueryRow("PRAGMA data_version").Scan(&version); err != nil {
			t.Fatal(err)
		}
		return version
	}
}

// Alice keeps a photo in an album, a trashed photo and a directory in her
// private library, and the same in the shared one. The matrix says what
// everyone else may do with them; whoever is refused has changed nothing.
func TestPolicyMatrix(t *testing.T) {
	ctx := t.Context()
	service, c, root := newService(t)
	ok, notFound, forbidden := error(nil), photos.ErrNotFound, photos.ErrForbidden

	viewing := func(expires time.Time) []photos.ViewingGrant {
		return []photos.ViewingGrant{{OwnerUserID: alice.UserID, ExpiresAt: expires}}
	}
	valid := viewing(c.Now().Add(time.Hour))
	principals := []struct {
		name string
		p    photos.Principal
	}{
		{"owner", alice},
		{"member", bob},
		{"admin", admin},
		{"viewing admin", photos.Principal{UserID: admin.UserID, Admin: true, Viewing: valid}},
		{"expired viewing admin", photos.Principal{UserID: admin.UserID, Admin: true, Viewing: viewing(c.Now())}},
		// A grant means nothing without the admin role.
		{"member with a grant", photos.Principal{UserID: bob.UserID, Viewing: valid}},
		{"owner's assistant", photos.Principal{UserID: alice.UserID, Assistant: true}},
		{"viewing admin's assistant", photos.Principal{UserID: admin.UserID, Admin: true, Assistant: true, Viewing: valid}},
	}
	// Each right in the order of principals.
	rights := map[string]map[string][]error{
		"private": {
			"view":           {ok, notFound, notFound, ok, notFound, notFound, ok, notFound},
			"read pixels":    {ok, notFound, notFound, ok, notFound, notFound, forbidden, forbidden},
			"add":            {ok, notFound, notFound, forbidden, notFound, notFound, forbidden, notFound},
			"change":         {ok, notFound, notFound, forbidden, notFound, notFound, forbidden, notFound},
			"change trashed": {ok, notFound, notFound, notFound, notFound, notFound, notFound, notFound},
			"copy":           {ok, notFound, notFound, forbidden, notFound, notFound, forbidden, notFound},
			"put into album": {ok, notFound, notFound, forbidden, notFound, notFound, forbidden, forbidden},
		},
		"shared": {
			"view":           {ok, ok, ok, ok, ok, ok, ok, ok},
			"read pixels":    {ok, ok, ok, ok, ok, ok, forbidden, forbidden},
			"add":            {ok, ok, ok, ok, ok, ok, forbidden, forbidden},
			"change":         {ok, forbidden, ok, ok, ok, forbidden, forbidden, forbidden},
			"change trashed": {ok, notFound, ok, ok, ok, notFound, notFound, notFound},
			"copy":           {ok, ok, ok, ok, ok, ok, forbidden, forbidden},
			"put into album": {ok, ok, ok, ok, ok, ok, forbidden, forbidden},
		},
	}

	alicePrivate, shared := libraries(t, service, alice)
	type belongings struct{ library, photo, album string }
	own := map[string]belongings{}
	for _, p := range []photos.Principal{alice, bob, admin} {
		private, _ := libraries(t, service, p)
		album, err := service.CreateAlbum(ctx, p, private.ID, "own")
		if err != nil {
			t.Fatal(err)
		}
		own[p.UserID] = belongings{private.ID, importPhoto(t, service, p, private.ID, "", "own.png", encodePNG(2)).ID, album.ID}
	}
	processAll(t, service)
	created := 0
	name := func() string { created++; return fmt.Sprintf("name %d", created) }

	var library, photo, trashed, directory, album string
	prepare := func() {
		t.Helper()
		aDirectory, directoryErr := service.CreateDirectory(ctx, alice, library, "", name())
		anAlbum, albumErr := service.CreateAlbum(ctx, alice, library, name())
		aPhoto, copyErr := service.Copy(ctx, alice, own[alice.UserID].photo, library, "")
		aTrashed, trashedErr := service.Copy(ctx, alice, own[alice.UserID].photo, library, "")
		if err := errors.Join(directoryErr, albumErr, copyErr, trashedErr); err != nil {
			t.Fatal(err)
		}
		directory, album, photo, trashed = aDirectory.ID, anAlbum.ID, aPhoto.ID, aTrashed.ID
		_, trashErr := service.Trash(ctx, alice, trashed)
		_, addErr := service.AddToAlbum(ctx, alice, album, photo)
		if err := errors.Join(trashErr, addErr); err != nil {
			t.Fatal(err)
		}
	}
	operations := []struct {
		name, right string
		run         func(photos.Principal) error
	}{
		{"get", "view", func(p photos.Principal) error { return photoErr(service.Get(ctx, p, photo)) }},
		{"timeline", "view", func(p photos.Principal) error { return photoErr(service.Timeline(ctx, p, library, "", 1)) }},
		{"month", "view", func(p photos.Principal) error {
			return photoErr(service.TimelineInMonth(ctx, p, library, "2026-10", "", 1))
		}},
		{"albums", "view", func(p photos.Principal) error { return photoErr(service.Albums(ctx, p, library)) }},
		{"album photos", "view", func(p photos.Principal) error { return photoErr(service.AlbumPhotos(ctx, p, album, "", 1)) }},
		{"open", "read pixels", func(p photos.Principal) error {
			content, err := service.Open(ctx, p, photo)
			if err == nil {
				_ = content.Reader.Close()
			}
			return err
		}},
		{"thumbnail", "read pixels", func(p photos.Principal) error {
			content, err := service.Thumbnail(ctx, p, photo)
			if err == nil {
				_ = content.Reader.Close()
			}
			return err
		}},
		{"import", "add", func(p photos.Principal) error {
			return photoErr(service.Import(ctx, p, photos.ImportRequest{
				LibraryID: library, DirectoryID: directory, Name: "new.png", Content: bytes.NewReader(encodePNG(3)),
			}))
		}},
		{"copy in", "add", func(p photos.Principal) error {
			return photoErr(service.Copy(ctx, p, own[p.UserID].photo, library, directory))
		}},
		{"create directory", "add", func(p photos.Principal) error {
			return photoErr(service.CreateDirectory(ctx, p, library, directory, name()))
		}},
		{"create album", "add", func(p photos.Principal) error { return photoErr(service.CreateAlbum(ctx, p, library, name())) }},
		{"rename", "change", func(p photos.Principal) error {
			return photoErr(service.Update(ctx, p, photo, photos.AssetUpdate{Name: new("x.png")}))
		}},
		{"tag", "change", func(p photos.Principal) error { return photoErr(service.AddTag(ctx, p, photo, "x")) }},
		{"trash", "change", func(p photos.Principal) error { return photoErr(service.Trash(ctx, p, photo)) }},
		{"restore", "change trashed", func(p photos.Principal) error { return photoErr(service.Restore(ctx, p, trashed)) }},
		{"purge", "change trashed", func(p photos.Principal) error { return service.Purge(ctx, p, trashed) }},
		{"rename directory", "change", func(p photos.Principal) error {
			return photoErr(service.UpdateDirectory(ctx, p, directory, photos.DirectoryUpdate{Name: new(name())}))
		}},
		{"delete directory", "change", func(p photos.Principal) error { return service.DeleteDirectory(ctx, p, directory) }},
		{"rename album", "change", func(p photos.Principal) error { return photoErr(service.RenameAlbum(ctx, p, album, name())) }},
		{"add to album", "change", func(p photos.Principal) error {
			return photoErr(service.AddToAlbum(ctx, p, album, own[p.UserID].photo))
		}},
		{"remove from album", "change", func(p photos.Principal) error { return service.RemoveFromAlbum(ctx, p, album, photo) }},
		{"delete album", "change", func(p photos.Principal) error { return service.DeleteAlbum(ctx, p, album) }},
		{"copy to own library", "copy", func(p photos.Principal) error {
			return photoErr(service.Copy(ctx, p, photo, own[p.UserID].library, ""))
		}},
		{"copy to shared library", "copy", func(p photos.Principal) error { return photoErr(service.Copy(ctx, p, photo, shared.ID, "")) }},
		{"put into own album", "put into album", func(p photos.Principal) error {
			return photoErr(service.AddToAlbum(ctx, p, own[p.UserID].album, photo))
		}},
	}

	version := commits(t, root)
	for kind, id := range map[string]string{"private": alicePrivate.ID, "shared": shared.ID} {
		library = id
		prepare()
		for _, operation := range operations {
			for i, principal := range principals {
				want, before := rights[kind][operation.right][i], version()
				got := operation.run(principal.p)
				if !errors.Is(got, want) || want == nil && got != nil {
					t.Errorf("%s: %s of alice's in her %s library: %v, want %v", principal.name, operation.name, kind, got, want)
				}
				if version() == before {
					continue
				}
				if want != nil {
					t.Errorf("%s: the refused %s wrote to the catalog", principal.name, operation.name)
				}
				prepare()
			}
		}
	}
}

// Everyone opens their own library and the shared one. An administrator also
// opens, once each, those they are viewing, which only a member who has used
// the photo library has.
func TestLibrariesAreTheOwnTheSharedAndTheViewed(t *testing.T) {
	service, c, _ := newService(t)
	alicePrivate, shared := libraries(t, service, alice)
	adminPrivate, _ := libraries(t, service, admin)
	tomorrow := c.Now().Add(24 * time.Hour)
	grants := []photos.ViewingGrant{
		{OwnerUserID: alice.UserID, ExpiresAt: tomorrow},
		{OwnerUserID: alice.UserID, ExpiresAt: tomorrow},
		{OwnerUserID: bob.UserID, ExpiresAt: tomorrow},
	}
	viewer := photos.Principal{UserID: admin.UserID, Admin: true, Viewing: grants}

	open := func(p photos.Principal, want ...string) {
		t.Helper()
		all, err := service.Libraries(context.Background(), p)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, lib := range all {
			ids = append(ids, lib.ID)
			if viewed := lib.ID == alicePrivate.ID && p.UserID != alice.UserID; viewed != (lib.Viewing != nil) {
				t.Errorf("%+v: library %+v; want a grant on a viewed one alone", p, lib)
			}
		}
		if !slices.Equal(ids, want) {
			t.Errorf("%+v opens %v, want %v", p, ids, want)
		}
	}
	open(viewer, adminPrivate.ID, shared.ID, alicePrivate.ID)
	open(admin, adminPrivate.ID, shared.ID)
	open(photos.Principal{UserID: alice.UserID, Viewing: []photos.ViewingGrant{{OwnerUserID: admin.UserID, ExpiresAt: tomorrow}}},
		alicePrivate.ID, shared.ID)
	c.Advance(24 * time.Hour)
	open(viewer, adminPrivate.ID, shared.ID)

	if _, err := service.Libraries(context.Background(), photos.Principal{}); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("Libraries() for nobody = %v, want ErrForbidden", err)
	}
}
