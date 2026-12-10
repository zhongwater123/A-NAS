package app_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/go-audio/wav"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// newCatalogEnv is a Venus store with the demo catalog installed.
func newCatalogEnv(t *testing.T) *venusEnv {
	t.Helper()
	e, _ := catalogEnvAt(t)
	return e
}

func TestTheDemoCatalogIsServedWithItsSongs(t *testing.T) {
	e := newCatalogEnv(t)
	catalog, err := e.store.VenusCatalog()
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Songs) != 4 || catalog.Defaults.Song != "demo-fast" || len(catalog.Styles) != 4 || len(catalog.Aspects) != 2 {
		t.Fatalf("catalog = %+v", catalog)
	}
	for i, song := range catalog.Songs {
		if song.Pinned != (i < 3) || song.Mood == "" || song.HighlightStart <= 0 {
			t.Fatalf("song %d = %+v", i, song)
		}
	}
	audio, err := e.store.OpenCatalogSong("demo-slow")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = audio.File.Close() }()
	// A WAV of the song's length.
	decoder := wav.NewDecoder(audio.File)
	length, err := decoder.Duration()
	if err != nil || audio.ContentType != "audio/wav" ||
		math.Abs(length.Seconds()-catalog.Songs[2].Duration) > 0.01 {
		t.Fatalf("audio = %v %v %s, want %v s", length, err, audio.ContentType, catalog.Songs[2].Duration)
	}
	if _, err := e.store.OpenCatalogSong("../catalog.json"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a song not in the catalog: %v", err)
	}
}

func TestWithoutAValidCatalogThereIsNoneAndProjectsHaveNoSong(t *testing.T) {
	e := newVenusEnv(t)
	if _, err := e.store.VenusCatalog(); !errors.Is(err, domain.ErrCatalogUnavailable) {
		t.Fatalf("no catalog: %v", err)
	}
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	if project.Settings.Song != nil || project.Settings.FilmDuration != nil {
		t.Fatalf("settings = %+v", project.Settings)
	}
	// Without a catalog no song of it is found or chosen; nothing panics.
	if _, err := e.store.OpenCatalogSong("demo-fast"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("listening without a catalog: %v", err)
	}
	song := "demo-fast"
	if _, err := e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, app.VenusSettingsChange{BuiltinSong: &song}); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("choosing a song without a catalog: %v", err)
	}
	root := t.TempDir()
	dir := filepath.Join(root, app.CatalogDir)
	if err := app.WriteDemoCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "demo-nature.wav")); err != nil {
		t.Fatal(err)
	}
	store := openStore(t, root, newLibrary(), time.Now)
	if _, err := store.VenusCatalog(); !errors.Is(err, domain.ErrCatalogUnavailable) {
		t.Fatalf("a song's file missing: %v", err)
	}
}

func TestANewProjectStartsWithTheDefaultSongAndItsLength(t *testing.T) {
	e := newCatalogEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	song, length := project.Settings.Song, project.Settings.FilmDuration
	if song == nil || song.Source != "builtin" || song.ID != "demo-fast" || song.Status != "ready" || song.Title != "演示·快" {
		t.Fatalf("song = %+v", song)
	}
	// The demo's verse and chorus are 12 bars: at 140 bpm, 4 × 12 × 60/140 s.
	if length == nil || *length < 20.5 || *length > 20.6 {
		t.Fatalf("length = %v", length)
	}
}

func TestTheSettingsChangeAsTheMemberChoosesUntilGenerating(t *testing.T) {
	e := newCatalogEnv(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	set := func(change app.VenusSettingsChange) (domain.VenusProject, error) {
		return e.store.SetVenusSettings(t.Context(), owner, project.ID, change)
	}
	text := func(s string) *string { return &s }
	changed, err := set(app.VenusSettingsChange{BuiltinSong: text("demo-slow"), Aspect: text("9:16"), Style: text("custom"), StyleText: text("先风景后人物")})
	if err != nil {
		t.Fatal(err)
	}
	settings := changed.Settings
	if settings.Song.ID != "demo-slow" || *settings.FilmDuration < 35.9 || *settings.FilmDuration > 36.1 ||
		settings.Aspect != "9:16" || settings.AspectMode != "manual" || settings.Style != "custom" || settings.StyleText != "先风景后人物" {
		t.Fatalf("settings = %+v", settings)
	}
	// Automatic again: the aspect follows the landscape file.
	if changed, err = set(app.VenusSettingsChange{AspectMode: text("auto")}); err != nil || changed.Settings.Aspect != "16:9" {
		t.Fatalf("auto: %v %+v", err, changed.Settings)
	}
	long := make([]rune, app.MaxVenusStyleText+1)
	for i := range long {
		long[i] = '字'
	}
	for name, change := range map[string]app.VenusSettingsChange{
		"nothing":         {},
		"a song not had":  {BuiltinSong: text("other")},
		"an aspect":       {Aspect: text("4:3")},
		"a style":         {Style: text("fast")},
		"a mode":          {AspectMode: text("sometimes")},
		"an aspect, auto": {Aspect: text("9:16"), AspectMode: text("auto")},
		"too many words":  {StyleText: text(string(long))},
		"a NUL in words":  {StyleText: text("先风景\x00后人物")},
	} {
		if _, err := set(change); !errors.Is(err, domain.ErrInvalid) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if _, err := e.store.SetVenusSettings(t.Context(), owner, app.VenusSampleID, app.VenusSettingsChange{Style: text("smart")}); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("the sample: %v", err)
	}
	if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); err != nil {
		t.Fatal(err)
	}
	if _, err := set(app.VenusSettingsChange{Style: text("smart")}); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("after generating: %v", err)
	}
}

// replaceCatalog rewrites the installed catalog by replace and opens the
// store again, as when a catalog is installed and the service restarted.
func replaceCatalog(t *testing.T, e *venusEnv, root string, replace func(string) string) {
	t.Helper()
	path := filepath.Join(root, app.CatalogDir, app.CatalogFile)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(replace(string(data))), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	e.store = openStore(t, root, newLibrary(), e.clock.now)
}

// catalogEnvAt is newCatalogEnv, with the root the store and its catalog
// are under.
func catalogEnvAt(t *testing.T) (*venusEnv, string) {
	t.Helper()
	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	return &venusEnv{t: t, store: openStore(t, root, newLibrary(), c.now), clock: c}, root
}

func TestASongTheCatalogNoLongerHasIsUnusable(t *testing.T) {
	e, root := catalogEnvAt(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if song := project.Settings.Song; song.ID != "demo-fast" || song.Status != "ready" || song.HighlightStart == nil {
		t.Fatalf("song = %+v", song)
	}
	// The catalog is replaced by one without demo-fast.
	replaceCatalog(t, e, root, func(catalog string) string {
		return strings.ReplaceAll(catalog, `"demo-fast"`, `"demo-quick"`)
	})
	// Unusable, and so is the film's length it gave.
	if settings := e.project(owner, project.ID).Settings; settings.Song.ID != "demo-fast" || settings.Song.Status != "unusable" ||
		settings.Song.HighlightStart != nil || settings.FilmDuration != nil {
		t.Fatalf("a song gone from the catalog = %+v, length %v", settings.Song, settings.FilmDuration)
	}
	if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); !errors.Is(err, domain.ErrVenusSongUnusable) {
		t.Fatalf("generating with it: %v", err)
	}
	quick := "demo-quick"
	changed, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{BuiltinSong: &quick})
	if err != nil || changed.Settings.Song.Status != "ready" || changed.Settings.Song.HighlightStart == nil || changed.Settings.FilmDuration == nil {
		t.Fatalf("the catalog's song instead: %v %+v", err, changed.Settings.Song)
	}
}

func TestRestartReclaimsAbandonedCatalogStaging(t *testing.T) {
	e, root := catalogEnvAt(t)
	archive := filepath.Join(root, "catalog-archive")
	stage, err := os.MkdirTemp(archive, ".batch-")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, "unfinished"), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	e.store = openStore(t, root, newLibrary(), e.clock.now)
	if _, err := os.Stat(stage); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned staging is still present: %v", err)
	}
	song, err := e.store.OpenCatalogSong("demo-fast")
	if err != nil {
		t.Fatal(err)
	}
	_ = song.File.Close()
}

func TestMissingActiveCatalogDoesNotStartDraftWithArchivedMusic(t *testing.T) {
	e, root := catalogEnvAt(t)
	const owner = "user:alice"
	draft := e.create(owner, "draft", localFile("a.mov", 2))
	active := filepath.Join(root, app.CatalogDir)
	if err := os.Rename(active, active+"-previous"); err != nil {
		t.Fatal(err)
	}
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	e.store = openStore(t, root, newLibrary(), e.clock.now)
	if settings := e.project(owner, draft.ID).Settings; settings.Song.Status != domain.VenusSongUnusable {
		t.Fatalf("draft settings without active catalog: %+v", settings.Song)
	}
	if _, err := e.store.GenerateVenus(t.Context(), owner, draft.ID, "g"); !errors.Is(err, domain.ErrVenusSongUnusable) {
		t.Fatalf("generating with archived track in an ordinary draft: %v", err)
	}
}

func TestLegacyStartedWorkRejectsAnIncompatibleArchivedDuration(t *testing.T) {
	e, root := catalogEnvAt(t)
	const owner = "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); err != nil {
		t.Fatal(err)
	}
	// Simulate a version that replaced the ID before archives existed.
	replaceCatalog(t, e, root, func(catalog string) string {
		archive := filepath.Join(root, "catalog-archive")
		if err := os.Rename(archive, archive+"-previous"); err != nil {
			t.Fatal(err)
		}
		var installed domain.VenusCatalogFile
		if err := json.Unmarshal([]byte(catalog), &installed); err != nil {
			t.Fatal(err)
		}
		for i := range installed.Songs {
			if installed.Songs[i].ID == project.Settings.Song.ID {
				installed.Songs[i].Duration++
			}
		}
		data, err := json.Marshal(installed)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	})
	settings := e.project(owner, project.ID).Settings
	if settings.Song.Status != domain.VenusSongUnusable || !reflect.DeepEqual(settings.FilmDuration, project.Settings.FilmDuration) {
		t.Fatalf("saved settings after incompatible archive: %+v", settings)
	}
	if _, err := e.store.OpenVenusSong(t.Context(), owner, project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("the incompatible song was played: %v", err)
	}
	if _, err := e.store.VenusSongStructure(t.Context(), owner, project.ID); !errors.Is(err, domain.ErrSongNotReady) {
		t.Fatalf("the incompatible song was used to generate: %v", err)
	}
}

func TestCatalogCannotReplaceAudioOrAnalysisUnderTheSameID(t *testing.T) {
	for _, change := range []string{"audio", "analysis"} {
		t.Run(change, func(t *testing.T) {
			e, root := catalogEnvAt(t)
			const owner = "user:alice"
			project := e.create(owner, "k", localFile("a.mov", 2))
			if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); err != nil {
				t.Fatal(err)
			}
			original, err := os.ReadFile(filepath.Join(root, app.CatalogDir, "demo-fast.wav"))
			if err != nil {
				t.Fatal(err)
			}
			before, err := e.store.VenusSongStructure(t.Context(), owner, project.ID)
			if err != nil {
				t.Fatal(err)
			}
			replaceCatalog(t, e, root, func(catalog string) string {
				switch change {
				case "audio":
					path := filepath.Join(root, app.CatalogDir, "demo-fast.wav")
					other, err := os.ReadFile(filepath.Join(root, app.CatalogDir, "demo-slow.wav"))
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, other, 0o600); err != nil {
						t.Fatal(err)
					}
				case "analysis":
					// Only the original track's analysed tempo changes.
					catalog = strings.Replace(catalog, `"bpm": 140`, `"bpm": 139`, 1)
				}
				return catalog
			})
			if _, err := e.store.VenusCatalog(); !errors.Is(err, domain.ErrCatalogUnavailable) {
				t.Fatalf("catalog with a changed %s was served: %v", change, err)
			}
			audio, err := e.store.OpenVenusSong(t.Context(), owner, project.ID)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = audio.File.Close() }()
			body, err := io.ReadAll(audio.File)
			if err != nil || !bytes.Equal(body, original) {
				t.Fatalf("old project audio changed: %v", err)
			}
			after, err := e.store.VenusSongStructure(t.Context(), owner, project.ID)
			if err != nil || !reflect.DeepEqual(after, before) {
				t.Fatalf("old project analysis changed: %v", err)
			}
		})
	}
}

// A damaged retained file needs the exact original, even if a replacement
// under the old ID is present in the active catalog.
func TestADamagedRetainedTrackDoesNotYieldItsID(t *testing.T) {
	e, root := catalogEnvAt(t)
	const owner = "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, app.CatalogDir)
	active := filepath.Join(dir, "demo-fast.wav")
	retainedPaths, err := filepath.Glob(filepath.Join(root, "catalog-archive", "batch-*", "demo-fast", "demo-fast.wav"))
	if err != nil || len(retainedPaths) != 1 {
		t.Fatalf("retained song location: %v %v", retainedPaths, err)
	}
	retained := retainedPaths[0]
	original, err := os.ReadFile(active)
	if err != nil {
		t.Fatal(err)
	}
	wrong, err := os.ReadFile(filepath.Join(dir, "demo-slow.wav"))
	if err != nil {
		t.Fatal(err)
	}
	replaceCatalog(t, e, root, func(catalog string) string {
		for _, path := range []string{active, retained} {
			if err := os.WriteFile(path, wrong, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return catalog
	})
	if _, err := e.store.VenusCatalog(); !errors.Is(err, domain.ErrCatalogUnavailable) {
		t.Fatalf("a replacement was allowed to take over the damaged ID: %v", err)
	}
	if _, err := e.store.OpenVenusSong(t.Context(), owner, project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("the damaged audio was played: %v", err)
	}
	if _, err := e.store.VenusSongStructure(t.Context(), owner, project.ID); !errors.Is(err, domain.ErrSongNotReady) {
		t.Fatalf("the damaged track was usable for generation: %v", err)
	}
	replaceCatalog(t, e, root, func(catalog string) string {
		if err := os.WriteFile(retained, original, 0o600); err != nil {
			t.Fatal(err)
		}
		return catalog
	})
	audio, err := e.store.OpenVenusSong(t.Context(), owner, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = audio.File.Close() }()
	body, err := io.ReadAll(audio.File)
	if err != nil || !bytes.Equal(body, original) {
		t.Fatalf("restoring the verified original did not fix playback: %v", err)
	}
}
