package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus job's steps (docs/architecture/venus-generate.md, 决策 1): the
// analysis and the catalog as the first release has them, but skipping what
// the first release stopped for; the song, cut to the film's parts and
// slots (决策 2); the pictures' frames, the film picked from them
// (docs/specs/venus-pick-by-pictures.md), and the arranging.

// StepVenusSong is a Venus job's song step.
const StepVenusSong = "venus-song"

// venusSteps are a Venus job's steps, in order. The pick step waits for one
// round, in which the model scores the pictures the step before took the
// frames of, compares them, and picks the film (VenusTemplate).
func (s *Store) venusSteps() []step {
	return []step{
		{name: "analysis", key: s.venusAnalysisKey, do: s.analyse,
			load:     func(run *jobRun, b []byte) error { return json.Unmarshal(b, &run.analysis) },
			finished: s.recordVenusAnalysisSummary},
		{name: "catalog", key: func(_ context.Context, run *jobRun) (string, error) {
			return digest(run.keys["analysis"], catalogVersion, venusCatalogVersion), nil
		}, do: s.venusCatalog, load: func(run *jobRun, b []byte) error { return json.Unmarshal(b, &run.catalog) },
			// The windows are there: the tags, while the pictures are scored.
			then: s.tagVenusJob},
		{name: StepVenusSong, key: s.venusSongKey, do: s.venusSongStep,
			load: func(run *jobRun, b []byte) error { return json.Unmarshal(b, &run.venusSong) }},
		s.venusPicturesStep(),
		{name: StepOutline, plan: 1, key: func(_ context.Context, run *jobRun) (string, error) {
			return digest(run.keys["catalog"], run.settings.Ask, fmt.Sprint(run.settings.Chronological), venusMaterial(run).Aspect,
				run.keys[StepVenusSong], venusFilmPrompt), nil
		}, do: s.pickVenusFilm, load: func(run *jobRun, b []byte) error {
			run.picked, run.venusFilm = b, domain.VenusPickedFilm{}
			return json.Unmarshal(b, &run.venusFilm)
		}},
		{name: StepArrange, plan: 1, key: s.arrangeKey, do: s.arrange, load: func(*jobRun, []byte) error { return nil }},
	}
}

// tagVenusJob makes the tags of the run's project beside the job, unless they
// are made. A job waiting runs again every few seconds: those that failed are
// then left to rest, and the film page asks again anyway.
func (s *Store) tagVenusJob(run *jobRun, reused bool) {
	if _, made, err := s.keptTags(s.base, run.venusProjectID); err == nil && !made {
		s.tagVenus(run.owner, run.venusProjectID, !reused)
	}
}

// venusCatalogVersion: a Venus catalog keeps the starred videos' cards, and
// since v2 holds cards no one has described.
const venusCatalogVersion = "venus-catalog/v2"

// venusCatalog is the catalog with the cards of the starred videos kept,
// junk or not: a starred video goes into the film (P3, PRD M3-3). Those
// not analysed, gone or undecodable are not among the job's cards at all.
func (s *Store) venusCatalog(ctx context.Context, run *jobRun) (any, error) {
	var starred []string
	if run.settings.Venus != nil {
		starred = run.settings.Venus.Starred
	}
	return s.makeCatalogKeeping(ctx, run, func(card videocutcompute.CatalogCard) bool {
		return slices.Contains(starred, card.Video)
	})
}

// venusFiles are the analysis of a Venus job's project's videos as its list
// keeps them, by video: running while any file given it runs, else done
// while any is done, else skipped.
func (s *Store) venusFiles(ctx context.Context, job claimed) (map[string]string, error) {
	_, files, err := s.db.VenusProject(ctx, job.owner, job.venusProjectID)
	if err != nil {
		return nil, err
	}
	rank := map[string]int{venusAnalysisSkipped: 0, venusAnalysisDone: 1, venusAnalysisNone: 2, venusAnalysisRunning: 3}
	analysis := map[string]string{}
	for _, file := range files {
		if file.AssetID == "" {
			continue
		}
		if was, ok := analysis[file.AssetID]; !ok || rank[file.Analysis] > rank[was] {
			analysis[file.AssetID] = file.Analysis
		}
	}
	return analysis, nil
}

// skipVenusVideo skips every file of the job's project given assetID: the
// video can no longer be used (素材在相册被删、进回收站, 不停下等成员).
func (s *Store) skipVenusVideo(ctx context.Context, job claimed, assetID string) error {
	_, files, err := s.db.VenusProject(ctx, job.owner, job.venusProjectID)
	if err != nil {
		return err
	}
	for _, file := range files {
		if file.AssetID == assetID && file.Analysis != venusAnalysisSkipped {
			if err := s.recordSkippedVenusFile(ctx, job.venusProjectID, file.ID); err != nil {
				return err
			}
		}
	}
	return nil
}

// gone reports whether a job's video can no longer be used, as the lookup
// found it: not there, in the trash, of other content, or never named by
// its content (J1: an old video the photo library said was gone).
func gone(asset db.JobAsset, looked assetState, found bool) bool {
	return !found || !looked.Available || asset.ObjectID == "" || looked.ObjectID != asset.ObjectID
}

// checkVenusAssets looks up a Venus job's videos, before each step and
// every lifecycleCheck while one runs: one gone, in the trash or changed is
// skipped (决策 1). A video newly skipped stops the step and runs the job
// again at once, so its analysis key changes and the steps after it are
// made again without that video (#837 review). What is left the steps after
// it read; too little of it fails the project there.
func (s *Store) checkVenusAssets(ctx context.Context, job claimed) error {
	grantID, _, err := s.jobGrant(ctx, job.id)
	if err != nil {
		return err
	}
	assets, err := s.db.JobAssets(ctx, job.id)
	if err != nil {
		return err
	}
	analysis, err := s.venusFiles(ctx, job)
	if err != nil {
		return err
	}
	var ids []string
	for _, asset := range assets {
		if analysis[asset.AssetID] != venusAnalysisSkipped {
			ids = append(ids, asset.AssetID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	about, _, err := s.assetStates(ctx, grantID, ids)
	if err != nil {
		return venusPhotosError(err, ids)
	}
	skipped := false
	for _, asset := range assets {
		if !slices.Contains(ids, asset.AssetID) {
			continue
		}
		if found, ok := about[asset.AssetID]; gone(asset, found, ok) {
			if err := s.skipVenusVideo(ctx, job, asset.AssetID); err != nil {
				return err
			}
			skipped = true
		}
	}
	if skipped {
		// The steps done read the video skipped now: the run stops here
		// and the job runs again at once, its analysis key changed by the
		// skip, so that the plan and the film are made without it (#837
		// review, Codex P1). Not an attempt: nothing failed.
		return &stepWait{reason: WaitAnalysis, detail: "a video was skipped; the film is made again without it"}
	}
	return nil
}

// venusAnalysisKey reads the analysis of a Venus job's videos the list does
// not skip (决策 1, J2): the sweep moves each one's analysis on, so the step
// only waits while any still runs. A video gone, in the trash or changed is
// skipped; one whose analysis failed was skipped by the sweep, after asking
// once again. With nothing left the project fails: as a corrupt file when
// every video's analysis failed (P2), else as too few videos. A missing
// local model fails it as service_down. The analysis here is what the film
// is made from (pictureStages): descriptions waiting, failed or never coming
// for want of a text reader change nothing.
func (s *Store) venusAnalysisKey(ctx context.Context, run *jobRun) (string, error) {
	ids := make([]string, len(run.assets))
	for i, asset := range run.assets {
		ids[i] = asset.AssetID
	}
	states, about, err := s.assetStates(ctx, run.grantID, ids)
	if err != nil {
		return "", venusPhotosError(err, ids)
	}
	running, err := s.db.VenusProjectAnalysing(ctx, run.venusProjectID)
	if err != nil {
		return "", err
	}
	running = slices.DeleteFunc(running, func(file db.VenusAnalysingFile) bool { return !slices.Contains(ids, file.AssetID) })
	if err := s.finishKnownVenusAnalysis(ctx, running, states, about); err != nil {
		return "", err
	}
	analysis, err := s.venusFiles(ctx, run.claimed)
	if err != nil {
		return "", err
	}
	usable := map[string]bool{}
	var unasked []string
	failed, lost, pending := 0, 0, false
	for _, asset := range run.assets {
		found, ok := states[asset.AssetID]
		if gone(asset, found, ok) {
			lost++
			if analysis[asset.AssetID] != venusAnalysisSkipped {
				if err := s.skipVenusVideo(ctx, run.claimed, asset.AssetID); err != nil {
					return "", err
				}
			}
			continue
		}
		switch {

		case analysis[asset.AssetID] == venusAnalysisSkipped:
			// There, yet skipped: its analysis failed twice (J2).
			failed++
		case found.Unavailable:
			return "", failVenusAs(VenusStepGenerate, VenusServiceDown, "素材分析所需的本地模型不可用")
		case analysis[asset.AssetID] == venusAnalysisRunning:
			// The sweep says when it ends, asking again once if it fails.
			pending = true
		case found.Done:
			usable[asset.AssetID] = true
		case found.Failed:
			// Done once, failed since: as the sweep would after asking again.
			failed++
			if err := s.skipVenusVideo(ctx, run.claimed, asset.AssetID); err != nil {
				return "", err
			}
		default:
			// Done once and being made again, as for a new model.
			pending = true
			unasked = append(unasked, asset.AssetID)
		}
	}
	if len(unasked) > 0 {
		if err := s.analyzeAssets(ctx, run.grantID, unasked, false); err != nil {
			return "", venusPhotosError(err, unasked)
		}
	}
	if pending {
		return "", &stepWait{reason: WaitAnalysis, delay: waitPoll}
	}
	if venus := run.settings.Venus; venus != nil {
		for _, id := range venus.Starred {
			if !usable[id] {
				return "", failVenusAs(VenusStepAnalysis, VenusCorruptFile, "星标素材不可用，请补回素材或取消星标")
			}
		}
	}
	if len(usable) == 0 {
		if failed > 0 && lost == 0 {
			failure := failVenusAs(VenusStepAnalysis, VenusCorruptFile, "勾选的素材全部分析失败")
			failure.analysisMeasurements = s.venusAnalysisMeasurements(ctx, run.claimed, run.grantID)
			return "", failure
		}
		return "", failVenusAs(VenusStepGenerate, VenusTooFewAssets, "没有可用的素材")
	}
	result, err := s.readAnalyses(ctx, run, about, func(assetID string) bool { return usable[assetID] }, true)
	if _, ok := errors.AsType[*stepNeeds](err); ok {
		// Its content changed since the lookup: the next lookup skips it.
		return "", &stepWait{reason: WaitAnalysis, delay: waitPoll}
	}
	if err != nil {
		// The library not reached while reading the analysis waits, as above.
		return "", venusPhotosError(err, nil)
	}
	run.analysis = result
	run.analysisMeasurements = s.venusAnalysisMeasurements(ctx, run.claimed, run.grantID)
	return digestJSON(result), nil
}
