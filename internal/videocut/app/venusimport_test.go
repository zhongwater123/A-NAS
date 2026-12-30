package app_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

// importEnv is a Venus store with the FFmpeg worker and allin1 standing in,
// and no compute Worker: Venus needs only allin1's structure.
type importEnv struct {
	*venusEnv
	root  string
	media *songMedia
	music *analyzer
}

func newImportEnv(t *testing.T) *importEnv {
	t.Helper()
	root := t.TempDir()
	e := &importEnv{root: root, media: &songMedia{}, music: &analyzer{}}
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	store, err := app.Open(t.Context(), root, app.Options{Grants: newLibrary(), Media: e.media, Music: e.music, Now: c.now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	e.venusEnv = &venusEnv{t: t, store: store, clock: c}
	return e
}

func (e *importEnv) put(id, name string, song []byte) (domain.VenusProject, error) {
	return e.store.ImportVenusSong(e.t.Context(), "user:alice", id, name, bytes.NewReader(song))
}

func (e *importEnv) copies() int {
	entries, _ := os.ReadDir(filepath.Join(e.root, "songs"))
	n := 0
	for _, entry := range entries {
		if entry.Name() != ".incoming" {
			n++
		}
	}
	return n
}

// generateWhileReading asks to generate the project once the song starts
// streaming in, as another tab may.
type generateWhileReading struct {
	io.Reader
	ask func()
}

func (r *generateWhileReading) Read(p []byte) (int, error) {
	if r.ask != nil {
		r.ask()
		r.ask = nil
	}
	return r.Reader.Read(p)
}

// A song still streaming in when the project is asked to generate is
// refused, and its copy does not stay behind on the data volume.
func TestASongRefusedAfterItArrivedLeavesNoCopy(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	body := &generateWhileReading{Reader: bytes.NewReader(songBytes(200, "late")), ask: func() {
		if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); err != nil {
			t.Error(err)
		}
	}}
	if _, err := e.store.ImportVenusSong(t.Context(), "user:alice", project.ID, "迟到的歌.mp3", body); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("import = %v, want ErrProjectState", err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("%d song copies stay behind", n)
	}
}

// A project lapsed without a 报到 takes no song and plays none, though the
// sweep has not deleted it yet (#719 review, 12-04).
func TestALapsedProjectTakesNoSong(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 0))
	e.clock.advance(app.VenusReportTimeout)
	if _, err := e.put(project.ID, "我的歌.mp3", songBytes(200, "mine")); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("import = %v, want not found", err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("%d song copies stay behind", n)
	}
	if _, err := e.store.OpenVenusSong(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("open = %v, want not found", err)
	}
}

func TestAnImportedSongIsReadyOnceAllin1FoundItsVerseAndChorus(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	before := project.Settings.FilmDuration
	imported, err := e.put(project.ID, "我的歌.mp3", songBytes(200, "mine"))
	if err != nil {
		t.Fatal(err)
	}
	song := imported.Settings.Song
	if song == nil || song.Source != "imported" || song.Title != "我的歌" || song.Status != "analysing" || *song.Duration != 200 ||
		imported.Settings.FilmDuration != nil {
		t.Fatalf("imported = %+v, length %v", song, imported.Settings.FilmDuration)
	}
	found := false
	for _, row := range eventsCSV(t, e.root) {
		if row["name"] == "settings.change" && row["data.setting"] == "filmDuration" {
			found = before != nil && row["data.oldValue"] == strconv.FormatFloat(*before, 'f', -1, 64) &&
				row["data.newValue"] == "" && row["data.finalValue"] == ""
		}
	}
	if !found {
		t.Fatal("clearing the film duration was not exported")
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	// allin1 found a verse to 40 s and a chorus to 80 s; no compute Worker
	// is needed for Venus.
	project = e.project("user:alice", project.ID)
	if project.Settings.Song.Status != "ready" || project.Settings.FilmDuration == nil || *project.Settings.FilmDuration != 30 ||
		len(project.Settings.Lengths) != 3 || project.Settings.Lengths[2].Seconds != 80 {
		t.Fatalf("analysed = %+v, length %v", project.Settings.Song, project.Settings.FilmDuration)
	}
	// 试听 plays its highlight as a song of the catalog's: the beat at its
	// first chorus.
	if highlight := project.Settings.Song.HighlightStart; highlight == nil || *highlight != 40 {
		t.Fatalf("highlight = %v, want 40", highlight)
	}
	audio, err := e.store.OpenVenusSong(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = audio.File.Close() }()
	if data, _ := io.ReadAll(audio.File); string(data) != "song 200 mine" || audio.ContentType != "audio/mpeg" {
		t.Fatalf("audio = %q %s", data, audio.ContentType)
	}
}

// What allin1 calls a chorus only leads into the louder section after it:
// that one is the imported song's chorus, to listen to and to cut to.
func TestAnImportedSongsChorusIsTheLoudOne(t *testing.T) {
	e := newImportEnv(t)
	e.music.loudness = make([]float32, 200*domain.MonoRate/512)
	for i := range e.music.loudness {
		e.music.loudness[i] = 0.1
		if float64(i)*domain.LoudnessStep >= 80 {
			e.music.loudness[i] = 0.3
		}
	}
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	if _, err := e.put(project.ID, "我的歌.mp3", songBytes(200, "mine")); err != nil {
		t.Fatal(err)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	full := domain.VenusFull
	project, err := e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, app.VenusSettingsChange{Length: &full})
	if err != nil {
		t.Fatal(err)
	}
	if highlight := project.Settings.Song.HighlightStart; highlight == nil || *highlight != 80 {
		t.Fatalf("highlight = %v, want 80", highlight)
	}
	song, err := e.store.VenusSongStructure(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Not to the end of allin1's chorus, 80 s: to the last bar line within
	// the longest a film lasts.
	if last := song.Parts[len(song.Parts)-1]; song.From != 0 || song.To != 148 || last.Section != domain.VenusChorus || last.Start != 80 ||
		*project.Settings.FilmDuration != 148 {
		t.Fatalf("the film is %g to %g, %+v; its settings say %g", song.From, song.To, song.Parts, *project.Settings.FilmDuration)
	}
}

// An imported song is named by its file without the extension (#952 P2-9).
func TestAnImportedSongIsNamedWithoutItsExtension(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	for name, want := range map[string]string{
		"symphony.mp3":    "symphony",
		"Live.Take 2.M4A": "Live.Take 2",
		" 夜曲 .wav ":       "夜曲",
		"rain.flac":       "rain",
		".mp3":            ".mp3",
		"notes.ogg":       "notes.ogg",
		"no extension":    "no extension",
	} {
		imported, err := e.put(project.ID, name, songBytes(200, name))
		if err != nil {
			t.Fatal(err)
		}
		if got := imported.Settings.Song.Title; got != want {
			t.Errorf("imported %q is titled %q, want %q", name, got, want)
		}
	}
	// The extension is taken off once, as the song is imported: not again
	// each time the project is read, nor kept so (#980 review). Projects
	// imported before #952 P2-9 show the file's name until imported again.
	for name, want := range map[string]string{"a.mp3.mp3": "a.mp3", "live.m4a.wav": "live.m4a"} {
		imported, err := e.put(project.ID, name, songBytes(200, name))
		if err != nil {
			t.Fatal(err)
		}
		if got := imported.Settings.Song.Title; got != want {
			t.Errorf("imported %q is titled %q, want %q", name, got, want)
		}
		if got := e.project("user:alice", project.ID).Settings.Song.Title; got != want {
			t.Errorf("imported %q is read as %q, want %q", name, got, want)
		}
	}
	if _, err := e.put(project.ID, "symphony.mp3", songBytes(200, "symphony")); err != nil {
		t.Fatal(err)
	}
	audio, err := e.store.OpenVenusSong(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = audio.File.Close() }()
	if audio.ContentType != "audio/mpeg" {
		t.Fatalf("content type = %s", audio.ContentType)
	}
}

func TestASongAllin1CannotReadIsUnusableAndTheOneBeforeGoes(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	if _, err := e.put(project.ID, "first.mp3", songBytes(120, "first")); err != nil {
		t.Fatal(err)
	}
	if _, err := e.put(project.ID, "second.wav", songBytes(120, "garbled")); err != nil {
		t.Fatal(err)
	}
	if n := e.copies(); n != 1 {
		t.Fatalf("copies = %d, want the first gone", n)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if song := e.project("user:alice", project.ID).Settings.Song; song.Status != "unusable" || song.Title != "second" {
		t.Fatalf("song = %+v", song)
	}
	// Generating does not start with it: the member changes it first.
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); !errors.Is(err, domain.ErrVenusSongUnusable) {
		t.Fatalf("generating with an unusable song: %v", err)
	}
}

func TestAnImportedSongGoesWhenNothingUsesItAnyMore(t *testing.T) {
	e := newImportEnv(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if _, err := e.put(project.ID, "mine.mp3", songBytes(120, "mine")); err != nil {
		t.Fatal(err)
	}
	// Back to a song of the catalog.
	slow := "demo-slow"
	if _, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{BuiltinSong: &slow}); err != nil {
		t.Fatal(err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d after choosing a song of the catalog, want none", n)
	}
	// Imported again, by this project and another: deleting one keeps it
	// for the other, deleting both lets it go.
	other := e.create(owner, "k2", localFile("b.mov", 3))
	for _, id := range []string{project.ID, other.ID} {
		if _, err := e.put(id, "mine.mp3", songBytes(120, "mine")); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.store.DeleteVenusProject(t.Context(), owner, project.ID); err != nil {
		t.Fatal(err)
	}
	if n := e.copies(); n != 1 {
		t.Fatalf("copies = %d while another project uses it, want 1", n)
	}
	if err := e.store.DeleteVenusProject(t.Context(), owner, other.ID); err != nil {
		t.Fatal(err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d after deleting both, want none", n)
	}
}

// Skipping the last file deletes the project, and its imported song goes
// with it as when the project is deleted.
func TestAnImportedSongGoesWithAProjectItsLastFileLeft(t *testing.T) {
	e := newImportEnv(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if _, err := e.put(project.ID, "mine.mp3", songBytes(120, "mine")); err != nil {
		t.Fatal(err)
	}
	if n := e.copies(); n != 1 {
		t.Fatalf("copies = %d after importing, want 1", n)
	}
	if _, dropped, err := e.store.RemoveVenusFile(t.Context(), owner, project.ID, project.Files[0].ID); err != nil || !dropped {
		t.Fatalf("RemoveVenusFile = %v, %v; want the project dropped", dropped, err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d after the project went, want none", n)
	}
}

func TestAnImportedSongIsRefusedWhenItCannotBeUsed(t *testing.T) {
	e := newImportEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	for name, c := range map[string]struct {
		song []byte
		want error
	}{
		"too long":   {songBytes(9*60, "long"), domain.ErrSongLength},
		"too short":  {songBytes(20, "short"), domain.ErrSongLength},
		"not audio":  {[]byte("picture"), domain.ErrNotAudio},
		"empty file": {nil, domain.ErrNotAudio},
	} {
		if _, err := e.put(project.ID, name+".mp3", c.song); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if _, err := e.put(app.VenusSampleID, "s.mp3", songBytes(60, "s")); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("the sample: %v", err)
	}
	if _, err := e.put(project.ID, "", songBytes(60, "s")); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("no name: %v", err)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.put(project.ID, "late.mp3", songBytes(60, "late")); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("after generating: %v", err)
	}
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d, want none kept", n)
	}
}

// reopen opens the store again, as when the service restarts, with the
// same stand-ins.
func (e *importEnv) reopen() {
	e.t.Helper()
	if err := e.store.Close(); err != nil {
		e.t.Fatal(err)
	}
	store, err := app.Open(e.t.Context(), e.root, app.Options{Grants: newLibrary(), Media: e.media, Music: e.music, Now: e.clock.now})
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { _ = store.Close() })
	e.store = store
}

// generateWithImported is a project of alice's that chose the catalog's
// song before, or kept the one it started with when before is "", then
// imported name and asked to generate while the song was being analysed.
func (e *importEnv) generateWithImported(before, name, content string) domain.VenusProject {
	e.t.Helper()
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	if before != "" {
		if _, err := e.store.SetVenusSettings(e.t.Context(), "user:alice", project.ID, app.VenusSettingsChange{BuiltinSong: &before}); err != nil {
			e.t.Fatal(err)
		}
	}
	if _, err := e.put(project.ID, name, songBytes(120, content)); err != nil {
		e.t.Fatal(err)
	}
	generated, err := e.store.GenerateVenus(e.t.Context(), "user:alice", project.ID, "g")
	if err != nil || generated.State != domain.VenusUploading || generated.Settings.Song.Status != domain.VenusSongAnalysing {
		e.t.Fatalf("generating = %v %s %+v", err, generated.State, generated.Settings.Song)
	}
	return generated
}

// wantReplaced checks that the project's song is the catalog's id, ready,
// put in place of the imported song named imported, and that the project
// went on as it was.
func wantReplaced(t *testing.T, got, generated domain.VenusProject, id, imported string) {
	t.Helper()
	song := got.Settings.Song
	if song == nil || song.Source != domain.VenusSongBuiltin || song.ID != id || song.Status != domain.VenusSongReady ||
		song.HighlightStart == nil || song.Replaced == nil || song.Replaced.Title != imported || got.Settings.FilmDuration == nil {
		t.Fatalf("song = %+v, replaced %+v, length %v; want %s in place of %s", song, song.Replaced, got.Settings.FilmDuration, id, imported)
	}
	// What the server does by itself leaves the state and updatedAt.
	if got.State != generated.State || got.Failure != nil || !got.Updated.Equal(generated.Updated) {
		t.Fatalf("project = %s %+v, updated %v; want %s, updated %v", got.State, got.Failure, got.Updated, generated.State, generated.Updated)
	}
}

// PRD v0.5 3.4 and M4-1: an imported song found unusable after generating
// was asked for gives way to the catalog's song chosen before it, and the
// project goes on.
func TestAnImportedSongFoundUnusableAfterGeneratingGivesWayToTheSongBefore(t *testing.T) {
	e := newImportEnv(t)
	generated := e.generateWithImported("demo-slow", "mine.mp3", "garbled")
	e.clock.advance(time.Minute)
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	wantReplaced(t, e.project("user:alice", generated.ID), generated, "demo-slow", "mine")
	// Nothing uses the imported song any more: its copy goes.
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d, want the imported song gone", n)
	}
}

// Without a song chosen before, the one the project started with is the
// catalog's first.
func TestAnImportedSongWithNoSongBeforeGivesWayToTheCatalogsFirst(t *testing.T) {
	e := newImportEnv(t)
	generated := e.generateWithImported("", "mine.mp3", "garbled")
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	wantReplaced(t, e.project("user:alice", generated.ID), generated, "demo-fast", "mine")
}

// A song imported over another imported one keeps the catalog's song
// chosen before the first.
func TestTwoUnusableImportsGoBackToTheCatalogsSongBeforeBoth(t *testing.T) {
	e := newImportEnv(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	medium := "demo-medium"
	if _, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{BuiltinSong: &medium}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.put(project.ID, "first.mp3", songBytes(120, "garbled first")); err != nil {
		t.Fatal(err)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	// Before generating the server leaves it: the page goes back itself.
	if song := e.project(owner, project.ID).Settings.Song; song.Source != domain.VenusSongImported || song.Status != domain.VenusSongUnusable {
		t.Fatalf("before generating = %+v", song)
	}
	if _, err := e.put(project.ID, "second.mp3", songBytes(120, "garbled second")); err != nil {
		t.Fatal(err)
	}
	generated, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g")
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	wantReplaced(t, e.project(owner, project.ID), generated, "demo-medium", "second")
}

// The song chosen before is gone from the catalog installed since: the
// catalog's first takes its place.
func TestASongBeforeGoneFromTheCatalogGivesWayToTheCatalogsFirst(t *testing.T) {
	e := newImportEnv(t)
	generated := e.generateWithImported("demo-slow", "mine.mp3", "garbled")
	path := filepath.Join(e.root, app.CatalogDir, app.CatalogFile)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.ReplaceAll(string(data), `"demo-slow"`, `"demo-gentle"`)), 0o600); err != nil {
		t.Fatal(err)
	}
	e.reopen()
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	wantReplaced(t, e.project("user:alice", generated.ID), generated, "demo-fast", "mine")
}

// Without a catalog the unusable song stays as it is; the sweep puts the
// song before in its place once a catalog is installed.
func TestWithoutACatalogTheUnusableSongStaysUntilTheSweepFindsOne(t *testing.T) {
	e := newImportEnv(t)
	generated := e.generateWithImported("demo-slow", "mine.mp3", "garbled")
	catalog := filepath.Join(e.root, app.CatalogDir)
	if err := os.Rename(catalog, catalog+".away"); err != nil {
		t.Fatal(err)
	}
	e.reopen()
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	got := e.project("user:alice", generated.ID)
	if song := got.Settings.Song; got.State != domain.VenusUploading || song.Source != domain.VenusSongImported ||
		song.Status != domain.VenusSongUnusable || song.Replaced != nil {
		t.Fatalf("without a catalog = %s %+v", got.State, song)
	}
	if err := os.Rename(catalog+".away", catalog); err != nil {
		t.Fatal(err)
	}
	e.reopen()
	if err := e.store.SweepVenus(t.Context()); err != nil {
		t.Fatal(err)
	}
	wantReplaced(t, e.project("user:alice", generated.ID), generated, "demo-slow", "mine")
}

// An imported song found usable after generating stays.
func TestAUsableImportedSongStaysAfterGenerating(t *testing.T) {
	e := newImportEnv(t)
	generated := e.generateWithImported("demo-slow", "mine.mp3", "mine")
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := e.store.SweepVenus(t.Context()); err != nil {
		t.Fatal(err)
	}
	if song := e.project("user:alice", generated.ID).Settings.Song; song.Source != domain.VenusSongImported ||
		song.Status != domain.VenusSongReady || song.Replaced != nil {
		t.Fatalf("song = %+v", song)
	}
}

// PRD v0.5: the settings are fixed once generating is asked for, the song
// too, whether it is being analysed, found unusable or put in its place.
func TestAfterGeneratingNeitherTheSettingsNorTheSongChange(t *testing.T) {
	e := newImportEnv(t)
	owner := "user:alice"
	generated := e.generateWithImported("demo-slow", "mine.mp3", "garbled")
	handler := protocol.New(e.store, nil)
	ask := func(method, path, contentType string, body io.Reader) (int, string) {
		request := httptest.NewRequest(method, protocol.PathPrefix+"/projects/"+generated.ID+path, body)
		request.Header.Set("Content-Type", contentType)
		request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: owner, Username: "alice"}))
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		var answer struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(recorder.Body.Bytes(), &answer)
		return recorder.Code, answer.Error.Code
	}
	refused := func(when string) {
		t.Helper()
		if code, why := ask(http.MethodPatch, "/settings", "application/json", strings.NewReader(`{"builtinSong":"demo-medium"}`)); code != http.StatusConflict || why != "project_state" {
			t.Errorf("%s: PATCH .../settings = %d %s", when, code, why)
		}
		if code, why := ask(http.MethodPost, "/song/import?name=x.mp3", "application/octet-stream", bytes.NewReader(songBytes(60, "x"))); code != http.StatusConflict || why != "project_state" {
			t.Errorf("%s: POST .../song/import = %d %s", when, code, why)
		}
	}
	refused("while the song is analysed")
	// Found unusable, as the song is in the moment before it is replaced.
	e.store.Exec(t, "UPDATE songs SET state = 'unusable', reason = 'undecodable', analysis_json = NULL WHERE state = 'analyzing'")
	if song := e.project(owner, generated.ID).Settings.Song; song.Status != domain.VenusSongUnusable {
		t.Fatalf("song = %+v", song)
	}
	refused("while the song is unusable")
	if err := e.store.SweepVenus(t.Context()); err != nil {
		t.Fatal(err)
	}
	refused("once the song before took its place")
	wantReplaced(t, e.project(owner, generated.ID), generated, "demo-slow", "mine")
	if n := e.copies(); n != 0 {
		t.Fatalf("copies = %d, want none kept", n)
	}
}

func TestGeneratingWithAnUnusableSongIsRefused(t *testing.T) {
	e := newImportEnv(t)
	owner := "user:alice"
	project := e.create(owner, "k", localFile("a.mov", 2))
	if _, err := e.put(project.ID, "mine.mp3", songBytes(120, "garbled")); err != nil {
		t.Fatal(err)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.GenerateVenus(t.Context(), owner, project.ID, "g"); !errors.Is(err, domain.ErrVenusSongUnusable) {
		t.Fatalf("generating = %v", err)
	}
	// The page is told song_unusable (422), as the contract says.
	request := httptest.NewRequest(http.MethodPost, protocol.PathPrefix+"/projects/"+project.ID+"/generate",
		strings.NewReader(`{"requestKey":"h"}`))
	request.Header.Set("Content-Type", "application/json")
	request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: owner, Username: "alice"}))
	recorder := httptest.NewRecorder()
	protocol.New(e.store, nil).ServeHTTP(recorder, request)
	var answer struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil || recorder.Code != http.StatusUnprocessableEntity || answer.Error.Code != "song_unusable" {
		t.Fatalf("POST .../generate = %d %s", recorder.Code, recorder.Body)
	}
	if got := e.project(owner, project.ID).State; got != domain.VenusPending {
		t.Fatalf("state = %s, want pending", got)
	}
}
