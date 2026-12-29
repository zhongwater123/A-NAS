package app

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"maps"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"sync"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Picking a Venus film's shots by their pictures
// (docs/specs/venus-pick-by-pictures.md, 技术设计): the step that takes the
// key frames, the sheets the model looks at, and the three calls root's
// planner makes for them. VideoCut decides what comes next: the planner asks
// (NextPictures), puts the sheets (PictureSheet) to the model and hands the
// answer back (AnswerPictures). What was answered is kept, so a planner that
// comes back goes on from there. Only numbers and lengths go out with the
// pictures: no name of a video, nor its id.

// StepVenusPictures is the Venus job step that takes the pictures' frames.
const StepVenusPictures = "venus-pictures"

// The two requests about pictures; the third is the film's own.
const (
	StepScore = "score"
	StepDedup = "dedup"
)

// Versions. A new one of a prompt (ai/anas_videocut/prompts/venus-score and
// venus-dedup) asks the model again: raise it with every change of the words.
// venusPicturesVersion is of how the frames are taken.
const (
	venusPicturesVersion = "venus-pictures/v2"
	venusScorePrompt     = "venus-score/v2"
	venusDedupPrompt     = "venus-dedup/v1"
)

// A sheet: three pictures a row, each fitted whole inside its cell on black,
// with its number in the strip above.
const (
	cellWidth    = 512
	cellHeight   = 288
	cellStrip    = 32
	sheetColumns = 3
	// sheetQuality is a sheet's JPEG quality, lowered by steps of
	// sheetQualityStep where the sheet is over domain.VenusSheetBytes.
	sheetQuality     = 78
	sheetQualityStep = 10
	// frameEdge is the frames' longer side: what blurs shows at this size
	// (blurred), and a cell shows it smaller.
	frameEdge = 960
	// cellQuality is the frames' JPEG quality scale (2 best, 31 worst).
	cellQuality = 3
	// cellFrames is the most frames asked of the FFmpeg Worker at once.
	cellFrames = 600
)

// picturesDir holds a job's frames and the sheets asked for, in its own
// directory (tmp/<job-id>/pictures): they go with it when the job ends, and
// at the next start when the service stopped first (RecoverJobs). A frame
// gone is taken again.
const picturesDir = "pictures"

var (
	pictureKeyFormat   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	pictureModelFormat = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$`)
)

// errNoRoomForPictures stops taking frames ahead; a sheet takes its own.
var errNoRoomForPictures = errors.New("no room to keep the pictures")

// --- the step ---

// venusPicturesStep takes the frames of the pictures the model will look at,
// so that a planning round does not wait for them.
func (s *Store) venusPicturesStep() step {
	return step{name: StepVenusPictures, key: s.venusPicturesKey, do: s.takeVenusPictures,
		load: func(*jobRun, []byte) error { return nil }, reusable: s.venusPicturesKept}
}

func (s *Store) venusPicturesKey(_ context.Context, run *jobRun) (string, error) {
	// 素材不足 is known before the model is asked (#952 a): failed here, in
	// the key, no frame is taken and no round of VNAS spent on it.
	if err := domain.VenusEnough(venusMaterial(run)); err != nil {
		return "", failVenusAs(VenusStepGenerate, VenusTooFewAssets, "%v", err)
	}
	return digest(run.keys["catalog"], venusPicturesVersion), nil
}

// venusPicturesTaken is what the step keeps.
type venusPicturesTaken struct {
	Pictures int `json:"pictures"`
	Taken    int `json:"taken"`
}

func (s *Store) takeVenusPictures(ctx context.Context, run *jobRun) (any, error) {
	wanted, err := s.venusPicturesWanted(ctx, run)
	if err != nil {
		return nil, err
	}
	missing := slices.DeleteFunc(slices.Clone(wanted), func(picture domain.VenusPicture) bool { return s.hasCell(run.id, picture) })
	taken := 0
	err = s.takeCells(ctx, run.grantID, missing, func(picture domain.VenusPicture, frame []byte) error {
		if err := s.keepCell(run.id, cellName(picture), frame); err != nil {
			return err
		}
		taken++
		return nil
	})
	if closed, ok := errors.AsType[*notOpened](err); ok {
		return nil, venusPhotosError(closed.err, []string{closed.video})
	}
	switch {
	case errors.Is(err, errNoRoomForPictures):
		s.logger.WarnContext(ctx, "no room to take a Venus job's pictures ahead", "job", run.id, "taken", taken, "of", len(missing))
	case errors.Is(err, domain.ErrNotFound):
		// Gone or changed since the job looked: the next look skips it.
		return nil, &stepWait{reason: WaitAnalysis, delay: waitPoll}
	case err != nil:
		return nil, err
	}
	s.logger.InfoContext(ctx, "a Venus job's pictures are taken", "job", run.id, "pictures", len(wanted), "taken", taken)
	return venusPicturesTaken{Pictures: len(wanted), Taken: taken}, nil
}

// venusPicturesKept reports whether every frame wanted is still there.
func (s *Store) venusPicturesKept(run *jobRun) bool {
	wanted, err := s.venusPicturesWanted(s.base, run)
	return err == nil && !slices.ContainsFunc(wanted, func(picture domain.VenusPicture) bool { return !s.hasCell(run.id, picture) })
}

// venusPicturesWanted are the pictures the model has yet to look at: all of
// them, or, where a model has scored and compared these very pictures
// before, only those the film may use: another song needs no others.
func (s *Store) venusPicturesWanted(ctx context.Context, run *jobRun) ([]domain.VenusPicture, error) {
	in, pictures := venusPicturesOf(run)
	models, err := s.db.VenusPictureModels(ctx, run.owner, run.venusProjectID)
	if err != nil || len(models) == 0 {
		return pictures, err
	}
	due, picked, err := s.pictureStep(ctx, run.owner, run.venusProjectID, run.id, models[0], pictures)
	if err != nil || due != nil {
		return pictures, err
	}
	return slices.DeleteFunc(pictures, func(picture domain.VenusPicture) bool {
		return !slices.Contains(picked.Good, picture.ID) && !slices.Contains(in.Starred, picture.Video)
	}), nil
}

// venusPicturesOf are a run's pictures, with the content each was analysed
// from, and what filling reads of the run.
func venusPicturesOf(run *jobRun) (domain.VenusFillInput, []domain.VenusPicture) {
	in := venusMaterial(run)
	videos := make([]videoHead, len(run.analysis.Videos))
	for i, video := range run.analysis.Videos {
		videos[i] = video.videoHead
	}
	return in, picturesOf(in, videos)
}

func picturesOf(in domain.VenusFillInput, videos []videoHead) []domain.VenusPicture {
	objects := make(map[string]string, len(videos))
	for _, video := range videos {
		objects[video.AssetID] = video.ObjectID
	}
	pictures := domain.VenusPicturesOf(in)
	for i := range pictures {
		pictures[i].ObjectID = objects[pictures[i].Video]
	}
	return pictures
}

// --- what comes next ---

// venusPictureWork is what a round's calls work on: the member's round, the
// model asked, the job's settings, what filling reads, and the pictures.
type venusPictureWork struct {
	owner, projectID, model string
	call                    roundCall
	settings                domain.JobSettings
	song                    venusSongResult
	in                      domain.VenusFillInput
	pictures                []domain.VenusPicture
}

// venusPictureStep is a request to the model: the pictures shown, and for
// comparing them their scores and those that stayed.
type venusPictureStep struct {
	name, key      string
	batch, batches int
	pictures       []domain.VenusPicture
	scores         map[string]float64
	kept           []domain.VenusPicture
}

func (s *Store) venusPictureWork(ctx context.Context, owner string, call roundCall, model string) (venusPictureWork, error) {
	projectID, err := s.db.VenusProjectOfJob(ctx, owner, call.jobID)
	if errors.Is(err, db.ErrNotFound) {
		return venusPictureWork{}, domain.ErrNotFound
	}
	if err != nil {
		return venusPictureWork{}, err
	}
	run := &jobRun{id: call.jobID, owner: owner, venusProjectID: projectID}
	if run.settings, err = jobSettings(ctx, s.db, call.jobID); err != nil {
		return venusPictureWork{}, err
	}
	loads := map[string]any{"analysis": &run.analysis, "catalog": &run.catalog, StepVenusSong: &run.venusSong}
	results, err := s.db.DoneResults(ctx, call.jobID, []string{"analysis", "catalog", StepVenusSong})
	if err != nil {
		return venusPictureWork{}, err
	}
	for name, into := range loads {
		result, ok := results[name]
		if !ok {
			// The job began a step again since the round was looked up.
			return venusPictureWork{}, domain.ErrRoundOver
		}
		if err := json.Unmarshal(result, into); err != nil {
			return venusPictureWork{}, fmt.Errorf("the job's %s step: %w", name, err)
		}
	}
	work := venusPictureWork{owner: owner, projectID: projectID, model: model, call: call, settings: run.settings, song: run.venusSong}
	work.in, work.pictures = venusPicturesOf(run)
	return work, nil
}

// pictureStep is the next request to model about the project's pictures, or,
// once it answered them all, what it picked. Up to fifty sheets are
// scored at a time. The pictures that stayed are then compared at once: after
// a single request the model is shown the same sheets, so that this goes on
// from it; after several, only those that stayed. A video gone while jobID is
// made changes the pictures' numbers, and so every request: what the job was
// answered of those left still holds (pictureMemory).
func (s *Store) pictureStep(ctx context.Context, owner, projectID, jobID, model string, pictures []domain.VenusPicture) (*venusPictureStep, domain.VenusPicked, error) {
	none := domain.VenusPicked{}
	kept := func(key string, into any, of *answeredOf) (bool, error) {
		answer, err := s.db.VenusPictureAnswer(ctx, owner, projectID, key)
		if errors.Is(err, db.ErrNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if err := json.Unmarshal([]byte(answer), into); err != nil || of.Job == jobID {
			return true, err
		}
		// An earlier job's, of these very pictures: this job's from now on, for
		// when one of its videos goes (pictureMemory).
		return true, s.db.Update(ctx, func(tx *db.Tx) error { return tx.AdoptVenusPictureAnswer(ctx, owner, projectID, key, jobID) })
	}
	memory := pictureMemory{s: s, owner: owner, projectID: projectID, jobID: jobID, model: model}
	scores := make(map[string]float64, len(pictures))
	batches := domain.VenusPictureBatches(pictures)
	for i, batch := range batches {
		due := venusPictureStep{name: StepScore, key: pictureKey(StepScore, venusScorePrompt, model, batch, nil),
			batch: i + 1, batches: len(batches), pictures: batch}
		var answer keptScores
		if found, err := kept(due.key, &answer, &answer.answeredOf); err != nil {
			return nil, none, err
		} else if !found {
			if answer.Scores, err = memory.scores(ctx, batch); err != nil {
				return nil, none, err
			}
			if answer.Scores == nil {
				return &due, none, nil
			}
		}
		maps.Copy(scores, answer.Scores)
	}
	stayed := domain.VenusKept(pictures, scores)
	var groups keptGroups
	if len(stayed) > 1 {
		// Fewer have nothing to repeat.
		shown := pictures
		if len(batches) > 1 {
			shown = stayed
		}
		due := venusPictureStep{name: StepDedup, key: pictureKey(StepDedup, venusDedupPrompt, model, shown, scores),
			pictures: shown, scores: make(map[string]float64, len(shown)), kept: stayed}
		for _, picture := range shown {
			due.scores[picture.ID] = scores[picture.ID]
		}
		if found, err := kept(due.key, &groups, &groups.answeredOf); err != nil {
			return nil, none, err
		} else if !found {
			var known bool
			if groups.Groups, known, err = memory.groups(ctx, stayed); err != nil {
				return nil, none, err
			}
			if !known {
				return &due, none, nil
			}
		}
	}
	return nil, domain.VenusPickedOf(pictures, scores, stayed, groups.Groups), nil
}

// The answers as they are kept, each with what it was answered of.
type (
	keptScores struct {
		Scores map[string]float64 `json:"scores"`
		answeredOf
	}
	keptGroups struct {
		Groups [][]string `json:"groups"`
		answeredOf
	}
	// answeredOf is the last job it was asked or used for, the prompt, and the moment
	// (pictureMoment) of each picture the answer says something of, by its
	// number then.
	answeredOf struct {
		Job     string            `json:"job"`
		Prompt  string            `json:"prompt"`
		Moments map[string]string `json:"moments"`
	}
)

// pictureDigest names a picture by what stays the same when another video
// goes: its video, that video's content, and the moment.
func pictureDigest(picture domain.VenusPicture) string {
	return digest(picture.Video, picture.ObjectID, exact(picture.At))
}

// pictureMoment is pictureDigest cut short, as the answers kept name it.
func pictureMoment(picture domain.VenusPicture) string { return pictureDigest(picture)[:20] }

func answeredFor(jobID, prompt string, pictures []domain.VenusPicture) answeredOf {
	of := answeredOf{Job: jobID, Prompt: prompt, Moments: make(map[string]string, len(pictures))}
	for _, picture := range pictures {
		of.Moments[picture.ID] = pictureMoment(picture)
	}
	return of
}

// pictureMemory is what a model answered before of a job's pictures, for this
// job or taken over by it as they stood (pictureStep). Another job's answers
// are not in it: a member who changes the videos and makes the film again has
// them scored together again.
type pictureMemory struct {
	s                              *Store
	owner, projectID, jobID, model string
	// anyPrompt takes the answers to earlier prompts too: what a film already
	// made was made from, rather than what one being made may be.
	anyPrompt bool
}

// scores are the scores of pictures, by their numbers now; nil when one of
// them was never scored.
func (m pictureMemory) scores(ctx context.Context, pictures []domain.VenusPicture) (map[string]float64, error) {
	answers, err := m.s.db.VenusPictureAnswers(ctx, m.owner, m.projectID, StepScore, m.model)
	if err != nil {
		return nil, err
	}
	known := map[string]float64{}
	for _, answer := range answers {
		var kept keptScores
		if err := json.Unmarshal([]byte(answer), &kept); err != nil {
			return nil, err
		}
		if kept.Job != m.jobID || kept.Prompt != venusScorePrompt && !m.anyPrompt {
			continue
		}
		for id, moment := range kept.Moments {
			if _, later := known[moment]; !later {
				known[moment] = kept.Scores[id]
			}
		}
	}
	scores := make(map[string]float64, len(pictures))
	for _, picture := range pictures {
		score, ok := known[pictureMoment(picture)]
		if !ok {
			return nil, nil
		}
		scores[picture.ID] = score
	}
	return scores, nil
}

// groups are the repeats among stayed, by their numbers now, when all of
// them were compared before; false when they were not. Where the picture to
// keep of a group is gone, the next one is.
func (m pictureMemory) groups(ctx context.Context, stayed []domain.VenusPicture) ([][]string, bool, error) {
	answers, err := m.s.db.VenusPictureAnswers(ctx, m.owner, m.projectID, StepDedup, m.model)
	if err != nil {
		return nil, false, err
	}
	now := make(map[string]string, len(stayed))
	for _, picture := range stayed {
		now[pictureMoment(picture)] = picture.ID
	}
	for _, answer := range answers {
		var kept keptGroups
		if err := json.Unmarshal([]byte(answer), &kept); err != nil {
			return nil, false, err
		}
		if kept.Job != m.jobID || kept.Prompt != venusDedupPrompt && !m.anyPrompt {
			continue
		}
		compared := 0
		for _, moment := range kept.Moments {
			if now[moment] != "" {
				compared++
			}
		}
		if compared != len(stayed) {
			continue
		}
		var groups [][]string
		for _, group := range kept.Groups {
			var left []string
			for _, id := range group {
				if at := now[kept.Moments[id]]; at != "" {
					left = append(left, at)
				}
			}
			if len(left) > 1 {
				groups = append(groups, left)
			}
		}
		return groups, true, nil
	}
	return nil, false, nil
}

// pictureKey names a request by what the model answers from: the step, its
// prompt, the model, and the pictures in order, each by its number, which the
// answer uses, its video's content and its moment; and the scores where it is
// shown them.
func pictureKey(step, prompt, model string, pictures []domain.VenusPicture, scores map[string]float64) string {
	parts := make([]string, 0, 3+4*len(pictures))
	parts = append(parts, step, prompt, model)
	for _, picture := range pictures {
		parts = append(parts, picture.ID, picture.ObjectID, exact(picture.At))
		if scores != nil {
			parts = append(parts, exact(scores[picture.ID]))
		}
	}
	return digest(parts...)
}

func exact(value float64) string { return strconv.FormatFloat(value, 'g', -1, 64) }

// pictureStatus is an answer with no data: the statuses are the tools' own.
type pictureStatus struct {
	Status  string   `json:"status"`
	Reasons []string `json:"reasons,omitempty"`
}

func pictureStatusOf(answer domain.ToolAnswer) pictureStatus {
	return pictureStatus{Status: answer.Status, Reasons: answer.Reasons}
}

// toolDue: there is something to ask the model.
const toolDue = "due"

// pictureRequest is a request to the model as the planner gets it.
type pictureRequest struct {
	Status   string             `json:"status"`
	Step     string             `json:"step"`
	Key      string             `json:"key"`
	Batch    int                `json:"batch,omitempty"`
	Batches  int                `json:"batches,omitempty"`
	Pictures []shownPicture     `json:"pictures"`
	Sheets   [][]string         `json:"sheets"`
	Scores   map[string]float64 `json:"scores,omitempty"`
	Kept     []string           `json:"kept,omitempty"`
}

// shownPicture is all that is said of a picture: its number, how long its
// beat lasts and how long its video is, in seconds.
type shownPicture struct {
	ID      string  `json:"id"`
	Seconds float64 `json:"seconds"`
	Source  float64 `json:"source"`
}

func shownPictures(pictures []domain.VenusPicture) []shownPicture {
	shown := make([]shownPicture, len(pictures))
	for i, picture := range pictures {
		shown[i] = shownPicture{ID: picture.ID, Seconds: tenths(picture.Seconds), Source: tenths(picture.Source)}
	}
	return shown
}

// tenths is a length to a tenth of a second, never 0.
func tenths(seconds float64) float64 { return max(math.Round(seconds*10)/10, 0.1) }

func pictureIDs(pictures []domain.VenusPicture) []string {
	ids := make([]string, len(pictures))
	for i, picture := range pictures {
		ids[i] = picture.ID
	}
	return ids
}

func sheetIDs(sheets [][]domain.VenusPicture) [][]string {
	ids := make([][]string, len(sheets))
	for i, sheet := range sheets {
		ids[i] = pictureIDs(sheet)
	}
	return ids
}

// NextPictures is what owner's round on jobID asks model next: to score the
// pictures, to compare those that stayed, then what the film needs
// (nextVenusFilm); or that the film is taken, the round over or the job
// cancelled.
func (s *Store) NextPictures(ctx context.Context, owner, jobID, token, model string) (any, error) {
	if !pictureModelFormat.MatchString(model) {
		return nil, domain.ErrInvalid
	}
	call, over, err := s.roundFor(ctx, owner, jobID, token)
	if err != nil {
		return nil, err
	}
	if over != nil {
		return pictureStatusOf(*over), nil
	}
	// Taken, the job has gone on, and may have ended: nothing of it is read.
	if _, taken, err := s.planAnswer(ctx, jobID, StepOutline, call.pickKey); err != nil {
		return nil, err
	} else if taken && call.venus {
		return pictureStatus{Status: pictureDone}, nil
	}
	work, err := s.venusPictureWork(ctx, owner, call, model)
	if errors.Is(err, domain.ErrRoundOver) {
		return pictureStatus{Status: ToolRoundOver}, nil
	}
	if err != nil {
		return nil, err
	}
	due, picked, err := s.pictureStep(ctx, owner, work.projectID, jobID, model, work.pictures)
	if err != nil {
		return nil, err
	}
	if due == nil {
		return s.nextVenusFilm(ctx, work, picked)
	}
	sheets := domain.VenusPictureSheets(due.pictures)
	if err := s.keepSheets(ctx, jobID, due.key, sheets); err != nil {
		return nil, err
	}
	request := pictureRequest{Status: toolDue, Step: due.name, Key: due.key, Batch: due.batch, Batches: due.batches,
		Pictures: shownPictures(due.pictures), Sheets: sheetIDs(sheets), Scores: due.scores}
	if due.name == StepDedup {
		request.Kept = pictureIDs(due.kept)
	}
	return request, nil
}

// AnswerPictures checks model's answer to the request key of owner's round on
// jobID and keeps the first good one for the project. One kept already is
// accepted again, as a call tried again finds it. As with the planning's
// answers, one is kept only for a round still standing when it is written,
// and the third refused in a row ends the round (refuse).
func (s *Store) AnswerPictures(ctx context.Context, owner, jobID, token, key, model string, answer json.RawMessage) (any, error) {
	if !pictureKeyFormat.MatchString(key) || !pictureModelFormat.MatchString(model) {
		return nil, domain.ErrInvalid
	}
	call, over, err := s.roundFor(ctx, owner, jobID, token)
	if err != nil {
		return nil, err
	}
	if over != nil {
		return pictureStatusOf(*over), nil
	}
	work, err := s.venusPictureWork(ctx, owner, call, model)
	if errors.Is(err, domain.ErrRoundOver) {
		return pictureStatus{Status: ToolRoundOver}, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err := s.db.VenusPictureAnswer(ctx, owner, work.projectID, key); err == nil {
		return pictureStatus{Status: ToolAccepted}, nil
	} else if !errors.Is(err, db.ErrNotFound) {
		return nil, err
	}
	due, _, err := s.pictureStep(ctx, owner, work.projectID, jobID, model, work.pictures)
	if err != nil {
		return nil, err
	}
	if due == nil || due.key != key {
		return nil, domain.ErrNotFound // no request of this round's
	}
	var good any
	var reasons []string
	if len(answer) > maxAnswerBytes {
		reasons = []string{fmt.Sprintf("答案超过 %d 字节", maxAnswerBytes)}
	} else if due.name == StepScore {
		var scores map[string]float64
		scores, reasons = domain.CheckVenusScores(answer, due.pictures)
		if len(reasons) == 0 {
			blurs, err := s.blurredOf(ctx, jobID, due.pictures, scores)
			if err != nil {
				return nil, err
			}
			domain.CapBlurred(scores, blurs)
			s.logger.InfoContext(ctx, "blurred pictures scored down", "job", jobID, "pictures", len(blurs))
		}
		good = keptScores{Scores: scores, answeredOf: answeredFor(jobID, venusScorePrompt, due.pictures)}
	} else {
		var groups [][]string
		groups, reasons = domain.CheckVenusGroups(answer, due.kept)
		good = keptGroups{Groups: groups, answeredOf: answeredFor(jobID, venusDedupPrompt, due.kept)}
	}
	if len(reasons) > 0 {
		refused, err := s.refuse(ctx, owner, jobID, token, reasons)
		return pictureStatusOf(refused), err
	}
	kept, err := json.Marshal(good)
	if err != nil {
		return nil, err
	}
	var late *domain.ToolAnswer
	first := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		var err error
		if _, late, err = s.standing(ctx, tx, owner, jobID, token); err != nil || late != nil {
			return err
		}
		if first, err = tx.KeepVenusPictureAnswer(ctx, owner, work.projectID, key, due.name, model, string(kept), s.now()); err != nil || !first {
			return err
		}
		return tx.ResetPlanRejections(ctx, jobID)
	})
	if err != nil {
		return nil, err
	}
	if late != nil {
		return pictureStatusOf(*late), nil
	}
	if first {
		s.logger.InfoContext(ctx, "the model's answer about pictures taken", "job", jobID, "round", call.roundID, "step", due.name,
			"batch", due.batch, "pictures", len(due.pictures), "model", model)
	}
	return pictureStatus{Status: ToolAccepted}, nil
}

// --- sheets ---

// keepSheets notes which pictures each sheet of request key shows, for
// PictureSheet: the planner names the key and a number alone.
func (s *Store) keepSheets(ctx context.Context, jobID, key string, sheets [][]domain.VenusPicture) error {
	encoded, err := json.Marshal(sheets)
	if err != nil {
		return err
	}
	// A few kilobytes, kept as the job's rows are when there is no room left.
	if err := s.writePictureFile(jobID, key+".json", encoded); err != nil {
		return err
	}
	s.dropEndedPictures(ctx, jobID)
	return nil
}

// PictureSheet is sheet n, from 0, of request key of owner's round on jobID:
// a JPEG. The photo library is asked about its videos each time, for a frame
// kept must not outlive the member's access to its video, nor its content; a
// frame that is not kept any more is taken again. ErrRoundOver for a round
// that is over, and where a video is gone: the job then looks at its videos
// again and is planned without it.
func (s *Store) PictureSheet(ctx context.Context, owner, jobID, token, key string, n int) ([]byte, error) {
	if !pictureKeyFormat.MatchString(key) || n < 0 {
		return nil, domain.ErrInvalid
	}
	_, over, err := s.roundFor(ctx, owner, jobID, token)
	if err != nil {
		return nil, err
	}
	if over != nil {
		return nil, domain.ErrRoundOver
	}
	encoded, err := s.pictureFile(jobID, key+".json")
	if errors.Is(err, os.ErrNotExist) {
		return nil, domain.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var sheets [][]domain.VenusPicture
	if err := json.Unmarshal(encoded, &sheets); err != nil {
		return nil, err
	}
	if n >= len(sheets) {
		return nil, domain.ErrNotFound
	}
	var cells []image.Image
	if err = s.checkPictures(ctx, jobID, sheets[n]); err == nil {
		cells, err = s.sheetCells(ctx, jobID, sheets[n])
	}
	if errors.Is(err, domain.ErrNotFound) {
		if err := s.db.Update(ctx, func(tx *db.Tx) error { return s.dueNow(ctx, tx, jobID) }); err != nil {
			return nil, err
		}
		s.wakeJobs()
		return nil, domain.ErrRoundOver
	}
	if err != nil {
		return nil, err
	}
	return drawSheet(pictureIDs(sheets[n]), cells)
}

// checkPictures is ErrNotFound unless the photo library still gives the
// member's job every video of a sheet's pictures, with the content they are
// of.
func (s *Store) checkPictures(ctx context.Context, jobID string, sheet []domain.VenusPicture) error {
	grantID, err := s.pictureGrant(ctx, jobID)
	if err != nil {
		return err
	}
	objects := make(map[string]string, len(sheet))
	for _, picture := range sheet {
		objects[picture.Video] = picture.ObjectID
	}
	looked, err := s.lookupAssets(ctx, grantID, slices.Sorted(maps.Keys(objects)))
	if err != nil {
		return pictureGrantError(err)
	}
	for _, asset := range looked {
		if grantAvailable(asset) && asset.ObjectID == objects[asset.AssetID] {
			delete(objects, asset.AssetID)
		}
	}
	if len(objects) > 0 {
		return domain.ErrNotFound
	}
	return nil
}

// pictureGrant is the grant of the job's project; ErrNotFound when it has
// none any more.
func (s *Store) pictureGrant(ctx context.Context, jobID string) (string, error) {
	grantID, err := s.db.JobGrant(ctx, jobID)
	if errors.Is(err, db.ErrNotFound) || err == nil && !grantID.Valid {
		return "", domain.ErrNotFound
	}
	return grantID.String, err
}

// pictureGrantError is the photo library's refusal, one of the whole grant
// as of a video gone.
func pictureGrantError(err error) error {
	if err = domain.GrantError(err); errors.Is(err, domain.ErrGrantRevoked) {
		return domain.ErrNotFound
	}
	return err
}

// sheetCells are the frames of a sheet's pictures, in order.
func (s *Store) sheetCells(ctx context.Context, jobID string, sheet []domain.VenusPicture) ([]image.Image, error) {
	cells := make([]image.Image, len(sheet))
	var missing []domain.VenusPicture
	for i, picture := range sheet {
		if frame, err := s.pictureFile(jobID, cellName(picture)); err == nil {
			cells[i], _ = decodeCell(frame) // one that cannot be read is taken again
		}
		if cells[i] == nil {
			missing = append(missing, picture)
		}
	}
	if len(missing) == 0 {
		return cells, nil
	}
	grantID, err := s.pictureGrant(ctx, jobID)
	if err != nil {
		return nil, err
	}
	release, err := s.holdThumbnail(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	err = s.takeCells(ffmpegworker.WithPriority(ctx, ffmpegworker.Interactive), grantID, missing, func(picture domain.VenusPicture, frame []byte) error {
		cell, err := decodeCell(frame)
		if err != nil {
			return err
		}
		for i := range sheet {
			if sheet[i].ID == picture.ID {
				cells[i] = cell
			}
		}
		// Not kept, it is taken again the next time.
		if err := s.keepCell(jobID, cellName(picture), frame); err != nil && !errors.Is(err, errNoRoomForPictures) {
			s.logger.WarnContext(ctx, "a Venus job's picture could not be kept", "job", jobID, "error", err)
		}
		return nil
	})
	s.dropEndedPictures(ctx, jobID)
	if closed, ok := errors.AsType[*notOpened](err); ok {
		err = pictureGrantError(closed.err)
	}
	return cells, err
}

// notOpened: the photo library did not open a video, for another reason than
// that it is gone.
type notOpened struct {
	video string
	err   error
}

func (n *notOpened) Error() string { return "opening a video for its pictures: " + n.err.Error() }
func (n *notOpened) Unwrap() error { return n.err }

// takeCells takes the frames of pictures from the originals, each video
// opened once under the project's grant: the photo library checks there that
// the member may still see it, and a video of other content than the
// analysis read is ErrNotFound, as one gone is (openContent). each gets every
// picture with its frame.
func (s *Store) takeCells(ctx context.Context, grantID string, pictures []domain.VenusPicture, each func(domain.VenusPicture, []byte) error) error {
	if len(pictures) == 0 {
		return nil
	}
	if s.editing == nil {
		return domain.ErrMediaUnavailable
	}
	videos := map[string][]domain.VenusPicture{}
	var order []string
	for _, picture := range pictures {
		if _, seen := videos[picture.Video]; !seen {
			order = append(order, picture.Video)
		}
		videos[picture.Video] = append(videos[picture.Video], picture)
	}
	for _, video := range order {
		if err := s.takeVideoCells(ctx, grantID, video, videos[video], each); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) takeVideoCells(ctx context.Context, grantID, video string, pictures []domain.VenusPicture, each func(domain.VenusPicture, []byte) error) error {
	file, err := s.openContent(ctx, grantID, video, pictures[0].ObjectID)
	if errors.Is(err, domain.ErrNotFound) {
		return err
	}
	if err != nil {
		return &notOpened{video: video, err: err}
	}
	defer func() { _ = file.Close() }()
	// The worker takes instants that increase.
	pictures = slices.Clone(pictures)
	slices.SortStableFunc(pictures, func(a, b domain.VenusPicture) int { return cmp.Compare(a.At, b.At) })
	at := map[float64][]domain.VenusPicture{}
	var times []float64
	for _, picture := range pictures {
		if len(at[picture.At]) == 0 {
			times = append(times, picture.At)
		}
		at[picture.At] = append(at[picture.At], picture)
	}
	for asked := range slices.Chunk(times, cellFrames) {
		came := 0
		var stopped error
		_, err := s.editing.Frames(ctx, file, ffmpegworker.FramesRequest{Times: asked, Format: ffmpegworker.FormatJPEG,
			LongEdge: frameEdge, Quality: cellQuality}, func(frame []byte) error {
			if came == len(asked) {
				return errors.New("more frames than asked for")
			}
			for _, picture := range at[asked[came]] {
				if stopped = each(picture, frame); stopped != nil {
					return stopped
				}
			}
			came++
			return nil
		})
		switch {
		case stopped != nil:
			return stopped
		case err != nil:
			return fmt.Errorf("%w: %w", domain.ErrMediaUnavailable, err)
		case came != len(asked):
			return fmt.Errorf("%w: %d frames of %d", domain.ErrMediaUnavailable, came, len(asked))
		}
	}
	return nil
}

// cellName is the file a picture's frame is kept in.
func cellName(picture domain.VenusPicture) string { return pictureDigest(picture) + ".jpg" }

func (s *Store) hasCell(jobID string, picture domain.VenusPicture) bool {
	info, err := os.Stat(filepath.Join(s.jobDir(jobID), picturesDir, cellName(picture)))
	return err == nil && info.Size() > 0
}

// pictureFile reads a file of the job's picture directory; the names are a
// digest and an ending.
func (s *Store) pictureFile(jobID, name string) ([]byte, error) {
	return os.ReadFile(filepath.Join(s.jobDir(jobID), picturesDir, name))
}

// keepCell keeps a frame as name, within the volume's reserve.
func (s *Store) keepCell(jobID, name string, data []byte) error {
	ok, err := s.admits(s.root, int64(len(data)))
	if err != nil {
		return err
	}
	if !ok {
		return errNoRoomForPictures
	}
	return s.writePictureFile(jobID, name, data)
}

func (s *Store) writePictureFile(jobID, name string, data []byte) error {
	dir := filepath.Join(s.jobDir(jobID), picturesDir)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	return atomicfile.WriteCache(filepath.Join(dir, name), data, 0o640)
}

// dropEndedPictures removes what a call kept for a job that ended while it
// ran, whose directory was removed before.
func (s *Store) dropEndedPictures(ctx context.Context, jobID string) {
	if s.finished(context.WithoutCancel(ctx), jobID) {
		s.removeJobFiles(jobID)
	}
}

// --- drawing ---

// decodeCell reads a frame the FFmpeg Worker took, no larger than was asked.
func decodeCell(frame []byte) (image.Image, error) {
	config, err := jpeg.DecodeConfig(bytes.NewReader(frame))
	if err != nil {
		return nil, fmt.Errorf("a picture's frame: %w", err)
	}
	if side := max(config.Width, config.Height); side > frameEdge+2 || min(config.Width, config.Height) < 1 {
		return nil, fmt.Errorf("a picture's frame is %d×%d", config.Width, config.Height)
	}
	return jpeg.Decode(bytes.NewReader(frame))
}

var sheetFont = sync.OnceValues(func() (*opentype.Font, error) { return opentype.Parse(gobold.TTF) })

// drawSheet draws the pictures three a row from the left, each number above
// its picture, in at most domain.VenusSheetBytes.
func drawSheet(ids []string, cells []image.Image) ([]byte, error) {
	parsed, err := sheetFont()
	if err != nil {
		return nil, err
	}
	face, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: 24, DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return nil, err
	}
	defer func() { _ = face.Close() }()
	rows := (len(ids) + sheetColumns - 1) / sheetColumns
	sheet := image.NewRGBA(image.Rect(0, 0, sheetColumns*cellWidth, rows*(cellStrip+cellHeight)))
	draw.Draw(sheet, sheet.Bounds(), image.NewUniform(color.Black), image.Point{}, draw.Src)
	pen := font.Drawer{Dst: sheet, Src: image.NewUniform(color.White), Face: face}
	for i, id := range ids {
		x, y := i%sheetColumns*cellWidth, i/sheetColumns*(cellStrip+cellHeight)
		pen.Dot = fixed.P(x+8, y+cellStrip-8)
		pen.DrawString(id)
		if cells[i] == nil {
			return nil, fmt.Errorf("%w: no frame of picture %s", domain.ErrMediaUnavailable, id)
		}
		within := fitted(cells[i].Bounds(), image.Rect(x, y+cellStrip, x+cellWidth, y+cellStrip+cellHeight))
		if within.Size() == cells[i].Bounds().Size() {
			draw.Draw(sheet, within, cells[i], cells[i].Bounds().Min, draw.Src)
		} else {
			xdraw.CatmullRom.Scale(sheet, within, cells[i], cells[i].Bounds(), draw.Src, nil)
		}
	}
	var out bytes.Buffer
	for quality := sheetQuality; ; quality -= sheetQualityStep {
		out.Reset()
		if err := jpeg.Encode(&out, sheet, &jpeg.Options{Quality: quality}); err != nil {
			return nil, err
		}
		if out.Len() <= domain.VenusSheetBytes || quality <= sheetQualityStep {
			return out.Bytes(), nil
		}
	}
}

// fitted is the largest rectangle of picture's shape within cell, centred.
func fitted(picture, cell image.Rectangle) image.Rectangle {
	scale := min(float64(cell.Dx())/float64(picture.Dx()), float64(cell.Dy())/float64(picture.Dy()))
	width := min(max(int(math.Round(float64(picture.Dx())*scale)), 1), cell.Dx())
	height := min(max(int(math.Round(float64(picture.Dy())*scale)), 1), cell.Dy())
	x, y := cell.Min.X+(cell.Dx()-width)/2, cell.Min.Y+(cell.Dy()-height)/2
	return image.Rect(x, y, x+width, y+height)
}
