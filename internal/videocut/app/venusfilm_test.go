package app_test

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film of a round that picks by the pictures, as the member's VNAS hands
// it back by videocut_submit_film (docs/specs/venus-pick-by-pictures.md).

type filmRequest struct {
	Status, Step, Key string
	Pictures          []struct{ ID string }
	Starred           [][]string
	Portrait          bool
	Music             []struct{ Seconds []float64 }
}

func (e *pictureEnv) film(model string) filmRequest {
	e.t.Helper()
	_, said := e.next(model)
	var request filmRequest
	if err := json.Unmarshal(said, &request); err != nil || request.Step != "film" {
		e.t.Fatalf("next is %s, %v", said, err)
	}
	return request
}

func (e *pictureEnv) submit(answer any) (string, []string) {
	e.t.Helper()
	encoded, err := json.Marshal(answer)
	if err != nil {
		e.t.Fatal(err)
	}
	said, err := e.store.SubmitFilm(e.t.Context(), "user:alice", e.job, e.claim.AttemptToken, encoded)
	if err != nil {
		e.t.Fatalf("SubmitFilm() = %v", err)
	}
	var status struct {
		Status  string
		Reasons []string
	}
	encoded, _ = json.Marshal(said)
	_ = json.Unmarshal(encoded, &status)
	return status.Status, status.Reasons
}

// The model prefers pictures of the film's own orientation, so it is told
// which that is.
func TestThePlannerIsToldAPortraitFilm(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov")
	e.scored(pictureModel)
	e.compared(pictureModel)
	wide := e.film(pictureModel)
	e.store.Exec(t, `UPDATE jobs SET settings_json = json_set(settings_json, '$.venus.aspect', '9:16') WHERE id = ?`, e.job)
	if tall := e.film(pictureModel); wide.Portrait || !tall.Portrait || tall.Key == wide.Key {
		t.Fatalf("landscape: %v %s, portrait: %v %s", wide.Portrait, wide.Key, tall.Portrait, tall.Key)
	}
}

// pictured is the answer that plays the pictures given from the last to the
// first, and the pictures in the film's order.
func (r filmRequest) pictured() (map[string]any, []string) {
	var ids []string
	for _, picture := range slices.Backward(r.Pictures) {
		ids = append(ids, picture.ID)
	}
	var parts []map[string]any
	at := 0
	for _, part := range r.Music {
		parts = append(parts, map[string]any{"summary": "海边", "pictures": ids[at : at+len(part.Seconds)]})
		at += len(part.Seconds)
	}
	return map[string]any{"design": "从傍晚倒回清晨", "parts": parts}, ids[:at]
}

// finish ends the round as the planner does once its film is taken, and runs
// the job to its end.
func (e *pictureEnv) finish() domain.VenusProject {
	e.t.Helper()
	if err := e.store.EndRound(e.t.Context(), "user:alice", e.claim.RoundID, "", app.RoundComplete); err != nil {
		e.t.Fatal(err)
	}
	return e.runVenus(e.project.ID)
}

// From the footage to the timeline: the pictures are scored and compared,
// the member's VNAS picks the film from those that stayed, and every shot is
// the picture it named, at its place. The job's pictures go once it is made.
func TestAFilmIsMadeOfThePicturesPicked(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov", "d.mov")
	if status, reasons := e.submit(map[string]any{}); status != "rejected" || !strings.Contains(strings.Join(reasons, ""), "画面还没有选好") {
		t.Fatalf("a film before its pictures: %s %q", status, reasons)
	}
	e.scored(pictureModel)
	e.compared(pictureModel)
	if stage := e.uploadEnv.project("user:alice", e.project.ID).Progress.Stage; stage != "picking" {
		t.Fatalf("stage %q while the pictures are picked", stage)
	}
	request := e.film(pictureModel)
	if len(request.Pictures) != 16 {
		t.Fatalf("film %+v", request)
	}
	good, order := request.pictured()
	bad, _ := request.pictured()
	bad["parts"].([]map[string]any)[0]["pictures"] = []string{"9/9"}
	if status, reasons := e.submit(bad); status != "rejected" || len(reasons) == 0 {
		t.Fatalf("a picture never shown: %s %q", status, reasons)
	}
	if status, reasons := e.submit(good); status != "accepted" {
		t.Fatalf("the film: %s %q", status, reasons)
	}
	if after, _ := e.next(pictureModel); after.Status != "done" {
		t.Fatalf("after the film: %+v", after)
	}
	// Sent twice, the first stays.
	if status, _ := e.submit(bad); status != "accepted" {
		t.Fatalf("the film again: %s", status)
	}
	made := e.finish()
	if made.State != domain.VenusReady || made.Progress.Shortened || made.Progress.FewGoodPictures {
		t.Fatalf("made %s %+v, shortened %v, few good %v", made.State, made.Failure, made.Progress.Shortened, made.Progress.FewGoodPictures)
	}
	var kept domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", e.project.ID)), &kept); err != nil {
		t.Fatal(err)
	}
	var played []string
	for _, shot := range kept.Shots {
		if shot.Around == nil || *shot.Around < shot.From || *shot.Around > shot.To {
			t.Errorf("shot %+v is not cut around the picture seen", shot)
		}
		played = append(played, shot.AssetID)
	}
	var want []string
	for _, id := range order {
		// A picture is named by its scene, two of them in each video.
		scene, _, _ := strings.Cut(id, "/")
		want = append(want, "asset:k:"+string(rune('a'+(scene[0]-'1')/2))+".mov")
	}
	if !slices.Equal(played, want) {
		t.Fatalf("the film plays %v, picked %v", played, want)
	}
	if e.store.JobDirKept(e.job) {
		t.Error("the job's pictures are still there once the film is made")
	}
}

// Fewer pictures than the length asked for: the film is made shorter, and
// the song page reads the length made. With enough of them, but too few good
// ones, the best of the rest fill it. The member is told of either.
func TestAFilmIsAsLongAsItsPicturesFill(t *testing.T) {
	for name, c := range map[string]struct {
		videos         []string
		good           int // one picture in this many
		shortened, few bool
	}{
		"few pictures":      {[]string{"a.mov", "b.mov"}, 1, true, true},
		"few good pictures": {[]string{"a.mov", "b.mov", "c.mov"}, 2, false, true},
	} {
		t.Run(name, func(t *testing.T) {
			e := planning(t, c.videos...)
			request, _ := e.next(pictureModel)
			scores := map[string]float64{}
			for i, picture := range request.Pictures {
				scores[picture.ID] = 3
				if i%c.good == 0 {
					scores[picture.ID] = 8
				}
			}
			if status, reasons := e.answer(request.Key, pictureModel, map[string]any{"scores": scores}); status != "accepted" {
				t.Fatalf("%s %q", status, reasons)
			}
			e.compared(pictureModel)
			answer, order := e.film(pictureModel).pictured()
			if status, reasons := e.submit(answer); status != "accepted" {
				t.Fatalf("%s %q", status, reasons)
			}
			made := e.finish()
			if made.State != domain.VenusReady || made.Progress.Shortened != c.shortened || made.Progress.FewGoodPictures != c.few {
				t.Fatalf("made %s, %+v", made.State, made.Progress)
			}
			song, err := e.store.VenusSongStructure(t.Context(), "user:alice", e.project.ID)
			if err != nil {
				t.Fatal(err)
			}
			timeline, err := e.store.VenusTimeline(t.Context(), "user:alice", e.project.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got := song.To - song.From; math.Abs(got-timeline.Duration) > 0.02 || len(timeline.Shots) != len(order) || len(song.Parts) != len(timeline.Parts) {
				t.Fatalf("the song page's %g s in %d parts, the film's %g s in %d, %d shots", got, len(song.Parts), timeline.Duration, len(timeline.Parts), len(timeline.Shots))
			}
		})
	}
}

// A video that leaves while the film is planned: the job looks again, and
// the round after it goes straight to the film, by the scores kept, without
// that video's pictures.
func TestAVideoGoneWhilePlanningScoresNothingAgain(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov", "d.mov")
	e.scored(pictureModel)
	e.compared(pictureModel)
	e.film(pictureModel)
	e.store.DropPictures(t, e.job)
	e.lib.trash("asset:k:b.mov")
	// The planner's next sheet finds it gone; so does the job, as it looks.
	if err := e.store.EndRound(t.Context(), "user:alice", e.claim.RoundID, "", app.RoundComplete); err != nil {
		t.Fatal(err)
	}
	job := e.job
	e.store.Exec(t, "UPDATE jobs SET state = 'queued', wait_reason = '', not_before = created_at WHERE id = ?", job)
	e.clock.advance(time.Minute)
	e.round()
	if e.job != job {
		t.Fatalf("another job, %s", e.job)
	}
	film := e.film(pictureModel)
	if len(film.Pictures) != 12 {
		t.Fatalf("%d pictures of the three videos left", len(film.Pictures))
	}
	// Another model has scored none of them.
	if other, _ := e.next("another-model"); other.Step != app.StepScore || len(other.Pictures) != 12 {
		t.Fatalf("another model: %+v", other)
	}
}

// So it is where the job was answered nothing itself: made with another song,
// it goes on from what an earlier job was answered of the same pictures.
func TestAVideoGoneAfterAnotherSongScoresNothingAgain(t *testing.T) {
	e := planning(t, "a.mov", "b.mov", "c.mov", "d.mov")
	e.scored(pictureModel)
	e.compared(pictureModel)
	song := "demo-medium"
	e.again("generate:another-song", func() {
		if _, err := e.store.SetVenusSettings(t.Context(), "user:alice", e.project.ID, app.VenusSettingsChange{BuiltinSong: &song}); err != nil {
			t.Fatal(err)
		}
	})
	e.film(pictureModel)
	e.lib.trash("asset:k:b.mov")
	if err := e.store.EndRound(t.Context(), "user:alice", e.claim.RoundID, "", app.RoundComplete); err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE jobs SET state = 'queued', wait_reason = '', not_before = created_at WHERE id = ?", e.job)
	e.clock.advance(time.Minute)
	e.round()
	if film := e.film(pictureModel); len(film.Pictures) != 12 {
		t.Fatalf("%d pictures of the three videos left", len(film.Pictures))
	}
}

// A job half-way through the planning of an older version, its round still
// open, is planned anew by the pictures; the round it had is over.
func TestAJobOfTheOlderPlanningIsPlannedByThePictures(t *testing.T) {
	e := planning(t, "a.mov", "b.mov")
	old := e.claim
	e.store.Exec(t, "DELETE FROM steps WHERE job_id = ? AND name = ?", e.job, app.StepVenusPictures)
	e.store.Exec(t, `UPDATE steps SET input_key = 'an older key', state = 'done', result_json = '{"parts":[{"scenes":[]}]}' WHERE job_id = ? AND name = ?`, e.job, app.StepOutline)
	e.store.Exec(t, "UPDATE rounds SET input_key = 'an older key' WHERE id = ?", old.RoundID)
	e.store.Exec(t, "UPDATE jobs SET state = 'queued', step = 'pick', wait_reason = '' WHERE id = ?", e.job)
	if err := e.store.RecoverJobs(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Minute)
	for range 3 {
		e.store.RunOnce(t.Context())
	}
	if state := e.store.Text(t, "SELECT state FROM rounds WHERE id = ?", old.RoundID); state != "ended" {
		t.Errorf("the older round is %s", state)
	}
	e.round()
	if e.claim.RoundID == old.RoundID {
		t.Fatal("the older round goes on")
	}
	if request, _ := e.next(pictureModel); request.Step != app.StepScore {
		t.Fatalf("next is %+v", request)
	}
}
