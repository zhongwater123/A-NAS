package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Blurred and Sharpness are how a blurred picture is told.
var (
	Blurred   = blurred
	Sharpness = sharpness
	DrawSheet = drawSheet
)

// TakePictures runs the venus-pictures step of owner's job jobID from what
// its earlier steps kept, as runSteps will once the job has the step: skipped
// says its frames were all there still, waits that it waits to look again.
func (s *Store) TakePictures(t testing.TB, owner, jobID string) (taken int, skipped, waits bool, err error) {
	t.Helper()
	ctx := t.Context()
	run := &jobRun{id: jobID, owner: owner, keys: map[string]string{"catalog": "catalog-key"}}
	if run.venusProjectID, err = s.db.VenusProjectOfJob(ctx, owner, jobID); err != nil {
		return 0, false, false, err
	}
	if run.settings, err = jobSettings(ctx, s.db, jobID); err != nil {
		return 0, false, false, err
	}
	results, err := s.db.DoneResults(ctx, jobID, []string{"analysis", "catalog"})
	if err != nil {
		return 0, false, false, err
	}
	if err := errors.Join(json.Unmarshal(results["analysis"], &run.analysis), json.Unmarshal(results["catalog"], &run.catalog), s.loadRun(ctx, run)); err != nil {
		return 0, false, false, err
	}
	step := s.venusPicturesStep()
	if key, err := step.key(ctx, run); err != nil || key == "" {
		t.Fatalf("the step's key: %q, %v", key, err)
	}
	if step.reusable(run) {
		return 0, true, false, nil
	}
	result, err := step.do(ctx, run)
	if _, ok := errors.AsType[*stepWait](err); ok {
		return 0, false, true, nil
	}
	if err != nil {
		return 0, false, false, err
	}
	if !step.reusable(run) && result.(venusPicturesTaken).Taken == result.(venusPicturesTaken).Pictures {
		t.Fatal("the step's frames are not there after it")
	}
	return result.(venusPicturesTaken).Taken, false, false, nil
}

// PictureFiles are the names in the job's picture directory with ending.
func (s *Store) PictureFiles(jobID, ending string) []string {
	files, _ := filepath.Glob(filepath.Join(s.jobDir(jobID), picturesDir, "*"+ending))
	return files
}

// DropPictures removes the job's frames, as a wiped directory does.
func (s *Store) DropPictures(t testing.TB, jobID string) {
	t.Helper()
	for _, name := range s.PictureFiles(jobID, ".jpg") {
		if err := os.Remove(name); err != nil {
			t.Fatal(err)
		}
	}
}

// JobDirKept reports whether the job still has a directory of its own.
func (s *Store) JobDirKept(jobID string) bool {
	_, err := os.Stat(s.jobDir(jobID))
	return err == nil
}

// Picked is what model picked of the project's pictures the job has now, and
// the step still due, "" for none.
func (s *Store) Picked(t testing.TB, owner, jobID, model string) (domain.VenusPicked, string) {
	t.Helper()
	work, err := s.venusPictureWork(context.WithoutCancel(t.Context()), owner, roundCall{jobID: jobID}, model)
	if err != nil {
		t.Fatal(err)
	}
	due, picked, err := s.pictureStep(t.Context(), owner, work.projectID, jobID, model, work.pictures)
	if err != nil {
		t.Fatal(err)
	}
	if due != nil {
		return picked, due.name
	}
	return picked, ""
}

// AnyVenusFilm is the film a member's VNAS would hand back for Venus job
// jobID were every picture good: the first ones in shooting order, those of
// the starred videos put in from the end.
func (s *Store) AnyVenusFilm(ctx context.Context, jobID string) (json.RawMessage, error) {
	owner, _, _, err := s.db.JobPlanning(ctx, jobID)
	if err != nil {
		return nil, err
	}
	work, err := s.venusPictureWork(ctx, owner, roundCall{jobID: jobID}, "stand-in")
	if err != nil {
		return nil, err
	}
	scores := map[string]float64{}
	for _, picture := range work.pictures {
		scores[picture.ID] = 8
	}
	film := domain.VenusPickedFilmOf(work.pictures, domain.VenusPickedOf(work.pictures, scores, work.pictures, nil),
		work.song.Lengths, work.song.Length, work.in.Starred)
	film.Model = work.model
	ids := make([]string, film.Music.Slots())
	for i := range ids {
		ids[i] = film.Pictures[i].ID
	}
	for i, row := range film.Starred {
		if !slices.ContainsFunc(row, func(id string) bool { return slices.Contains(ids, id) }) {
			ids[len(ids)-1-i] = row[0]
		}
	}
	answer := map[string]any{"design": "从海边开始", "parts": []any{}}
	for _, part := range film.Music.Parts {
		answer["parts"] = append(answer["parts"].([]any), map[string]any{"summary": "海边", "pictures": ids[:len(part.Slots)]})
		ids = ids[len(part.Slots):]
	}
	encoded, err := json.Marshal(answer)
	if err != nil {
		return nil, err
	}
	film, reasons := domain.CheckVenusFilm(encoded, film)
	if len(reasons) > 0 {
		return nil, fmt.Errorf("the stand-in's film: %q", reasons)
	}
	return json.Marshal(film)
}
