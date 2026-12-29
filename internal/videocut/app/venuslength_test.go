package app_test

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// longClips are n videos read, each of seconds.
func longClips(n int, seconds float64) []domain.VenusLocalFile {
	files := make([]domain.VenusLocalFile, n)
	for i := range files {
		files[i] = localFile(fmt.Sprintf("v%d.mov", i), 2)
		files[i].Duration = &seconds
	}
	return files
}

// chosen is a project's length as the page reads it: the one chosen, its
// mode, its seconds, and the one recommended.
func chosen(t *testing.T, project domain.VenusProject) string {
	t.Helper()
	s := project.Settings
	recommended, seconds := "", 0.0
	for _, l := range s.Lengths {
		if l.Recommended {
			recommended += string(l.Length)
		}
		if l.Length == s.Length {
			seconds = l.Seconds
		}
	}
	if s.FilmDuration == nil || seconds != *s.FilmDuration {
		t.Fatalf("the film lasts %v, its length %s %g", s.FilmDuration, s.Length, seconds)
	}
	return fmt.Sprintf("%s %s, recommended %s", s.LengthMode, s.Length, recommended)
}

// wantsLongFilm makes generating project projectID's film the longest of the
// slow demo song, 33 seconds: one video of the tests is too few for it.
func (e *uploadEnv) wantsLongFilm(projectID string) {
	e.t.Helper()
	e.store.Exec(e.t, "UPDATE venus_projects SET settings_json = json_set(settings_json, '$.song.id', 'demo-slow', '$.length', 'full') WHERE id = ?", projectID)
	e.store.Exec(e.t, "UPDATE jobs SET settings_json = json_set(settings_json, '$.venus.length', 'full') WHERE venus_project_id = ?", projectID)
}

// The song imported, a verse to 40 s and a chorus to 80 s, has all three.
func newLengthEnv(t *testing.T, files []domain.VenusLocalFile) (*importEnv, domain.VenusProject) {
	t.Helper()
	e := newImportEnv(t)
	project := e.create("user:alice", "k", files...)
	if _, err := e.put(project.ID, "song.mp3", songBytes(200, "mine")); err != nil {
		t.Fatal(err)
	}
	if s := e.project("user:alice", project.ID).Settings; len(s.Lengths) != 0 || s.FilmDuration != nil {
		t.Fatalf("while the song is analysed: %+v", s)
	}
	if err := e.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	return e, e.project("user:alice", project.ID)
}

// The length follows the videos chosen until the member chooses one; then
// only making it automatic again does (方案 2).
func TestTheLengthFollowsTheVideosUntilTheMemberChooses(t *testing.T) {
	e, project := newLengthEnv(t, longClips(121, 60))
	if got := chosen(t, project); got != "auto full, recommended full" {
		t.Fatalf("121 videos: %s", got)
	}
	selecting := func(from, to int, selected bool) domain.VenusProject {
		t.Helper()
		var changes []app.VenusSelection
		for _, file := range project.Files[from:to] {
			changes = append(changes, app.VenusSelection{FileID: file.ID, Selected: &selected})
		}
		changed, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, changes)
		if err != nil {
			t.Fatal(err)
		}
		return changed
	}
	setting := func(change app.VenusSettingsChange) domain.VenusProject {
		t.Helper()
		changed, err := e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, change)
		if err != nil {
			t.Fatal(err)
		}
		return changed
	}
	if got := chosen(t, selecting(0, 1, false)); got != "auto middle, recommended middle" {
		t.Fatalf("120 videos: %s", got)
	}
	if got := chosen(t, selecting(0, 92, false)); got != "auto short, recommended short" {
		t.Fatalf("29 videos: %s", got)
	}
	full, auto := domain.VenusFull, "auto"
	if got := chosen(t, setting(app.VenusSettingsChange{Length: &full})); got != "manual full, recommended short" {
		t.Fatalf("chosen: %s", got)
	}
	if got := chosen(t, selecting(0, 60, true)); got != "manual full, recommended middle" {
		t.Fatalf("89 videos, chosen before: %s", got)
	}
	// A song without a full one of its own shows the one it is cut to; the
	// choice is kept for a song that has it.
	song := "demo-fast"
	if got := chosen(t, setting(app.VenusSettingsChange{BuiltinSong: &song})); got != "manual middle, recommended middle" {
		t.Fatalf("a short song: %s", got)
	}
	if kept := e.store.Text(t, "SELECT json_extract(settings_json, '$.length') || ' ' || IFNULL(json_extract(settings_json, '$.lengths'), 'none') FROM venus_projects WHERE id = ?", project.ID); kept != "full none" {
		t.Fatalf("kept %s", kept)
	}
	if got := chosen(t, setting(app.VenusSettingsChange{LengthMode: &auto})); got != "auto middle, recommended middle" {
		t.Fatalf("automatic again: %s", got)
	}
}

// A project from before there were three lengths reads as automatic, and
// one being prepared takes the one recommended.
func TestAnOldProjectTakesTheRecommendedLength(t *testing.T) {
	e, project := newLengthEnv(t, longClips(40, 60))
	e.store.Exec(t, "UPDATE venus_projects SET settings_json = json_remove(settings_json, '$.length', '$.lengthMode') WHERE id = ?", project.ID)
	if got := chosen(t, e.project("user:alice", project.ID)); got != "auto middle, recommended middle" {
		t.Fatalf("an old project: %s", got)
	}
}

// The job takes the length chosen, and one from before there were three the
// one its project reads as.
func TestTheJobCutsTheLengthChosen(t *testing.T) {
	for _, old := range []bool{false, true} {
		e := newVenusJobEnv(t)
		full := domain.VenusFull
		created := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 2))
		if _, err := e.store.SetVenusSettings(t.Context(), "user:alice", created.ID, app.VenusSettingsChange{Length: &full}); err != nil {
			t.Fatal(err)
		}
		e.keys[created.ID] = "k"
		for _, name := range []string{"a.mov", "b.mov"} {
			e.lib.add("asset:k:"+name, "user:alice", "object:"+name, 2)
		}
		project, err := e.store.GenerateVenus(t.Context(), "user:alice", created.ID, "generate:k")
		if err != nil {
			t.Fatal(err)
		}
		for i := range project.Files {
			if _, err := e.give(project, i); err != nil {
				t.Fatal(err)
			}
		}
		job, _ := e.venusJob(project.ID)
		if kept := e.store.Text(t, "SELECT json_extract(settings_json, '$.venus.length') FROM jobs WHERE id = ?", job); kept != "full" {
			t.Fatalf("the job keeps %q", kept)
		}
		want := domain.VenusMiddle // the demo song's longest
		if old {
			e.store.Exec(t, "UPDATE jobs SET settings_json = json_remove(settings_json, '$.venus.length') WHERE id = ?", job)
			e.store.Exec(t, "UPDATE venus_projects SET settings_json = json_remove(settings_json, '$.length', '$.lengthMode') WHERE id = ?", project.ID)
			want = domain.VenusShort
		}
		e.sweepAfter(time.Second)
		made := e.runVenus(project.ID)
		var kept struct {
			Length domain.VenusLength `json:"length"`
			Music  domain.VenusMusic  `json:"music"`
		}
		if err := json.Unmarshal([]byte(e.stepResult(project.ID, app.StepVenusSong)), &kept); err != nil || kept.Length != want {
			t.Fatalf("old %v: the step cut %s, %v; want %s", old, kept.Length, err, want)
		}
		if made.State != domain.VenusReady || made.Film == nil || made.Settings.FilmDuration == nil ||
			*made.Settings.FilmDuration != made.Film.Duration || len(made.Settings.Lengths) != 0 {
			t.Fatalf("old %v: made %s %+v %+v", old, made.State, made.Film, made.Settings)
		}
	}
}
