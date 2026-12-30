package media

import (
	"math"
	"reflect"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// newWatchedCatalog has two films, a show of two episodes, a video whose
// length is not known and a film of Alice's.
func newWatchedCatalog(t *testing.T) *Service {
	t.Helper()
	service := newCatalog(t)
	seed(service, "shows", row{"id": "show:s", "title": "漫长的季节"}, row{"id": "show:empty"})
	seed(service, "videos",
		row{"id": "video:heat", "duration": 1000}, row{"id": "video:up", "duration": 1000}, row{"id": "video:unknown", "kind": "other"},
		row{"id": "video:e1", "kind": "episode", "show_id": "show:s", "episode": 1, "duration": 1000},
		row{"id": "video:e2", "kind": "episode", "show_id": "show:s", "episode": 2, "duration": 1000},
		row{"id": "video:alice", "library_id": "library:alice"})
	return service
}

// A position is kept from half a minute on, and from 90 % on the video is
// watched. Starting a watched video again keeps the mark until then.
func TestSaveProgressKeepsPositionsAndMarksWatched(t *testing.T) {
	service := newWatchedCatalog(t)
	for _, tc := range []struct {
		name               string
		video              string
		position, duration float64
		want               Progress
	}{
		{"below the floor", "video:heat", 29.9, 0, Progress{Duration: 1000}},
		{"at the floor", "video:heat", 30, 0, Progress{Position: 30, Duration: 1000}},
		{"below 90 %, whatever length the player says", "video:heat", 899, 900, Progress{Position: 899, Duration: 1000}},
		{"at 90 %", "video:heat", 900, 0, Progress{Duration: 1000, Watched: true}},
		{"started again", "video:heat", 29, 0, Progress{Duration: 1000, Watched: true}},
		{"watched again", "video:heat", 40, 0, Progress{Position: 40, Duration: 1000}},
		{"the player's length where none is known", "video:unknown", 90, 100, Progress{Duration: 100, Watched: true}},
		{"no length at all", "video:up", 5000, 0, Progress{Position: 5000}},
	} {
		if tc.video == "video:up" {
			change(service, "UPDATE videos SET duration = 0 WHERE id = 'video:up'")
		}
		got := must(service.SaveProgress(t.Context(), catalogBob, tc.video, tc.position, tc.duration))
		tc.want.PlayedAt = got.PlayedAt
		stored := must(service.Video(t.Context(), catalogBob, tc.video)).Progress
		if got != tc.want || !reflect.DeepEqual(stored, &tc.want) {
			t.Errorf("%s: %+v, stored %+v; want %+v", tc.name, got, stored, tc.want)
		}
	}
	for _, bad := range [][2]float64{{-1, 100}, {math.NaN(), 100}, {math.Inf(1), 100}, {1, -1}, {1, math.NaN()}, {1, math.Inf(1)}} {
		_, err := service.SaveProgress(t.Context(), catalogBob, "video:e1", bad[0], bad[1])
		wantErr(t, "an impossible position or length", err, ErrInvalid)
	}
	if got := must(service.Video(t.Context(), catalogAlice, "video:heat")).Progress; got != nil {
		t.Errorf("Alice sees progress %+v in a video she never played", got)
	}
	_, err := service.SaveProgress(t.Context(), catalogBob, "video:alice", 60, 0)
	wantErr(t, "another member's video", err, ErrNotFound)
	if n := count(service, "SELECT COUNT(*) FROM progress"); n != 3 {
		t.Errorf("%d rows of progress, want none for what was refused", n)
	}
}

// What one member watches, marks and clears is that member's own.
func TestWatchedMarksAndHistoryArePerUser(t *testing.T) {
	service := newWatchedCatalog(t)
	history := func(actor accounts.User) string {
		page := must(service.History(t.Context(), actor, 0, 0))
		if page.Items == nil || page.Total != len(page.Items) {
			t.Errorf("history of %s = %+v", actor.ID, page)
		}
		return ids(page.Items)
	}
	expect := func(when string, bob, alice string, watched int) {
		t.Helper()
		if got := history(catalogBob); got != bob {
			t.Errorf("%s: Bob's history = %q, want %q", when, got, bob)
		}
		if got := history(catalogAlice); got != alice {
			t.Errorf("%s: Alice's history = %q, want %q", when, got, alice)
		}
		if got := must(service.Show(t.Context(), catalogBob, "show:s")).Watched; got != watched {
			t.Errorf("%s: Bob watched %d episodes, want %d", when, got, watched)
		}
	}
	for _, id := range []string{"video:heat", "video:e1", "video:up"} {
		must(service.SaveProgress(t.Context(), catalogBob, id, 950, 0))
		must(service.SaveProgress(t.Context(), catalogAlice, id, 100, 0))
	}
	expect("after playing", "video:up video:e1 video:heat", "video:up video:e1 video:heat", 1)
	if page := must(service.History(t.Context(), catalogBob, 1, 1)); ids(page.Items) != "video:e1" || page.Total != 3 || page.Items[0].ShowTitle != "漫长的季节" {
		t.Errorf("a page of the history = %+v", page)
	}
	noErr(t, service.RemoveFromHistory(t.Context(), catalogBob, "video:e1"))
	wantErr(t, "removing what was never played", service.RemoveFromHistory(t.Context(), catalogBob, "video:e2"), ErrNotFound)
	expect("after removing one", "video:up video:heat", "video:up video:e1 video:heat", 1)
	noErr(t, service.ClearHistory(t.Context(), catalogBob))
	expect("after clearing", "", "video:up video:e1 video:heat", 1)

	for _, tc := range []struct {
		id      string
		watched bool
		want    int
	}{{"show:s", true, 2}, {"video:e1", false, 1}, {"show:s", false, 0}} {
		noErr(t, service.SetWatched(t.Context(), catalogBob, tc.id, tc.watched))
		expect("after marking "+tc.id, "", "video:up video:e1 video:heat", tc.want)
	}
	for _, id := range []string{"video:alice", "video:gone", "show:gone"} {
		wantErr(t, "marking "+id, service.SetWatched(t.Context(), catalogBob, id, true), ErrNotFound)
	}
	if got := must(service.Video(t.Context(), catalogAlice, "video:e1")).Progress; got == nil || got.Position != 100 || got.Watched {
		t.Errorf("Alice's progress = %+v", got)
	}
}

func TestFavoritesArePerUser(t *testing.T) {
	service := newWatchedCatalog(t)
	set := func(id string, favorite bool) error {
		return service.SetFavorite(t.Context(), catalogBob, id, favorite)
	}
	expect := func(want string) {
		t.Helper()
		page := must(service.Favorites(t.Context(), catalogBob))
		if ids(page.Items) != want || page.Total != len(page.Items) || page.Items == nil {
			t.Errorf("favorites = %+v, want %q", page, want)
		}
	}
	noErr(t, service.SetFavorite(t.Context(), catalogAlice, "show:s", true))
	// Marking one again leaves it in its place.
	for _, id := range []string{"video:heat", "show:s", "video:up", "video:heat"} {
		noErr(t, set(id, true))
	}
	expect("video:up show:s video:heat")
	for range 2 {
		noErr(t, set("show:s", false))
	}
	for _, id := range []string{"video:alice", "video:gone", "show:gone", "library:shared"} {
		wantErr(t, "marking "+id, set(id, true), ErrNotFound)
	}
	expect("video:up video:heat")
	if n := count(service, "SELECT COUNT(*) FROM favorites"); n != 3 {
		t.Errorf("%d favorites stored, want Bob's two and Alice's", n)
	}
	if page := must(service.Favorites(t.Context(), catalogAlice)); ids(page.Items) != "show:s" {
		t.Errorf("Alice's favorites = %+v, want the show Bob no longer marks", page)
	}
	if must(service.Video(t.Context(), catalogAlice, "video:up")).Favorite || !must(service.Video(t.Context(), catalogBob, "video:up")).Favorite {
		t.Error("the page of a video Bob marked: want it marked for him and not for Alice")
	}
}

// A collection is its owner's alone and holds only what the owner may see.
func TestCollectionsBelongToTheirOwner(t *testing.T) {
	service := newWatchedCatalog(t)
	ctx := t.Context()
	change(service, "UPDATE videos SET poster_entry = 'art' WHERE id = 'video:heat'")
	name := strings.Repeat("片", 40)
	weekend := must(service.CreateCollection(ctx, catalogBob, " "+name+" ", []string{"video:heat"}))
	if want := (Collection{ID: weekend.ID, Name: name, Count: 1, UpdatedAt: weekend.UpdatedAt, Covers: []string{}}); !reflect.DeepEqual(weekend, want) {
		t.Errorf("created %+v, want %+v", weekend, want)
	}
	other := must(service.CreateCollection(ctx, catalogBob, "空", nil))

	refused := func(what string, want error, errs ...error) {
		t.Helper()
		for _, err := range errs {
			wantErr(t, what, err, want)
		}
	}
	create := func(name string, targets ...string) error {
		_, err := service.CreateCollection(ctx, catalogBob, name, targets)
		return err
	}
	_, opened := service.CollectionDetail(ctx, catalogAdmin, weekend.ID)
	refused("another member's collection", ErrNotFound, opened,
		service.RenameCollection(ctx, catalogAdmin, weekend.ID, "抢走"), service.DeleteCollection(ctx, catalogAdmin, weekend.ID),
		service.AddToCollection(ctx, catalogAdmin, weekend.ID, []string{"video:up"}), service.RemoveFromCollection(ctx, catalogAdmin, weekend.ID, "video:heat"))
	refused("a video the owner may not see", ErrNotFound, create("新", "video:alice"),
		service.AddToCollection(ctx, catalogBob, weekend.ID, []string{"video:up", "video:alice"}))
	refused("a name", ErrInvalid, create(" "), create(name+"片"), service.RenameCollection(ctx, catalogBob, weekend.ID, ""))
	refused("nothing to add", ErrInvalid, service.AddToCollection(ctx, catalogBob, weekend.ID, nil))
	refused("removing what it does not hold", ErrNotFound, service.RemoveFromCollection(ctx, catalogBob, weekend.ID, "video:up"))
	if got := must(service.Collections(ctx, catalogBob)); len(got) != 2 || got[0].ID != other.ID || got[1].Name != name || got[1].Count != 1 {
		t.Errorf("after the refusals: %+v", got)
	}

	noErr(t, service.AddToCollection(ctx, catalogBob, weekend.ID, []string{"video:up", "show:s", "video:heat"}))
	noErr(t, service.RemoveFromCollection(ctx, catalogBob, weekend.ID, "video:up"))
	noErr(t, service.RenameCollection(ctx, catalogBob, weekend.ID, "周末"))
	// The one changed last comes first, its titles in the order they came.
	detail := must(service.CollectionDetail(ctx, catalogBob, weekend.ID))
	want := Collection{ID: weekend.ID, Name: "周末", Count: 2, UpdatedAt: detail.UpdatedAt, Covers: []string{"video:heat"}}
	if !reflect.DeepEqual(detail.Collection, want) || ids(detail.Items) != "video:heat show:s" || !detail.UpdatedAt.After(weekend.UpdatedAt) {
		t.Errorf("collection = %+v, want %+v", detail, want)
	}
	if got := must(service.Collections(ctx, catalogBob)); len(got) != 2 || !reflect.DeepEqual(got[0], want) {
		t.Errorf("collections = %+v, want %+v first", got, want)
	}
	noErr(t, service.DeleteCollection(ctx, catalogBob, weekend.ID))
	if got := must(service.Collections(ctx, catalogBob)); len(got) != 1 || got[0].ID != other.ID {
		t.Errorf("collections after a delete = %+v", got)
	}
}

// Films whose NFO files name the same set make a collection by themselves,
// for everyone who sees two of them.
func TestFilmsOfOneSetMakeACollection(t *testing.T) {
	service := newCatalog(t)
	seed(service, "videos",
		row{"id": "video:second", "year": 2023, "collection": "流浪地球", "thumb_entry": "art"},
		row{"id": "video:first", "year": 2019, "collection": "流浪地球", "poster_entry": "art"},
		row{"id": "video:single", "collection": "单部"},
		row{"id": "video:hers", "collection": "单部", "library_id": "library:alice"},
		row{"id": "video:clip", "kind": "other", "collection": "单部"})
	set := Collection{ID: setID("流浪地球"), Name: "流浪地球", Automatic: true, Count: 2, Covers: []string{"video:first", "video:second"}}
	if got := must(service.Collections(t.Context(), catalogBob)); !reflect.DeepEqual(got, []Collection{set}) {
		t.Errorf("collections = %+v, want %+v", got, set)
	}
	if got := must(service.Collections(t.Context(), catalogAlice)); len(got) != 2 || got[0].Name != "单部" {
		t.Errorf("Alice's collections = %+v, want both sets by name", got)
	}
	if got := must(service.CollectionDetail(t.Context(), catalogBob, set.ID)); !reflect.DeepEqual(got.Collection, set) || ids(got.Items) != "video:first video:second" {
		t.Errorf("set = %+v, want the films by year", got)
	}
	for _, id := range []string{setID("没有"), "set:???", "collection:gone"} {
		_, err := service.CollectionDetail(t.Context(), catalogBob, id)
		wantErr(t, id, err, ErrNotFound)
	}
}
