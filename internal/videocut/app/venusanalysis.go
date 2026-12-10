package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// Venus's analysis while uploading (docs/architecture/venus-generate.md, J2):
// each video's analysis starts as it is given (AddVenusAsset), and the sweep
// reads from the photo library where it stands and keeps that on the file,
// so that 分析 N/M moves before the last video arrives (PRD M5-1) and the
// job's analysis step only waits for the videos still running. A failed
// analysis is asked for once again; failing again, the video is skipped, as
// one gone from the library or put in its trash is (docs/specs/venus.md, 分析).

// Where a Venus video's analysis ended.
const (
	venusAnalysisDone    = "done"
	venusAnalysisSkipped = "skipped"
)

// advanceVenusAnalysis reads the analysis of every video still running in a
// project uploading, interrupted, queued or generating, project by project.
func (s *Store) advanceVenusAnalysis(ctx context.Context) error {
	files, err := s.db.VenusAnalysing(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for start := 0; start < len(files); {
		end := start + 1
		for end < len(files) && files[end].ProjectID == files[start].ProjectID {
			end++
		}
		if err := s.advanceProjectAnalysis(ctx, files[start:end]); err != nil {
			errs = append(errs, fmt.Errorf("project %s: %w", files[start].ProjectID, err))
		}
		start = end
	}
	return errors.Join(errs...)
}

// advanceProjectAnalysis reads the analysis of one project's running videos:
// done once every stage is, skipped once gone, in the trash, of another
// content, or failed after it was asked for again. A stage the photo library
// has not queued is asked for, as AddVenusAsset's own asking may have
// failed. One whose local model is missing stays running, as the job's
// analysis step fails the project for it (service_down); but one added on
// the film page, which no job waits on, is skipped, so that the page says it
// could not be analysed rather than analysing for ever (#905 review, the
// user's decision of 12-06).
func (s *Store) advanceProjectAnalysis(ctx context.Context, files []db.VenusAnalysingFile) error {
	grantID := files[0].GrantID
	ids := make([]string, len(files))
	for i, file := range files {
		ids[i] = file.AssetID
	}
	about, measured, err := s.assetStates(ctx, grantID, ids)
	if err != nil {
		return err
	}
	var again []db.VenusAnalysingFile
	var unasked []string
	for _, file := range files {
		asset, ok := about[file.AssetID]
		ending := ""
		switch {
		case !ok || !asset.Available || file.ObjectID != "" && asset.ObjectID != file.ObjectID:
			ending = venusAnalysisSkipped
		case asset.Done:
			ending = venusAnalysisDone
		case asset.Unavailable && file.AddedOnCut:
			ending = venusAnalysisSkipped
		case asset.Failed && file.Retried:
			ending = venusAnalysisSkipped
		case asset.Failed:
			again = append(again, file)
		case asset.Unasked:
			unasked = append(unasked, file.AssetID)
		}
		if ending == "" {
			continue
		}
		var metrics *photos.MontageAnalysisMetrics
		if ok && asset.Available && (file.ObjectID == "" || asset.ObjectID == file.ObjectID) {
			metrics = measured[file.AssetID].AnalysisMetrics
		}
		if err := s.endMeasuredVenusAnalysis(ctx, file, ending, metrics); err != nil {
			return err
		}
	}
	var errs []error
	if len(again) > 0 {
		retry := make([]string, len(again))
		for i, file := range again {
			retry[i] = file.AssetID
		}
		if err := s.analyzeAssets(ctx, grantID, retry, true); err != nil {
			errs = append(errs, err)
		} else {
			for _, file := range again {
				if err := s.db.MarkVenusAnalysisRetried(ctx, file.ProjectID, file.FileID); err != nil {
					errs = append(errs, err)
				}
			}
		}
	}
	if len(unasked) > 0 {
		errs = append(errs, s.analyzeAssets(ctx, grantID, unasked, false))
	}
	return errors.Join(errs...)
}

func (s *Store) endMeasuredVenusAnalysis(ctx context.Context, file db.VenusAnalysingFile, ending string, metrics *photos.MontageAnalysisMetrics) error {
	now := s.now()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		changed, err := tx.EndVenusAnalysis(ctx, file.ProjectID, file.FileID, ending, now)
		if err != nil || !changed {
			return err
		}
		return recordVenusAnalysisFile(ctx, tx, file.ProjectID, file.FileID, ending == venusAnalysisSkipped, file.Retried, now, metrics)
	})
}

func (s *Store) recordSkippedVenusFile(ctx context.Context, projectID, fileID string) error {
	now := s.now()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		changed, err := tx.SkipVenusFile(ctx, projectID, fileID, now)
		if err != nil || !changed {
			return err
		}
		return recordVenusAnalysisFile(ctx, tx, projectID, fileID, true, false, now, nil)
	})
}

func recordVenusAnalysisFile(ctx context.Context, tx *db.Tx, projectID, fileID string, skipped, retried bool, now time.Time, metrics *photos.MontageAnalysisMetrics) error {
	row, err := tx.VenusProjectByID(ctx, projectID)
	if err != nil {
		return err
	}
	_, files, err := tx.VenusProject(ctx, row.Owner, row.ID)
	if err != nil {
		return err
	}
	fields := workflowFields{"fileId": fileID, "skipped": skipped}
	if retried {
		fields["retried"] = true
	}
	for _, kept := range files {
		if kept.ID != fileID {
			continue
		}
		started := kept.AssetAdded
		previous, err := tx.LatestVenusFileAnalysis(ctx, row.ID, fileID)
		if err != nil {
			return err
		}
		if previous.After(started) {
			started = previous
		}
		if !started.IsZero() {
			fields["durationMs"] = max(0, now.Sub(started).Milliseconds())
		}
		if metrics != nil {
			fields["cards"], fields["skippedCards"] = metrics.Cards, metrics.SkippedCards
			if metrics.LastCall != nil {
				reused := !started.IsZero() && metrics.LastCall.Before(started)
				fields["reused"] = reused
				if !reused && measuredSince(metrics, started) {
					fields["apiCalls"], fields["apiRetries"], fields["apiMillis"] = metrics.DescriptionCalls, metrics.DescriptionRetries, metrics.DescriptionMillis
				}
			}
		}
		break
	}
	return writeWorkflowEvent(ctx, tx, row, "analysis.file", fields, now)
}

// Aggregate once for a generation attempt, including if its identity reuses
// a previous analysis step. Component timing is known only on new photos services.
func (s *Store) recordVenusAnalysisSummary(ctx context.Context, tx *db.Tx, run *jobRun, reusedStep bool) error {
	row, files, err := tx.VenusProject(ctx, run.owner, run.venusProjectID)
	if err != nil {
		return err
	}
	attempt, _, err := tx.LatestVenusEvent(ctx, row.ID, "generate.start")
	if err != nil {
		return err
	}
	if attempt == "" {
		attempt = run.id
	}
	key := "workflow-analysis:" + attempt
	kept, err := tx.VenusEventsKept(ctx, row.Owner, row.ID, key)
	if err != nil || kept {
		return err
	}
	now := s.now()
	_, previous, err := tx.LatestVenusEvent(ctx, row.ID, "analysis.done")
	if err != nil {
		return err
	}
	var earliest time.Time
	total, skipped, cards, apiKnown, calls, retries := 0, 0, 0, 0, 0, 0
	var apiMillis int64
	cardCounts := make(map[string]int, len(run.analysis.Videos))
	for _, video := range run.analysis.Videos {
		cardCounts[video.AssetID] = len(video.Cards)
	}
	measured := map[string]bool{}
	for _, file := range files {
		if !file.Selected || file.ReadFailed || file.AssetID == "" {
			continue
		}
		total++
		if file.Analysis == venusAnalysisSkipped {
			skipped++
		}
		if !file.AssetAdded.IsZero() && (earliest.IsZero() || file.AssetAdded.Before(earliest)) {
			earliest = file.AssetAdded
		}
		if measured[file.AssetID] {
			continue
		}
		measured[file.AssetID] = true
		metrics := run.venusAnalysisMetrics[file.AssetID]
		if metrics != nil {
			cards += metrics.Cards
			started := file.AssetAdded
			if previous.After(started) {
				started = previous
			}
			if !reusedStep && measuredSince(metrics, started) {
				apiKnown++
				calls += metrics.DescriptionCalls
				retries += metrics.DescriptionRetries
				apiMillis += metrics.DescriptionMillis
			}
		} else {
			cards += cardCounts[file.AssetID]
		}
	}
	fields := workflowFields{"files": total, "skippedFiles": skipped, "cards": cards, "reused": reusedStep, "apiMeasuredFiles": apiKnown}
	if previous.After(earliest) {
		earliest = previous
	}
	if !earliest.IsZero() && !reusedStep {
		fields["durationMs"] = max(0, now.Sub(earliest).Milliseconds())
	}
	if apiKnown > 0 {
		fields["apiCalls"], fields["apiRetries"], fields["apiMillis"] = calls, retries, apiMillis
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return tx.AddVenusEvent(ctx, row.Owner, row.ID, key, 0, db.VenusEvent{Name: "analysis.done", At: now, Data: string(encoded)}, now)
}

// A photo analysis can be reused in part. The caller only attributes a
// cumulative measurement if none of its calls predate this attempt.
func measuredSince(metrics *photos.MontageAnalysisMetrics, since time.Time) bool {
	return metrics.FirstCall != nil && (since.IsZero() || !metrics.FirstCall.Before(since))
}
