package music_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/music"
)

var sourceA = music.SourceInput{SpaceID: "personal", FolderID: "first-folder"}
var sourceB = music.SourceInput{SpaceID: "shared", FolderID: "second-folder"}

type scanSpaces struct {
	hidePersonal atomic.Bool
}

func (s *scanSpaces) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	spaces := []accounts.Space{{ID: sourceB.SpaceID, Kind: accounts.SpaceKindShared}}
	if !s.hidePersonal.Load() {
		spaces = append(spaces, accounts.Space{ID: sourceA.SpaceID, Kind: accounts.SpaceKindPrivate})
	}
	return spaces, nil
}

type scanSourceFiles struct {
	paths      map[string]string
	audio      string
	holdFolder string
	holdToken  string
	reached    chan struct{}
	release    <-chan struct{}
}

func (s *scanSourceFiles) Tree(_ context.Context, _ accounts.User, spaceID, folderID string) ([]files.TreeEntry, error) {
	if _, ok := s.paths[folderID]; !ok {
		return nil, errors.New("unexpected music folder")
	}
	entry := files.Entry{ID: folderID + "-song", SpaceID: spaceID, Name: "song.mp3", Kind: files.EntryKindFile}
	return []files.TreeEntry{{Entry: entry, Path: "song.mp3"}}, nil
}

func (s *scanSourceFiles) Lookup(ctx context.Context, _ accounts.User, folderID string) (files.Entry, string, error) {
	spaceID := sourceA.SpaceID
	if folderID == sourceB.FolderID {
		spaceID = sourceB.SpaceID
	}
	folderPath, ok := s.paths[folderID]
	if !ok {
		return files.Entry{}, "", files.ErrNotFound
	}
	if s.holdToken != "" && accounts.SessionToken(ctx) == s.holdToken && folderID == s.holdFolder {
		close(s.reached)
		select {
		case <-s.release:
		case <-ctx.Done():
			return files.Entry{}, "", ctx.Err()
		}
	}
	return files.Entry{ID: folderID, SpaceID: spaceID, Kind: files.EntryKindDirectory}, folderPath, nil
}

func (s *scanSourceFiles) OpenContent(context.Context, accounts.User, string) (files.Content, error) {
	file, err := os.Open(s.audio)
	return files.Content{Reader: file}, err
}

type sourceFixture struct {
	music  *music.Service
	files  *scanSourceFiles
	spaces *scanSpaces
	actor  accounts.User
}

func newSourceFixture(t *testing.T) *sourceFixture {
	t.Helper()
	dir := t.TempDir()
	store, err := music.OpenSQLite(filepath.Join(dir, "music.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	spaces := &scanSpaces{}
	fs := &scanSourceFiles{
		paths: map[string]string{sourceA.FolderID: "Original A", sourceB.FolderID: "Original B"},
		audio: filepath.Join(dir, "test-song.mp3"),
	}
	write(t, fs.audio, mp3File(5))
	library := music.New(store, filepath.Join(dir, "covers"), fs, spaces, music.Options{})
	t.Cleanup(library.Close)
	return &sourceFixture{music: library, files: fs, spaces: spaces, actor: accounts.User{ID: "music-member"}}
}

func (f *sourceFixture) save(t *testing.T, sources ...music.SourceInput) {
	t.Helper()
	if _, err := f.music.SetSources(t.Context(), f.actor, sources, false); err != nil {
		t.Fatalf("save sources: %v", err)
	}
}

func (f *sourceFixture) start(t *testing.T, token string) {
	t.Helper()
	if _, err := f.music.StartScan(accounts.WithSessionToken(t.Context(), token), f.actor); err != nil {
		t.Fatalf("start music scan: %v", err)
	}
}

func (f *sourceFixture) finish(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := f.music.Status(t.Context(), f.actor)
		if err != nil {
			t.Fatal(err)
		}
		if status.Scan.State == "idle" {
			if status.Scan.Error != "" {
				t.Fatalf("music scan failed: %+v", status)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("music scan did not finish")
}

func (f *sourceFixture) assertSources(t *testing.T, want ...music.Source) {
	t.Helper()
	got, err := f.music.Sources(t.Context(), f.actor)
	if err != nil || !got.Custom || !slices.Equal(got.Items, want) {
		t.Errorf("saved music sources = %+v, %v; want %+v in order", got, err, want)
	}
}

func (f *sourceFixture) assertTracks(t *testing.T, want ...string) {
	t.Helper()
	library, err := f.music.Tracks(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(library.Items))
	for _, track := range library.Items {
		ids = append(ids, track.ID)
	}
	slices.Sort(ids)
	if !slices.Equal(ids, want) {
		t.Errorf("music library tracks = %v; want %v", ids, want)
	}
}

func testSource(input music.SourceInput, kind accounts.SpaceKind, folderPath string) music.Source {
	return music.Source{SpaceID: input.SpaceID, SpaceKind: string(kind), FolderID: input.FolderID, Path: folderPath}
}

func TestMusicScanPreservesNewlySavedSources(t *testing.T) {
	for _, tc := range []struct {
		name      string
		keepMoved bool
	}{
		{name: "replace"},
		{name: "reorder", keepMoved: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSourceFixture(t)
			f.save(t, sourceA, sourceB)
			f.start(t, "priming")
			f.finish(t)
			f.assertTracks(t, sourceA.FolderID+"-song", sourceB.FolderID+"-song")
			f.files.paths[sourceA.FolderID] = "Moved A"
			f.files.holdToken = "older-pass"
			f.files.holdFolder = sourceA.FolderID
			f.files.reached = make(chan struct{})
			release := make(chan struct{})
			f.files.release = release
			releaseScan := sync.OnceFunc(func() { close(release) })
			t.Cleanup(releaseScan)
			f.start(t, f.files.holdToken)
			select {
			case <-f.files.reached:
			case <-time.After(5 * time.Second):
				t.Fatal("scan did not reach moved folder")
			}
			inputs := []music.SourceInput{sourceB}
			want := []music.Source{testSource(sourceB, accounts.SpaceKindShared, "Original B")}
			tracks := []string{sourceB.FolderID + "-song"}
			if tc.keepMoved {
				inputs = append(inputs, sourceA)
				want = append(want, testSource(sourceA, accounts.SpaceKindPrivate, "Moved A"))
				tracks = append(tracks, sourceA.FolderID+"-song")
				slices.Sort(tracks)
			}
			f.save(t, inputs...)
			f.assertSources(t, want...)
			releaseScan()
			f.finish(t)
			f.assertSources(t, want...)
			f.assertTracks(t, tracks...)
		})
	}
}

func TestMusicScanFollowsVisibleSourceWithoutRenumberingHiddenSource(t *testing.T) {
	f := newSourceFixture(t)
	f.save(t, sourceA, sourceB)
	f.start(t, "priming")
	f.finish(t)
	track := sourceB.FolderID + "-song"
	if err := f.music.SetFavorite(t.Context(), f.actor, track, true); err != nil {
		t.Fatal(err)
	}
	f.files.paths[sourceB.FolderID] = "Moved B"
	f.spaces.hidePersonal.Store(true)
	f.start(t, "partial-list")
	f.finish(t)
	moved := testSource(sourceB, accounts.SpaceKindShared, "Moved B")
	f.assertSources(t, moved)
	f.assertTracks(t, track)
	f.spaces.hidePersonal.Store(false)
	f.assertSources(t, testSource(sourceA, accounts.SpaceKindPrivate, "Original A"), moved)
	f.assertTracks(t, sourceA.FolderID+"-song", track)
	favorites, err := f.music.Favorites(t.Context(), f.actor)
	if err != nil || len(favorites) != 1 || favorites[0].TrackID != track {
		t.Errorf("favorite after real source relocation = %+v, %v", favorites, err)
	}
}

func TestMusicScanRefreshesMovedSourceAfterAnotherMember(t *testing.T) {
	f := newSourceFixture(t)
	f.save(t, sourceB)
	f.start(t, "first")
	f.finish(t)

	// A different member has already moved the shared index to the new
	// directory. Our next scan will change only the saved source path.
	other := *f
	other.actor.ID = "another-member"
	f.files.paths[sourceB.FolderID] = "Moved B"
	other.save(t, sourceB)
	other.start(t, "other")
	other.finish(t)
	other.assertTracks(t, sourceB.FolderID+"-song")
	f.assertTracks(t)
	before, err := f.music.Tracks(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	f.start(t, "follow")
	f.finish(t)
	f.assertTracks(t, sourceB.FolderID+"-song")
	status, err := f.music.Status(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	if status.Version <= before.Version {
		t.Fatalf("visible songs changed but version stayed at %d", status.Version)
	}
}
