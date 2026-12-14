package photos_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// memoryLibrary imports names (IMG_<date>_<time>.jpg) into a library of a
// service whose clock stands at 05:00 on 2026-10-08 and runs the day's pass.
func memoryService(t *testing.T) (*photos.Service, *clocktest.Clock) {
	t.Helper()
	clock := clocktest.New(time.Date(2026, 10, 8, 5, 0, 0, 0, time.UTC))
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"),
		photos.Options{Now: clock.Now, Location: time.UTC, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service, clock
}

func importDay(t *testing.T, service *photos.Service, p photos.Principal, library string, shade uint8, names ...string) []photos.Asset {
	t.Helper()
	var out []photos.Asset
	for i, name := range names {
		out = append(out, importPhoto(t, service, p, library, "", name, shadeJPEG(t, shade+uint8(20*i))))
	}
	return out
}

func runPass(t *testing.T, service *photos.Service) {
	t.Helper()
	if _, err := service.RunMemories(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
}

func memoryKeys(memories []photos.Memory) []string {
	var keys []string
	for _, m := range memories {
		keys = append(keys, m.LibraryID+" "+m.Key)
	}
	return keys
}

func TestMemoriesAreFilteredForTheReader(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	alicePrivate, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	mine := importDay(t, service, namedAlice, alicePrivate.ID, 10,
		"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg", "IMG_20241008_101500.jpg")
	ours := importDay(t, service, namedBob, shared.ID, 120,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg", "IMG_20231008_090300.jpg")
	runPass(t, service)

	aliceSees, err := service.Memories(ctx, namedAlice, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(aliceSees) != 2 {
		t.Fatalf("alice sees %v; want her own and the shared memory", memoryKeys(aliceSees))
	}
	bobSees, err := service.Memories(ctx, namedBob, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(bobSees) != 1 || bobSees[0].LibraryID != shared.ID {
		t.Fatalf("bob sees %v; want only the shared memory", memoryKeys(bobSees))
	}
	for _, m := range aliceSees {
		if m.Title == "" || m.Why == "" || m.Photos < 3 {
			t.Errorf("memory %+v lacks a title, a line or photos", m)
		}
	}
	var private photos.Memory
	for _, m := range aliceSees {
		if m.LibraryID == alicePrivate.ID {
			private = m
		}
	}
	if private.Key != "on_this_day:10-08:2024" || private.Title != "2 年前的今天" {
		t.Errorf("alice's own memory %+v", private)
	}

	// Another member, an administrator viewing it, and an assistant find nothing.
	if _, err := service.Memory(ctx, namedBob, alicePrivate.ID, private.Key); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("bob opens alice's memory: %v", err)
	}
	viewer := namedBob
	viewer.Admin = true
	viewer.Viewing = []photos.ViewingGrant{{GrantID: "grant:1", OwnerUserID: namedAlice.UserID, ExpiresAt: clock.Now().Add(time.Hour)}}
	if listed, err := service.Memories(ctx, viewer, alicePrivate.ID); err != nil || len(listed) != 0 {
		t.Errorf("viewing alice's library lists %v, %v", memoryKeys(listed), err)
	}
	if _, err := service.Memory(ctx, viewer, alicePrivate.ID, private.Key); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("viewing alice's library opens her memory: %v", err)
	}
	assistant := photos.Principal{UserID: namedAlice.UserID, Username: "alice", Assistant: true}
	if listed, err := service.Memories(ctx, assistant, ""); err != nil || len(listed) != 0 {
		t.Errorf("alice's assistant lists %v, %v", memoryKeys(listed), err)
	}

	// The detail is in capture order, with the photos the reader sees.
	detail, err := service.Memory(ctx, namedAlice, alicePrivate.ID, private.Key)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Assets) != private.Photos || !slices.IsSortedFunc(detail.Assets, func(a, b photos.Asset) int {
		return a.TakenAt.Compare(*b.TakenAt)
	}) {
		t.Fatalf("detail %d assets, not in capture order", len(detail.Assets))
	}

	// A photo in the trash leaves the memory; below three the memory goes.
	if _, err := service.Trash(ctx, namedAlice, detail.Assets[0].ID); err != nil {
		t.Fatal(err)
	}
	after, err := service.Memory(ctx, namedAlice, alicePrivate.ID, private.Key)
	if err != nil || slices.ContainsFunc(after.Assets, func(a photos.Asset) bool { return a.ID == detail.Assets[0].ID }) {
		t.Fatalf("after the trash: %v, %v", after.Assets, err)
	}
	for _, a := range mine[1:3] {
		if _, err := service.Trash(ctx, namedAlice, a.ID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := service.Memory(ctx, namedAlice, alicePrivate.ID, private.Key); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("a memory with too few photos left opens: %v", err)
	}

	// A hidden person's photos leave the shared memory for everyone.
	if err := service.AddPersonFace(ctx, ours[0].ID, "person:hidden", true); err != nil {
		t.Fatal(err)
	}
	if err := service.AddPersonFace(ctx, ours[1].ID, "person:shown", false); err != nil {
		t.Fatal(err)
	}
	sharedKey := bobSees[0].Key
	for _, p := range []photos.Principal{namedAlice, namedBob} {
		got, err := service.Memory(ctx, p, shared.ID, sharedKey)
		if err != nil {
			t.Fatal(err)
		}
		if slices.ContainsFunc(got.Assets, func(a photos.Asset) bool { return a.ID == ours[0].ID }) ||
			!slices.ContainsFunc(got.Assets, func(a photos.Asset) bool { return a.ID == ours[1].ID }) {
			t.Errorf("%s sees %d photos; the hidden person's should be out, the other's in", p.Username, len(got.Assets))
		}
	}
}

func TestAMembersDecisionsAreTheirsAlone(t *testing.T) {
	ctx := context.Background()
	service, _ := memoryService(t)
	_, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	ours := importDay(t, service, namedAlice, shared.ID, 10,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg", "IMG_20231008_090300.jpg",
		"IMG_20231008_090400.jpg")
	runPass(t, service)
	listed, err := service.Memories(ctx, namedAlice, "")
	if err != nil || len(listed) != 1 {
		t.Fatalf("memories %v, %v", memoryKeys(listed), err)
	}
	key := listed[0].Key

	// Views are recorded and decide nothing.
	for _, kind := range []string{"shown", "open", "finish", "favorite"} {
		if pref, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key, photos.MemoryAction{Kind: kind}); err != nil || pref != nil {
			t.Fatalf("%s: %v, %v", kind, pref, err)
		}
	}
	for _, bad := range []photos.MemoryAction{{Kind: "like"}, {Kind: "remove"}, {Kind: "hide", AssetID: ours[0].ID}} {
		if _, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key, bad); !errors.Is(err, photos.ErrInvalidMemoryAction) {
			t.Errorf("%+v: %v", bad, err)
		}
	}

	// Removing a photo takes it out of alice's memory only.
	removed, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key, photos.MemoryAction{Kind: "remove", AssetID: ours[2].ID})
	if err != nil || removed == nil || removed.Scope != "asset" {
		t.Fatalf("remove: %+v, %v", removed, err)
	}
	hasPhoto := func(p photos.Principal, id string) bool {
		got, err := service.Memory(ctx, p, shared.ID, key)
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(got.Assets, func(a photos.Asset) bool { return a.ID == id })
	}
	if hasPhoto(namedAlice, ours[2].ID) || !hasPhoto(namedBob, ours[2].ID) {
		t.Error("the removed photo should leave alice's memory and stay in bob's")
	}

	// Hiding the memory hides it from alice; bob cannot undo her decision.
	hidden, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key, photos.MemoryAction{Kind: "hide"})
	if err != nil || hidden == nil {
		t.Fatalf("hide: %+v, %v", hidden, err)
	}
	if got, _ := service.Memories(ctx, namedAlice, ""); len(got) != 0 {
		t.Errorf("alice still sees %v", memoryKeys(got))
	}
	if got, _ := service.Memories(ctx, namedBob, ""); len(got) != 1 {
		t.Errorf("bob sees %v; alice's decision is hers", memoryKeys(got))
	}
	if err := service.DeleteMemoryPreference(ctx, namedBob, hidden.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("bob undoes alice's decision: %v", err)
	}
	if err := service.DeleteMemoryPreference(ctx, namedAlice, hidden.ID); err != nil {
		t.Fatal(err)
	}
	if got, _ := service.Memories(ctx, namedAlice, ""); len(got) != 1 {
		t.Errorf("after undoing, alice sees %v", memoryKeys(got))
	}

	// "Less" is a decision about the kind; it does not hide today's memory.
	less, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, key, photos.MemoryAction{Kind: "less"})
	if err != nil || less == nil || less.Scope != "kind" || less.Key != "on_this_day" || less.Decision != "less" {
		t.Fatalf("less: %+v, %v", less, err)
	}
	if got, _ := service.Memories(ctx, namedAlice, ""); len(got) != 1 {
		t.Errorf("after less, alice sees %v", memoryKeys(got))
	}

	// Saving as an album keeps the photos alice sees.
	album, err := service.SaveMemoryAsAlbum(ctx, namedAlice, shared.ID, key, "")
	if err != nil {
		t.Fatal(err)
	}
	if album.Name != listed[0].Title || album.Photos != len(ours)-1 {
		t.Errorf("album %+v; want the title and %d photos", album, len(ours)-1)
	}
}

func TestOldMemoryActivityIsPruned(t *testing.T) {
	ctx := context.Background()
	service, clock := memoryService(t)
	_, shared := libraries(t, service, namedAlice)
	importDay(t, service, namedAlice, shared.ID, 10,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg")
	runPass(t, service)
	listed, err := service.Memories(ctx, namedAlice, "")
	if err != nil || len(listed) != 1 {
		t.Fatalf("memories %v, %v", memoryKeys(listed), err)
	}
	for _, kind := range []string{"open", "hide"} {
		if _, err := service.RecordMemoryAction(ctx, namedAlice, shared.ID, listed[0].Key, photos.MemoryAction{Kind: kind}); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := service.PruneMemoryActivity(ctx); err != nil || n != 0 {
		t.Fatalf("pruned %d, %v; nothing is old yet", n, err)
	}
	clock.Advance(401 * 24 * time.Hour)
	if n, err := service.PruneMemoryActivity(ctx); err != nil || n != 3 {
		t.Fatalf("pruned %d, %v; want the view and both actions", n, err)
	}
	if got, _ := service.Memories(ctx, namedAlice, ""); len(got) != 0 {
		t.Errorf("the decision to hide expired: %v", memoryKeys(got))
	}
}

func TestTurningMemoriesOffDeletesTheStoriesAndKeepsDecisions(t *testing.T) {
	ctx := context.Background()
	service, _ := memoryService(t)
	mine, _ := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	ours := importDay(t, service, namedAlice, mine.ID, 10,
		"IMG_20231008_090000.jpg", "IMG_20231008_090100.jpg", "IMG_20231008_090200.jpg", "IMG_20231008_090300.jpg",
		"IMG_20231008_090400.jpg")
	runPass(t, service)
	listed, err := service.Memories(ctx, namedAlice, "")
	if err != nil || len(listed) != 1 {
		t.Fatalf("memories %v, %v", memoryKeys(listed), err)
	}
	key := listed[0].Key
	if _, err := service.RecordMemoryAction(ctx, namedAlice, mine.ID, key, photos.MemoryAction{Kind: "remove", AssetID: ours[1].ID}); err != nil {
		t.Fatal(err)
	}

	off, on := false, true
	if _, err := service.SetSwitches(ctx, namedBob, mine.ID, photos.LibrarySwitches{Memories: &off}); err == nil {
		t.Fatal("bob turned off alice's memories")
	}
	lib, err := service.SetSwitches(ctx, namedAlice, mine.ID, photos.LibrarySwitches{Memories: &off})
	if err != nil || lib.Memories || !lib.CanSetPeople {
		t.Fatalf("turning off: %+v, %v", lib, err)
	}
	runPass(t, service)
	if got, _ := service.Memories(ctx, namedAlice, ""); len(got) != 0 {
		t.Fatalf("with memories off alice sees %v", memoryKeys(got))
	}
	if _, err := service.Memory(ctx, namedAlice, mine.ID, key); !errors.Is(err, photos.ErrNotFound) {
		t.Errorf("a memory of a library turned off opens: %v", err)
	}

	// On again, the next pass makes the day's memories, and the photo alice
	// took out stays out.
	if lib, err = service.SetSwitches(ctx, namedAlice, mine.ID, photos.LibrarySwitches{Memories: &on}); err != nil || !lib.Memories {
		t.Fatalf("turning on: %+v, %v", lib, err)
	}
	runPass(t, service)
	got, err := service.Memory(ctx, namedAlice, mine.ID, key)
	if err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(got.Assets, func(a photos.Asset) bool { return a.ID == ours[1].ID }) {
		t.Error("the photo alice took out came back with the switch")
	}
}
