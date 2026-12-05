package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// How long a Venus project still takes (#852, G8,
// docs/architecture/venus-generate.md 决策 7): the sweep works it out every
// 30 seconds for the projects uploading or generating and keeps it on the
// project, so that reading a project, which the list does every 5 seconds
// from as many tabs, writes nothing. None of it changes updated_at.

// estimateVenus works out and keeps the estimate of each project on its
// way, and forgets those of projects no longer on it.
func (s *Store) estimateVenus(ctx context.Context) error {
	if err := s.db.ForgetVenusEstimates(ctx); err != nil {
		return err
	}
	ids, err := s.db.VenusEstimating(ctx)
	if err != nil || len(ids) == 0 {
		return err
	}
	localSteps, err := s.venusLocalSteps(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, id := range ids {
		if err := s.estimateOne(ctx, id, localSteps); err != nil && !errors.Is(err, db.ErrNotFound) {
			errs = append(errs, fmt.Errorf("estimating project %s: %w", id, err))
		}
	}
	return errors.Join(errs...)
}

func (s *Store) estimateOne(ctx context.Context, id string, localSteps map[string]float64) error {
	row, err := s.db.VenusProjectByID(ctx, id)
	if err != nil {
		return err
	}
	files, err := s.db.VenusEstimateFiles(ctx, id)
	if err != nil {
		return err
	}
	now := s.now()
	in := domain.VenusEstimateInput{State: domain.VenusState(row.State), Now: now, UploadStarted: row.UploadStarted,
		LocalSteps: localSteps, Done: map[string]bool{}}
	for _, f := range files {
		file := domain.VenusEstimateFile{Size: f.Size, Analysis: f.Analysis, Analysed: f.Analysed}
		if f.AssetID != "" {
			file.Added = f.AssetAdded
		}
		in.Files = append(in.Files, file)
	}
	if in.LocalAnalysis, err = s.venusLocalAnalysis(ctx, id); err != nil {
		return err
	}
	steps, err := s.db.VenusJobSteps(ctx, id)
	if err != nil {
		return err
	}
	for _, step := range steps {
		if step.Done {
			in.Done[step.Name] = true
		} else {
			// A step the job went on with, tried again, keeps when it first
			// started: it has run since the job went on (review round 1 M1).
			in.Running, in.RunningSince = step.Name, step.Started
			if row.Resumed != nil && row.Resumed.After(step.Started) {
				in.RunningSince = *row.Resumed
			}
		}
	}
	worked, ok := domain.VenusEstimate(in)
	if !ok {
		return nil
	}
	var kept *domain.VenusKeptEstimate
	if row.Estimate != nil {
		k := domain.VenusKeptEstimate(*row.Estimate)
		kept = &k
	}
	next, write := domain.VenusNextEstimate(kept, worked, now)
	if !write {
		return nil
	}
	return s.db.SetVenusEstimate(ctx, id, row.FailureRetries, db.VenusEstimateRow(next))
}

// venusLocalAnalysis is how long a video's analysis took on this NAS
// lately, in other projects: each project's analysis times as
// VenusAnalysisTimes counts them, averaged; 0 when none.
func (s *Store) venusLocalAnalysis(ctx context.Context, id string) (float64, error) {
	recent, err := s.db.VenusRecentAnalysis(ctx, id)
	if err != nil {
		return 0, err
	}
	byProject := map[string][]domain.VenusEstimateFile{}
	for _, r := range recent {
		added, err := time.Parse(time.RFC3339Nano, r[1])
		if err != nil {
			continue
		}
		analysed, err := time.Parse(time.RFC3339Nano, r[2])
		if err != nil {
			continue
		}
		byProject[r[0]] = append(byProject[r[0]], domain.VenusEstimateFile{Added: added, Analysis: "done", Analysed: analysed})
	}
	var times []float64
	for _, files := range byProject {
		times = append(times, domain.VenusAnalysisTimes(files)...)
	}
	return average(times), nil
}

// venusLocalSteps are how long each generating step of the latest Venus
// jobs done on this NAS took, averaged.
func (s *Store) venusLocalSteps(ctx context.Context) (map[string]float64, error) {
	steps, err := s.db.VenusRecentSteps(ctx)
	if err != nil {
		return nil, err
	}
	times := map[string][]float64{}
	for _, step := range steps {
		if took := step.Finished.Sub(step.Started).Seconds(); took >= 0 && !step.Started.IsZero() && !step.Finished.IsZero() {
			times[step.Name] = append(times[step.Name], took)
		}
	}
	out := map[string]float64{}
	for name, list := range times {
		out[name] = average(list)
	}
	return out, nil
}

func average(values []float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sum := 0.0
	for _, v := range values {
		sum += v
	}
	return sum / float64(len(values))
}
