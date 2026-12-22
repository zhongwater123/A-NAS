package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Arranging a Venus film (docs/architecture/venus-generate.md, 决策 4): the
// last step fills the slots from what was planned and writes the timeline.
// It runs in two parts: everything is worked out outside any write
// transaction (the candidates ask the photo library there), each part
// filled noted in a write of its own; then one short transaction, with no
// request in it, writes the timeline, ends the step and the job, makes the
// project ready and leaves its place.

// StepArrange is a Venus job's last step.
const StepArrange = "arrange"

// venusFillVersion is the version of how arrange fills the slots; a new one
// arranges again.
const venusFillVersion = "venus-fill/v8"

// venusArranged is what the arrange step keeps.
type venusArranged struct {
	Slots          int  `json:"slots"`
	FewAssets      bool `json:"fewAssets"`
	StarredLeftOut int  `json:"starredLeftOut"`
}

func (s *Store) arrangeKey(_ context.Context, run *jobRun) (string, error) {
	aspect, starred := "", ""
	if venus := run.settings.Venus; venus != nil {
		aspect, starred = venus.Aspect, strings.Join(venus.Starred, ",")
	}
	return digest(run.keys[StepShots], digest(string(run.planned)), venusFillVersion, aspect, starred), nil
}

// venusMaterial is what filling reads of a run before the planning: the
// catalog, the videos analysed and the song's music.
func venusMaterial(run *jobRun) domain.VenusFillInput {
	in := domain.VenusFillInput{Music: run.venusSong.Music, Cards: run.catalog.Cards, Catalog: run.catalog.Catalog,
		Videos: map[string]domain.VenusFillVideo{}}
	if venus := run.settings.Venus; venus != nil {
		in.Aspect, in.Starred = venus.Aspect, venus.Starred
	}
	for _, video := range run.analysis.Videos {
		in.Videos[video.AssetID] = domain.VenusFillVideo{Duration: video.Duration, Width: video.Width, Height: video.Height, TakenAt: video.TakenAt}
	}
	return in
}

// venusFillInput is what filling reads of a run: venusMaterial, the
// outline's cards and the shots planned.
func venusFillInput(run *jobRun) (domain.VenusFillInput, error) {
	in := venusMaterial(run)
	var planned struct {
		Answer struct {
			Parts []struct {
				Pictures []struct {
					Beats []string `json:"beats"`
				} `json:"pictures"`
			} `json:"parts"`
		} `json:"answer"`
		Slots [][][][2]float64 `json:"slots"`
	}
	if err := json.Unmarshal(run.planned, &planned); err != nil {
		return in, err
	}
	var picked struct {
		Parts []struct {
			Summary string `json:"summary"`
			Scenes  []struct {
				Cards []string `json:"cards"`
				Query string   `json:"query"`
			} `json:"scenes"`
		} `json:"parts"`
	}
	if err := json.Unmarshal(run.picked, &picked); err != nil {
		return in, err
	}
	for _, part := range picked.Parts {
		in.Summaries = append(in.Summaries, strings.TrimSpace(part.Summary))
	}
	for p, slots := range planned.Slots {
		var pictures []domain.VenusFillPicture
		for k, pictureSlots := range slots {
			picture := domain.VenusFillPicture{Slots: pictureSlots}
			if p < len(planned.Answer.Parts) && k < len(planned.Answer.Parts[p].Pictures) {
				picture.Beats = planned.Answer.Parts[p].Pictures[k].Beats
			}
			if p < len(picked.Parts) && k < len(picked.Parts[p].Scenes) {
				picture.Cards = picked.Parts[p].Scenes[k].Cards
				picture.Query = picked.Parts[p].Scenes[k].Query
			}
			pictures = append(pictures, picture)
		}
		in.Pictures = append(in.Pictures, pictures)
	}
	return in, nil
}

// arrange fills the slots and writes the film's timeline (决策 4). Too few
// clips fail the project as too_few_assets; a timeline that fails the
// structural check is not written, and fails it as busy.
func (s *Store) arrange(ctx context.Context, run *jobRun) (any, error) {
	in, err := venusFillInput(run)
	if err != nil {
		return nil, err
	}
	total := in.Music.Slots()
	// Arranging starts: 生成中 shows how far it is from here (决策 7).
	if err := s.db.SetVenusFilled(ctx, run.venusProjectID, 0, total); err != nil {
		return nil, err
	}
	filled, err := domain.VenusFill(in)
	if errors.Is(err, domain.ErrVenusStarUnavailable) {
		return nil, failVenusAs(VenusStepAnalysis, VenusCorruptFile, "星标素材不可用，请补回素材或取消星标")
	}
	if errors.Is(err, domain.ErrVenusTooFew) {
		return nil, failVenusAs(VenusStepGenerate, VenusTooFewAssets, "%v", err)
	}
	if err != nil {
		return nil, err
	}
	// The clips filling had, counted as it counted them (zero-length beats
	// are none).
	if err := domain.VenusCheck(in.Music, filled.Shots, in.Cards, filled.Clips, in.Starred...); err != nil {
		s.logger.ErrorContext(ctx, "a Venus film's timeline failed its structural check", "job", run.id, "project", run.venusProjectID, "error", err)
		return nil, failVenusAs(VenusStepGenerate, VenusBusy, "结构自检不通过：%v", err)
	}
	// The candidates (决策 5): what the photo library finds is asked for
	// here, outside any write transaction.
	found, err := s.venusFound(ctx, run, in)
	if err != nil {
		return nil, err
	}
	candidates := domain.NewVenusCandidates(in, filled.Shots, found)
	kept := make([][]domain.VenusShot, len(filled.Shots))
	// A part filled at a time, its shots and candidates, each in a write of
	// its own.
	done, offered := 0, 0
	for _, part := range in.Music.Parts {
		for range part.Slots {
			if done < len(kept) {
				kept[done] = candidates.For(done)
				if len(kept[done]) >= domain.VenusCandidatesOffered {
					offered++
				}
			}
			done++
		}
		if err := s.db.SetVenusFilled(ctx, run.venusProjectID, done, total); err != nil {
			return nil, err
		}
	}
	// 候选 ≥6 张的卡位 ≥95% (PRD 3.0) is measured over these.
	s.logger.InfoContext(ctx, "a Venus film's candidates", "job", run.id, "project", run.venusProjectID,
		"slots", total, "slotsWithSix", offered, "searched", len(found.Searched) > 0, "vectors", len(found.Means) > 0)
	// The parts' names and {标签}, once (G6).
	labels, tag := s.venusNames(ctx, run, in, filled.Shots)
	film := domain.VenusTimelineWith(in.Music, filled.Shots, kept, labels...)
	film.Summarize(in.Summaries)
	if len(found.Means) > 0 {
		film.Refinement = map[int][]string{}
		for _, shot := range film.Shots {
			if order := film.RefinementOrder(film.RefinementShots(shot.Slot), found.Means); len(order) > 0 {
				film.Refinement[shot.Slot] = order
			}
		}
	}
	timeline, err := json.Marshal(film)
	if err != nil {
		return nil, err
	}
	result := venusArranged{Slots: total, FewAssets: filled.FewAssets, StarredLeftOut: filled.StarredLeftOut}
	encoded, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	finished := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		// As the first release's save: a job cancelled, or a project gone or
		// no longer generating, keeps nothing.
		_, cancelled, _, err := tx.RunningJob(ctx, run.id)
		if errors.Is(err, db.ErrNotFound) || err == nil && cancelled {
			return nil
		}
		if err != nil {
			return err
		}
		now := s.now()
		if ok, err := tx.FinishVenus(ctx, run.venusProjectID, string(timeline), filled.FewAssets, filled.StarredLeftOut, now); err != nil || !ok {
			return err
		}
		if err := tx.SetVenusTag(ctx, run.venusProjectID, tag); err != nil {
			return err
		}
		if err := tx.FinishStep(ctx, run.id, StepArrange, string(encoded), now); err != nil {
			return err
		}
		if err := tx.FinishJob(ctx, run.id, now); err != nil {
			return err
		}
		row, err := tx.VenusProjectByID(ctx, run.venusProjectID)
		if err != nil {
			return err
		}
		candidateCount := 0
		for _, choices := range kept {
			candidateCount += len(choices)
		}
		fields := workflowFields{"slots": total, "meanCandidates": float64(candidateCount) / float64(max(1, total))}
		if err := s.recordGenerationEnd(ctx, tx, row, "generate.done", fields); err != nil {
			return err
		}
		finished = true
		// Made, it leaves its place to the project queued longest.
		return s.startQueuedVenus(ctx, tx)
	})
	if err != nil {
		return nil, err
	}
	if !finished {
		return nil, errCancelled
	}
	s.syncMarkers(ctx)
	s.wakeJobs()
	return result, nil
}
