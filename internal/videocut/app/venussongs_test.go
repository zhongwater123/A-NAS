package app_test

import (
	"errors"
	"math"
	"os"
	"path/filepath"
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
	if len(catalog.Songs) != 9 || catalog.Defaults.Song != "demo-fast" || len(catalog.Styles) != 4 || len(catalog.Aspects) != 2 {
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
	// One video: 一段主歌, over 15 seconds, is recommended and chosen.
	settings := project.Settings
	if settings.LengthMode != "auto" || settings.Length != domain.VenusShort || len(settings.Lengths) != 2 || !settings.Lengths[0].Recommended ||
		length == nil || *length != settings.Lengths[0].Seconds || *length < 15 || *length > 30 {
		t.Fatalf("length = %v of %+v", length, settings)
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
	length := func(l domain.VenusLength) *domain.VenusLength { return &l }
	changed, err := set(app.VenusSettingsChange{BuiltinSong: text("demo-slow"), Aspect: text("9:16"), Style: text("custom"), StyleText: text("先风景后人物")})
	if err != nil {
		t.Fatal(err)
	}
	settings := changed.Settings
	if settings.Song.ID != "demo-slow" || *settings.FilmDuration != settings.Lengths[0].Seconds ||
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
		"people, closed":  {Style: text("people")},
		"scenery, closed": {Style: text("scenery")},
		"order, closed":   {Style: text("chronological"), Aspect: text("9:16")},
		"a mode":          {AspectMode: text("sometimes")},
		"an aspect, auto": {Aspect: text("9:16"), AspectMode: text("auto")},
		"a length":        {Length: length("long")},
		"a length, auto":  {Length: length("full"), LengthMode: text("auto")},
		"a length mode":   {LengthMode: text("sometimes")},
		"too many words":  {StyleText: text(string(long))},
		"a NUL in words":  {StyleText: text("先风景\x00后人物")},
	} {
		if _, err := set(change); !errors.Is(err, domain.ErrInvalid) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	// A refused change changes nothing of the project.
	if kept := e.project(owner, project.ID).Settings; kept.Style != "custom" || kept.Aspect != "16:9" {
		t.Fatalf("after the refusals: %+v", kept)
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

func TestASongOfTheCatalogIsReadAsTheCatalogInstalledHasIt(t *testing.T) {
	e, root := catalogEnvAt(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	// What demo-slow is now.
	other := e.create(owner, "k2", localFile("b.mov", 3))
	slow := "demo-slow"
	want, err := e.store.SetVenusSettings(t.Context(), owner, other.ID, app.VenusSettingsChange{BuiltinSong: &slow})
	if err != nil {
		t.Fatal(err)
	}
	if *want.Settings.FilmDuration == *project.Settings.FilmDuration {
		t.Fatalf("demo-fast and demo-slow cut to the same length %v", *want.Settings.FilmDuration)
	}
	// The catalog replaced keeps the id demo-fast for another song, as when
	// the licensed song takes the test song's place.
	replaceCatalog(t, e, root, func(catalog string) string {
		catalog = strings.ReplaceAll(catalog, `"demo-fast"`, `"swapped"`)
		catalog = strings.ReplaceAll(catalog, `"demo-slow"`, `"demo-fast"`)
		return strings.ReplaceAll(catalog, `"swapped"`, `"demo-slow"`)
	})
	settings := e.project(owner, project.ID).Settings
	if settings.Song.ID != "demo-fast" || settings.Song.Status != "ready" || *settings.Song.Duration != *want.Settings.Song.Duration ||
		*settings.Song.HighlightStart != *want.Settings.Song.HighlightStart || *settings.FilmDuration != *want.Settings.FilmDuration {
		t.Fatalf("demo-fast after the catalog changed = %+v, length %v; want %+v, length %v",
			settings.Song, *settings.FilmDuration, want.Settings.Song, *want.Settings.FilmDuration)
	}
}
