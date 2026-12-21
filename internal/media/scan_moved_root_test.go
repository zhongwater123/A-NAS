package media

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// holdFileRename pauses an ordinary unrelated write during the catalog gap.
type holdFileRename struct {
	files.FileSystem
	source  string
	renamed chan struct{}
	resume  chan struct{}
}

func (h *holdFileRename) Rename(ctx context.Context, from, to string) error {
	if err := h.FileSystem.Rename(ctx, from, to); err != nil {
		return err
	}
	if from == h.source {
		close(h.renamed)
		select {
		case <-h.resume:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func newRootScanEnv(t *testing.T) (*testEnv, *holdFileRename) {
	t.Helper()
	env := newTestEnv(t, nil)
	catalog, err := files.OpenSQLite(filepath.Join(t.TempDir(), "reconcile.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	hold := &holdFileRename{
		FileSystem: files.NewRootFileSystem(env.volume, true),
		source:     filepath.Join(env.spaceRoot(env.shared), "Unrelated.txt"),
		renamed:    make(chan struct{}),
		resume:     make(chan struct{}),
	}
	env.files = files.NewService(catalog, env.volume, env.accounts, hold, files.Options{
		DisableCapacityReserve: true, AllowUnverifiedVolume: true,
	})
	env.media.files = env.files
	env.write(t, env.shared, "Unrelated.txt", "notes")
	return env, hold
}

func holdRootScanWrite(t *testing.T, env *testEnv, hold *holdFileRename) func() {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	entryID := ""
	entries, err := env.files.List(ctx, env.admin, env.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name == "Unrelated.txt" {
			entryID = entry.ID
		}
	}
	if entryID == "" {
		t.Fatal("unrelated file was not cataloged")
	}
	done := make(chan error, 1)
	go func() {
		_, err := env.files.Move(ctx, env.admin, entryID, env.shared.ID, "", "Unrelated renamed.txt")
		done <- err
	}()
	finish := sync.OnceFunc(func() {
		close(hold.resume)
		if err := <-done; err != nil {
			t.Errorf("unrelated write: %v", err)
		}
	})
	t.Cleanup(finish)
	select {
	case <-hold.renamed:
	case <-ctx.Done():
		t.Fatal("unrelated rename did not reach its catalog gap")
	}
	return finish
}

func moveRootLocally(t *testing.T, env *testEnv, from, to string) {
	t.Helper()
	root := env.spaceRoot(env.shared)
	if err := os.Rename(filepath.Join(root, from), filepath.Join(root, to)); err != nil {
		t.Fatal(err)
	}
}

func moviesInLibrary(t *testing.T, env *testEnv, library Library, actor accounts.User) map[string]Title {
	t.Helper()
	page, err := env.media.Titles(env.ctx, actor, TitleQuery{LibraryID: library.ID, Category: "movie"})
	if err != nil {
		t.Fatal(err)
	}
	return titlesOf(page)
}

func TestScanKeepsMovedRootsWhileFileReconciliationIsPending(t *testing.T) {
	env, hold := newRootScanEnv(t)
	env.write(t, env.shared, "Moving A/Inception (2010).mkv", "test video")
	env.write(t, env.shared, "Moving B/Arrival (2016).mkv", "test video")
	env.write(t, env.shared, "Healthy/Moon (2009).mkv", "test video")
	env.write(t, env.shared, "Independent/Gravity (2013).mkv", "test video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "Healthy", "Moving A", "Moving B")
	other := env.library(t, env.admin, env.shared, LibraryMovies, "Independent")
	library, err := env.media.GetLibrary(env.ctx, env.admin, library.ID)
	if err != nil || len(library.Folders) != 3 {
		t.Fatalf("configured roots: %+v, %v", library.Folders, err)
	}
	initial := moviesInLibrary(t, env, library, env.alice)
	if len(initial) != 3 || initial["Inception"].ID == "" || initial["Arrival"].ID == "" || initial["Moon"].ID == "" {
		t.Fatalf("initial movies: %+v", initial)
	}
	initialEntryIDs := map[string]string{}
	for title, original := range initial {
		var entryID string
		if err := env.media.store.db.QueryRowContext(env.ctx, "SELECT entry_id FROM videos WHERE id = ?", original.ID).Scan(&entryID); err != nil {
			t.Fatal(err)
		}
		initialEntryIDs[title] = entryID
	}
	members := []struct {
		actor    accounts.User
		position float64
	}{{env.alice, 42}, {env.bob, 82}}
	for _, member := range members {
		for _, title := range []string{"Inception", "Arrival"} {
			id := initial[title].ID
			if _, err := env.media.SaveProgress(env.ctx, member.actor, id, member.position, 200); err != nil {
				t.Fatal(err)
			}
			if err := env.media.SetFavorite(env.ctx, member.actor, id, true); err != nil {
				t.Fatal(err)
			}
		}
	}
	collection, err := env.media.CreateCollection(env.ctx, env.alice, "Later", []string{initial["Inception"].ID})
	if err != nil {
		t.Fatal(err)
	}
	// New entries already known to files but not yet scanned by media.
	env.write(t, env.shared, "Healthy/Interstellar (2014).mkv", "test video")
	env.write(t, env.shared, "Independent/Contact (1997).mkv", "test video")
	if _, err := env.files.Tree(env.ctx, env.admin, env.shared.ID, ""); err != nil {
		t.Fatal(err)
	}

	finish := holdRootScanWrite(t, env, hold)
	moveRootLocally(t, env, "Moving A", "Moved A")
	moveRootLocally(t, env, "Moving B", "Moved B")
	for _, folder := range library.Folders[1:] {
		if _, err := env.files.Tree(env.ctx, env.admin, env.shared.ID, folder.EntryID); !errors.Is(err, files.ErrNotFound) {
			t.Fatalf("path unresolved before catalog commit: Tree(%s) = %v, want existing ErrNotFound contract", folder.Name, err)
		}
		if _, oldPath, err := env.files.Lookup(env.ctx, env.admin, folder.EntryID); err != nil || oldPath != folder.Path {
			t.Fatalf("unresolved root still has its old catalog row: %q, %v", oldPath, err)
		}
	}
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err == nil {
		t.Error("partial scan reported completion without confirming two roots")
	}
	if err := env.media.Scan(env.ctx, env.admin, other.ID); err != nil {
		t.Fatalf("scan of independent library: %v", err)
	}
	if independent := moviesInLibrary(t, env, other, env.bob); len(independent) != 2 || independent["Contact"].ID == "" {
		t.Errorf("independent library did not scan: %+v", independent)
	}

	checkState := func(stage string, wantHealthyAddition bool) {
		t.Helper()
		described, err := env.media.GetLibrary(env.ctx, env.admin, library.ID)
		if err != nil {
			t.Fatal(err)
		}
		if stage == "deferred" && described.Scan.Error == "" {
			t.Error("scan did not report that some root locations are unresolved")
		}
		for _, folder := range described.Folders {
			if folder.Missing {
				t.Errorf("%s: folder marked missing even though files remain: %+v", stage, folder)
			}
		}
		for _, member := range members {
			movies := moviesInLibrary(t, env, library, member.actor)
			_, healthyAddition := movies["Interstellar"]
			if wantHealthyAddition != healthyAddition || movies["Moon"].ID != initial["Moon"].ID {
				t.Errorf("%s: unexpected healthy-root catalog update: new title=%t, want %t; existing title ID=%q", stage, healthyAddition, wantHealthyAddition, movies["Moon"].ID)
			}
			for _, title := range []string{"Inception", "Arrival"} {
				got := movies[title]
				if got.ID != initial[title].ID || !got.Favorite || got.Progress == nil || got.Progress.Position != member.position {
					t.Errorf("%s: %s for %s lost video identity, favorite or progress: id=%q favorite=%v progress=%+v", stage, title, member.actor.Username, got.ID, got.Favorite, got.Progress)
				}
			}
		}
		saved, err := env.media.CollectionDetail(env.ctx, env.alice, collection.ID)
		if err != nil || len(saved.Items) != 1 || saved.Items[0].ID != initial["Inception"].ID {
			t.Errorf("%s: collection lost its film: %+v, %v", stage, saved.Items, err)
		}
	}
	checkState("deferred", false)
	finish()

	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("scan after reconciliation: %v", err)
	}
	checkState("reconciled", true)
	for title, originalID := range initialEntryIDs {
		entry, filePath, err := env.files.Lookup(env.ctx, env.alice, originalID)
		if err != nil || entry.Kind != files.EntryKindFile {
			t.Errorf("reconciled %s lost existing file ID %q: %q, %v", title, originalID, filePath, err)
		}
		current := moviesInLibrary(t, env, library, env.alice)[title]
		var entryID string
		if err := env.media.store.db.QueryRowContext(env.ctx, "SELECT entry_id FROM videos WHERE id = ?", current.ID).Scan(&entryID); err != nil || entryID != originalID {
			t.Errorf("reconciled %s video points at %q, want existing file %q (%v)", title, entryID, originalID, err)
		}
	}
	if described, err := env.media.GetLibrary(env.ctx, env.admin, library.ID); err != nil ||
		described.Scan.Error != "" || described.Folders[1].Path != "Moved A" || described.Folders[2].Path != "Moved B" {
		t.Errorf("reconciled root paths/scan: %+v, %+v, %v", described.Folders, described.Scan, err)
	}

	// Move a test folder out of this space but keep its bytes in a throwaway directory.
	if err := os.Rename(filepath.Join(env.spaceRoot(env.shared), "Moved A"), filepath.Join(t.TempDir(), "Out of library space")); err != nil {
		t.Fatal(err)
	}
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("scan after confirmed absence: %v", err)
	}
	described, err := env.media.GetLibrary(env.ctx, env.admin, library.ID)
	if err != nil || described.Folders[0].Missing || !described.Folders[1].Missing || described.Folders[2].Missing {
		t.Errorf("confirmed absence did not mark only that root missing: %+v, %v", described.Folders, err)
	}
	for _, member := range members {
		movies := moviesInLibrary(t, env, library, member.actor)
		if _, exists := movies["Inception"]; exists || movies["Arrival"].ID != initial["Arrival"].ID {
			t.Errorf("confirmed absence removed wrong titles: %+v", movies)
		}
	}
	saved, err := env.media.CollectionDetail(env.ctx, env.alice, collection.ID)
	if err != nil || len(saved.Items) != 0 {
		t.Errorf("confirmed absence kept a removed film in collection: %+v, %v", saved.Items, err)
	}
}

// afterRootTree runs exactly after the selected root read, so another root
// of the same library can see the result of a later file-catalog pass.
type afterRootTree struct {
	Files
	root  string
	after func(error)
}

func (f afterRootTree) Tree(ctx context.Context, actor accounts.User, spaceID, directoryID string) ([]files.TreeEntry, error) {
	tree, err := f.Files.Tree(ctx, actor, spaceID, directoryID)
	if directoryID == f.root {
		f.after(err)
	}
	return tree, err
}

// Existing root ownership is not a reliable guide for partially committing
// this scan. After valid configured roots become nested by a move, the last
// successful scan can assign the video to the parent root.
func TestScanKeepsVideoAfterAnAlreadyNestedRootMovesOut(t *testing.T) {
	env, hold := newRootScanEnv(t)
	env.write(t, env.shared, "Moving/Arrival (2016).mkv", "test video")
	env.write(t, env.shared, "Healthy/Moon (2009).mkv", "test video")
	library := env.library(t, env.admin, env.shared, LibraryMovies, "Moving", "Healthy")
	library, err := env.media.GetLibrary(env.ctx, env.admin, library.ID)
	if err != nil || len(library.Folders) != 2 {
		t.Fatalf("configured roots: %+v, %v", library.Folders, err)
	}
	moving, healthy := library.Folders[0], library.Folders[1]
	original := moviesInLibrary(t, env, library, env.alice)["Arrival"]
	moveRootLocally(t, env, "Moving", "Healthy/Moving")
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("verified nested scan: %v", err)
	}
	video, _, err := env.media.visibleVideo(env.ctx, env.alice, original.ID)
	if err != nil || video.RootEntry != healthy.EntryID || video.Folder != "Moving" {
		t.Fatalf("nested scan did not establish the original video's parent-root membership: %+v, %v", video, err)
	}
	if _, err := env.media.SaveProgress(env.ctx, env.alice, original.ID, 37, 200); err != nil {
		t.Fatal(err)
	}
	if err := env.media.SetFavorite(env.ctx, env.alice, original.ID, true); err != nil {
		t.Fatal(err)
	}

	finish := holdRootScanWrite(t, env, hold)
	moveRootLocally(t, env, "Healthy/Moving", "Moved")
	observed := false
	env.media.files = afterRootTree{Files: env.files, root: moving.EntryID, after: func(err error) {
		if !errors.Is(err, files.ErrNotFound) {
			t.Fatalf("moving root should still have an unresolved location: %v", err)
		}
		observed = true
		finish()
		tree, err := env.files.Tree(env.ctx, env.admin, env.shared.ID, healthy.EntryID)
		if err != nil {
			t.Fatal(err)
		}
		for _, file := range tree {
			if file.ID == video.EntryID {
				t.Fatalf("the movie was still in the old parent root: %+v", file)
			}
		}
	}}
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err == nil || !observed {
		t.Errorf("scan should report the unresolved child root: %v (read=%t)", err, observed)
	}
	checkState := func(stage string) {
		t.Helper()
		got := moviesInLibrary(t, env, library, env.alice)["Arrival"]
		if got.ID != original.ID || !got.Favorite || got.Progress == nil || got.Progress.Position != 37 {
			t.Errorf("%s: lost the nested video's identity or viewing data: %+v", stage, got)
		}
	}
	checkState("deferred")
	env.media.files = env.files
	if err := env.media.Scan(env.ctx, env.admin, library.ID); err != nil {
		t.Fatalf("scan after reconciliation: %v", err)
	}
	checkState("reconciled")
	entry, current, err := env.files.Lookup(env.ctx, env.alice, video.EntryID)
	if err != nil || entry.ID != video.EntryID || current != "Moved/Arrival (2016).mkv" {
		t.Errorf("movie moved but should keep its original file ID: %q, %q, %v", entry.ID, current, err)
	}
}
