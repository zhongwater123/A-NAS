package photos_test

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func albumPhotos(t *testing.T, service *photos.Service, p photos.Principal, albumID string) []string {
	t.Helper()
	pages := pagedIDs(t, func(cursor string) (photos.Page, error) {
		return service.AlbumPhotos(context.Background(), p, albumID, cursor, 1)
	})
	return slices.Concat(pages...)
}

func details(t *testing.T, service *photos.Service, p photos.Principal, assetID string) photos.Asset {
	t.Helper()
	asset, err := service.Get(context.Background(), p, assetID)
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	return asset
}

func TestAlbumsGroupPhotosOfTheirOwnLibrary(t *testing.T) {
	service, c, _ := newService(t)
	ctx := t.Context()
	private, shared := libraries(t, service, namedAlice)
	mine := importPhoto(t, service, namedAlice, private.ID, "", "mine.png", encodePNG(10))
	c.Advance(time.Minute)
	theirs := importPhoto(t, service, namedBob, shared.ID, "", "theirs.png", encodePNG(11))
	if _, err := service.AddTag(ctx, namedBob, theirs.ID, "海边"); err != nil {
		t.Fatal(err)
	}
	trip, err := service.CreateAlbum(ctx, namedAlice, private.ID, "旅行")
	if err != nil {
		t.Fatalf("CreateAlbum() error = %v", err)
	}
	// holds checks the photos of the album, the newest first, and how the
	// library lists the album.
	holds := func(name string, ids ...string) {
		t.Helper()
		if got := albumPhotos(t, service, namedAlice, trip.ID); !slices.Equal(got, ids) {
			t.Fatalf("album photos = %v, want %v", got, ids)
		}
		listed, err := service.Albums(ctx, namedAlice, private.ID)
		if err != nil || len(listed) != 1 || listed[0].ID != trip.ID || listed[0].Name != name || listed[0].Photos != len(ids) || listed[0].CoverID != ids[0] {
			t.Fatalf("Albums() = %+v, %v; want %s with %d photos and the newest as its cover", listed, err, name, len(ids))
		}
	}

	// A photo of the album's library joins as itself, once.
	for range 2 {
		added, err := service.AddToAlbum(ctx, namedAlice, trip.ID, mine.ID)
		if err != nil || added.ID != mine.ID {
			t.Fatalf("AddToAlbum(same library) = %s, %v; want the photo itself", added.ID, err)
		}
	}
	holds("旅行", mine.ID)
	// A photo of another library is copied in, tags and all.
	copied, err := service.AddToAlbum(ctx, namedAlice, trip.ID, theirs.ID)
	if err != nil || copied.ID == theirs.ID || copied.LibraryID != private.ID || !slices.Equal(copied.Tags, []string{"海边"}) {
		t.Fatalf("AddToAlbum(other library) = %+v, %v; want a tagged copy in Alice's library", copied, err)
	}
	holds("旅行", copied.ID, mine.ID)
	if got := details(t, service, namedAlice, mine.ID).Albums; !reflect.DeepEqual(got, []photos.AlbumRef{{ID: trip.ID, Name: "旅行"}}) {
		t.Fatalf("photo albums = %+v", got)
	}

	// Trashed photos leave the album's listing until restored.
	if _, err := service.Trash(ctx, namedAlice, copied.ID); err != nil {
		t.Fatal(err)
	}
	holds("旅行", mine.ID)
	if _, err := service.AddToAlbum(ctx, namedAlice, trip.ID, copied.ID); !errors.Is(err, photos.ErrConflict) {
		t.Fatalf("AddToAlbum(a trashed photo) = %v, want ErrConflict", err)
	}
	if _, err := service.Restore(ctx, namedAlice, copied.ID); err != nil {
		t.Fatal(err)
	}
	holds("旅行", copied.ID, mine.ID)

	for name, want := range map[string]error{
		"旅行": photos.ErrConflict, "": photos.ErrInvalidName, "a/b": photos.ErrInvalidName, strings.Repeat("长", 300): photos.ErrInvalidName,
	} {
		if _, err := service.CreateAlbum(ctx, namedAlice, private.ID, name); !errors.Is(err, want) {
			t.Errorf("CreateAlbum(%q) = %v, want %v", name, err, want)
		}
	}
	if _, err := service.AddToAlbum(ctx, namedAlice, trip.ID, "photo:missing"); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("AddToAlbum(missing) = %v, want ErrNotFound", err)
	}
	if renamed, err := service.RenameAlbum(ctx, namedAlice, trip.ID, "2026 旅行"); err != nil ||
		renamed.Name != "2026 旅行" || renamed.Photos != 2 || renamed.CoverID != copied.ID {
		t.Fatalf("RenameAlbum() = %+v, %v", renamed, err)
	}

	// Removing a photo or deleting the album leaves the photos in place.
	for _, want := range []error{nil, photos.ErrNotFound} {
		if err := service.RemoveFromAlbum(ctx, namedAlice, trip.ID, mine.ID); !errors.Is(err, want) {
			t.Fatalf("RemoveFromAlbum() = %v, want %v", err, want)
		}
	}
	holds("2026 旅行", copied.ID)
	if err := service.DeleteAlbum(ctx, namedAlice, trip.ID); err != nil {
		t.Fatal(err)
	}
	if albums, err := service.Albums(ctx, namedAlice, private.ID); err != nil || len(albums) != 0 {
		t.Fatalf("albums after deleting = %+v, %v", albums, err)
	}
	if page, err := service.Timeline(ctx, namedAlice, private.ID, "", 0); err != nil || !sameIDs(page.Assets, mine.ID, copied.ID) {
		t.Fatalf("timeline = %+v, %v; want both photos, each once", page.Assets, err)
	}
}

func TestUserTagsArePutOnAndTakenOff(t *testing.T) {
	service, _, _ := newService(t)
	ctx := t.Context()
	private, _ := libraries(t, service, namedAlice)
	party := importPhoto(t, service, namedAlice, private.ID, "", "IMG_1.png", encodePNG(30))
	for _, tc := range []struct {
		name string
		want error
	}{
		{" 生日 ", nil}, {"生日", nil}, {strings.Repeat("长", photos.MaxTagRunes), nil},
		{"", photos.ErrInvalidName}, {"a/b", photos.ErrInvalidName}, {strings.Repeat("长", photos.MaxTagRunes+1), photos.ErrInvalidName},
	} {
		if _, err := service.AddTag(ctx, namedAlice, party.ID, tc.name); !errors.Is(err, tc.want) {
			t.Errorf("AddTag(%q) = %v, want %v", tc.name, err, tc.want)
		}
	}
	if _, err := service.RemoveTag(ctx, namedAlice, party.ID, strings.Repeat("长", photos.MaxTagRunes)); err != nil {
		t.Fatalf("RemoveTag() error = %v", err)
	}
	if got := details(t, service, namedAlice, party.ID).Tags; !slices.Equal(got, []string{"生日"}) {
		t.Fatalf("tags = %q; want the one left, once and without its spaces", got)
	}
	// Without local AI, search still finds the tag.
	if page := search(t, service, namedAlice, "生日"); !slices.Equal(names(page.Assets), []string{"IMG_1.png"}) {
		t.Fatalf("search by tag = %v", names(page.Assets))
	}
	untagged, err := service.RemoveTag(ctx, namedAlice, party.ID, "生日")
	if err != nil || len(untagged.Tags) != 0 {
		t.Fatalf("RemoveTag() = %v, %v", untagged.Tags, err)
	}
	if _, err := service.RemoveTag(ctx, namedAlice, party.ID, "生日"); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("RemoveTag() twice = %v, want ErrNotFound", err)
	}
}

// The users' own tags form groups on AI 聚合 over the caller's search scope:
// another member's private photos never count, trashed photos drop out, and
// the cover is the photo most recently given the tag.
func TestTagGroupsCoverTheSearchScope(t *testing.T) {
	service, c, _ := newService(t)
	ctx := t.Context()
	alicePrivate, shared := libraries(t, service, namedAlice)
	bobPrivate, _ := libraries(t, service, namedBob)
	first := importPhoto(t, service, namedAlice, alicePrivate.ID, "", "first.png", pngBytes(t, 1))
	second := importPhoto(t, service, namedAlice, alicePrivate.ID, "", "second.png", pngBytes(t, 2))
	sharedPhoto := importPhoto(t, service, namedAlice, shared.ID, "", "shared.png", pngBytes(t, 3))
	trashed := importPhoto(t, service, namedAlice, alicePrivate.ID, "", "trashed.png", pngBytes(t, 4))
	bobs := importPhoto(t, service, namedBob, bobPrivate.ID, "", "bob.png", pngBytes(t, 5))
	for _, tagging := range []struct {
		p     photos.Principal
		asset photos.Asset
		tag   string
	}{
		{namedAlice, first, "小橘"}, {namedAlice, sharedPhoto, "小橘"}, {namedAlice, second, "小橘"},
		{namedAlice, trashed, "小橘"}, {namedAlice, first, "海边"}, {namedBob, bobs, "小橘"},
	} {
		c.Advance(time.Minute)
		if _, err := service.AddTag(ctx, tagging.p, tagging.asset.ID, tagging.tag); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := service.Trash(ctx, namedAlice, trashed.ID); err != nil {
		t.Fatal(err)
	}

	counts, err := service.TagCounts(ctx, namedAlice, "")
	want := []photos.TagCount{{Name: "小橘", Photos: 3, CoverID: second.ID}, {Name: "海边", Photos: 1, CoverID: first.ID}}
	if err != nil || !slices.Equal(counts, want) {
		t.Fatalf("TagCounts(alice) = %+v, %v; want %+v", counts, err, want)
	}
	// All were imported at once, so their IDs order them.
	pages := pagedIDs(t, func(cursor string) (photos.Page, error) {
		return service.TagPhotos(ctx, namedAlice, "小橘", "", cursor, 2)
	})
	tagged := []string{first.ID, second.ID, sharedPhoto.ID}
	slices.Sort(tagged)
	slices.Reverse(tagged)
	if want := [][]string{tagged[:2], tagged[2:]}; !reflect.DeepEqual(pages, want) {
		t.Fatalf("TagPhotos(alice) pages = %v, want %v", pages, want)
	}
	// Bob sees his own tag and the shared photo, never Alice's private ones.
	if counts, err := service.TagCounts(ctx, namedBob, ""); err != nil || !slices.Equal(counts, []photos.TagCount{{Name: "小橘", Photos: 2, CoverID: bobs.ID}}) {
		t.Fatalf("TagCounts(bob) = %+v, %v", counts, err)
	}
	if page, err := service.TagPhotos(ctx, namedBob, "海边", "", "", 0); err != nil || len(page.Assets) != 0 {
		t.Fatalf("TagPhotos(bob, 海边) = %v, %v", names(page.Assets), err)
	}
}
