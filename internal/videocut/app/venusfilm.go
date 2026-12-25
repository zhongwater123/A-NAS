package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film of a round that picks by the pictures
// (docs/specs/venus-pick-by-pictures.md, 方案 4 and 5): once the pictures are
// scored and compared, NextPictures gives root's planner what the member's
// VNAS picks the film from, and the model hands it back by the tool
// videocut_submit_film (SubmitFilm). The tool's call does not say which
// model scored the pictures, nor what it was given, so what a round was
// given is kept with it, and its answer is held to that. The answer taken is
// the pick step's result: the steps after it, the song page and the export
// read the length, the music and the pictures from there.

// venusFilmPrompt is the version of the film's request (ai/anas_videocut/
// prompts/venus-film) and of what goes with it; a new one plans again.
const venusFilmPrompt = "venus-film/v1"

// stepFilm is the film's request as its message names it. The job's step is
// StepOutline.
const stepFilm = "film"

// pictureDone: the round's film is taken, and nothing is left to ask.
const pictureDone = "done"

// filmRequest is the film's request as the planner gets it.
type filmRequest struct {
	pictureRequest
	TargetSeconds int        `json:"targetSeconds"`
	Ask           string     `json:"ask"`
	Chronological bool       `json:"chronological"`
	Portrait      bool       `json:"portrait"`
	Starred       [][]string `json:"starred"`
	Music         []filmPart `json:"music"`
}

// filmPart is a part of the film's music: its slots are only how long each
// lasts.
type filmPart struct {
	Start   float64   `json:"start"`
	End     float64   `json:"end"`
	Level   string    `json:"level"`
	Label   string    `json:"label"`
	Seconds []float64 `json:"seconds"`
}

func filmMusic(music domain.VenusMusic) []filmPart {
	parts := make([]filmPart, len(music.Parts))
	for i, part := range music.Parts {
		parts[i] = filmPart{Start: part.Start, End: part.End, Level: part.Level, Label: part.Label, Seconds: make([]float64, len(part.Slots))}
		for k, slot := range part.Slots {
			parts[i].Seconds[k] = math.Round((slot.End-slot.Start)*100) / 100
		}
	}
	return parts
}

// nextVenusFilm is what comes once the pictures are picked: the film's own
// request, of the length they fill. What it gives is kept as the round's,
// for its answer.
func (s *Store) nextVenusFilm(ctx context.Context, work venusPictureWork, picked domain.VenusPicked) (any, error) {
	film := domain.VenusPickedFilmOf(work.pictures, picked, work.song.Lengths, work.song.Length, work.in.Starred)
	film.Model = work.model
	if film.Music.Slots() == 0 {
		return nil, errors.New("no picture was picked for the film")
	}
	kept, err := json.Marshal(film)
	if err != nil {
		return nil, err
	}
	if err := s.db.PutPlanBrief(ctx, work.call.jobID, StepOutline, work.call.roundID, string(kept)); err != nil {
		return nil, err
	}
	key := digest(stepFilm, venusFilmPrompt, digestJSON(film), work.settings.Ask, fmt.Sprint(work.settings.Chronological), work.in.Aspect)
	sheets := domain.VenusPictureSheets(film.Pictures)
	if err := s.keepSheets(ctx, work.call.jobID, key, sheets); err != nil {
		return nil, err
	}
	starred := film.Starred
	if starred == nil {
		starred = [][]string{}
	}
	return filmRequest{Status: toolDue, Step: stepFilm, Key: key, Pictures: shownPictures(film.Pictures), Sheets: sheetIDs(sheets),
		TargetSeconds: int(math.Round(film.Music.Span.Seconds())), Ask: work.settings.Ask, Chronological: work.settings.Chronological,
		Portrait: work.in.Aspect == domain.VenusPortrait, Starred: starred, Music: filmMusic(film.Music)}, nil
}

// SubmitFilm checks the film the model of owner's round on jobID picked and
// keeps the first good one, with all it was picked from, for the job's step
// to take. It is held to what this round was given. A round never given the
// pictures has another tool to answer by. The third answer refused in a row
// ends the round, as the planning's do (refuse).
func (s *Store) SubmitFilm(ctx context.Context, owner, jobID, token string, answer json.RawMessage) (any, error) {
	call, over, err := s.roundFor(ctx, owner, jobID, token)
	if err != nil {
		return nil, err
	}
	if over != nil {
		return pictureStatusOf(*over), nil
	}
	refuse := func(reasons ...string) (any, error) {
		refused, err := s.refuse(ctx, owner, jobID, token, reasons)
		return pictureStatusOf(refused), err
	}
	if !call.venus {
		return refuse("这一轮不用这个工具交答案")
	}
	if _, taken, err := s.planAnswer(ctx, jobID, StepOutline, call.pickKey); err != nil {
		return nil, err
	} else if taken {
		return pictureStatus{Status: ToolAccepted}, nil
	}
	given, err := s.db.PlanBrief(ctx, jobID, StepOutline, call.roundID)
	if errors.Is(err, db.ErrNotFound) {
		return refuse("画面还没有选好，现在不能交排片")
	}
	if err != nil {
		return nil, err
	}
	var film domain.VenusPickedFilm
	if err := json.Unmarshal([]byte(given), &film); err != nil {
		return nil, err
	}
	if len(answer) > maxAnswerBytes {
		return refuse(fmt.Sprintf("答案超过 %d 字节", maxAnswerBytes))
	}
	film, reasons := domain.CheckVenusFilm(answer, film)
	if len(reasons) > 0 {
		return refuse(reasons...)
	}
	kept, err := json.Marshal(film)
	if err != nil {
		return nil, err
	}
	late, first, err := s.keepPlanAnswer(ctx, owner, jobID, token, StepOutline, call.pickKey, string(kept))
	if err != nil {
		return nil, err
	}
	if late != nil {
		return pictureStatusOf(*late), nil
	}
	if first {
		s.logger.InfoContext(ctx, "a Venus film's pictures taken", "job", jobID, "round", call.roundID, "length", film.Length,
			"shots", film.Music.Slots(), "good", len(film.Good), "spare", film.Spare, "shortened", film.Shortened)
		s.wakeJobs()
	}
	return pictureStatus{Status: ToolAccepted}, nil
}

// pickVenusFilm is the pick step of a Venus job: the film the member's VNAS
// picked for these inputs, or why there is none yet. An answer is kept under
// the step's key alone, so that one for other pictures is never taken.
func (s *Store) pickVenusFilm(ctx context.Context, run *jobRun) (any, error) {
	key := run.keys[StepOutline]
	answer, err := s.planner.Pick(ctx, domain.PlanInput{JobID: run.id, Plan: 1, Settings: run.settings, StepKey: key, PickKey: key})
	if err != nil {
		return nil, planStepError(err)
	}
	return answer, nil
}

// venusCut is the song and the music project's film was cut to, from its job
// jobID: those its planning settled; a film made before it was picked by its
// pictures has those its venus-song step kept.
func venusCut(ctx context.Context, q interface {
	DoneStepResult(ctx context.Context, jobID, name string) (string, error)
}, jobID string) (venusSongResult, error) {
	song, err := venusSongDone(ctx, q, jobID)
	if err != nil {
		return song, err
	}
	picked, err := q.DoneStepResult(ctx, jobID, StepOutline)
	if errors.Is(err, db.ErrNotFound) {
		return song, nil
	}
	if err != nil {
		return song, err
	}
	var film struct {
		Length domain.VenusLength `json:"length"`
		Music  domain.VenusMusic  `json:"music"`
	}
	if err := json.Unmarshal([]byte(picked), &film); err != nil {
		return song, fmt.Errorf("the job's %s step: %w", StepOutline, err)
	}
	if film.Music.Slots() > 0 {
		song.Length, song.Music = film.Length, film.Music
	}
	return song, nil
}
