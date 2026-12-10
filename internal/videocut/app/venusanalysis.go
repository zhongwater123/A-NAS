package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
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
			metrics = s.venusFileMeasurements(ctx, file, measured[file.AssetID].AnalysisMetrics)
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

type venusMeasuredGrant interface {
	LookupMeasured(ctx context.Context, grantID, assetID string, since time.Time) ([]photos.GrantedAsset, error)
}

func (s *Store) venusFileMeasurements(ctx context.Context, file db.VenusAnalysingFile, fallback *photos.MontageAnalysisMetrics) *photos.MontageAnalysisMetrics {
	measured, ok := s.grants.(venusMeasuredGrant)
	if !ok || file.Started.IsZero() {
		return fallback
	}
	found, err := measured.LookupMeasured(ctx, file.GrantID, file.AssetID, file.Started)
	if err != nil || len(found) != 1 || found[0].Status != photos.GrantAvailable || found[0].ObjectID != file.ObjectID {
		return fallback
	}
	if metrics := found[0].AnalysisMetrics; metrics != nil && metrics.MeasuredSince != nil && metrics.MeasuredSince.Equal(file.Started) {
		return metrics
	}
	return fallback
}

func (s *Store) endMeasuredVenusAnalysis(ctx context.Context, file db.VenusAnalysingFile, ending string, metrics *photos.MontageAnalysisMetrics) error {
	now := s.now()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		changed, err := tx.EndVenusAnalysis(ctx, file.ProjectID, file.FileID, ending, file.Started, now)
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
		started := venusAnalysisStart(kept)
		if !started.IsZero() {
			fields["durationMs"] = max(0, now.Sub(started).Milliseconds())
		}
		if metrics != nil {
			fields["cards"], fields["skippedCards"] = metrics.Cards, metrics.SkippedCards
			if metrics.MeasuredSince != nil && metrics.MeasuredSince.Equal(started) {
				if metrics.DescriptionCalls > 0 {
					fields["apiCalls"], fields["apiRetries"], fields["apiMillis"] = metrics.DescriptionCalls, metrics.DescriptionRetries, metrics.DescriptionMillis
				} else if metrics.LastCall != nil {
					fields["reused"] = true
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
	results, err := tx.VenusAnalysisEvents(ctx, row.ID)
	if err != nil {
		return err
	}
	var earliest time.Time
	total, skipped := 0, 0
	type counts struct {
		Cards      *int  `json:"cards"`
		APICalls   int   `json:"apiCalls"`
		APIRetries int   `json:"apiRetries"`
		APIMillis  int64 `json:"apiMillis"`
	}
	type measured struct {
		started time.Time
		counts
	}
	objects := map[string]measured{}
	fallback := map[string][]videocutcompute.CatalogCard{}
	for _, video := range run.analysis.Videos {
		fallback[video.AssetID] = video.Cards
	}
	for _, file := range files {
		if !file.Selected || file.ReadFailed || file.AssetID == "" {
			continue
		}
		total++
		if file.Analysis == venusAnalysisSkipped {
			skipped++
		}
		started := venusAnalysisStart(file)
		if !started.IsZero() && (previous.IsZero() || started.After(previous)) && (earliest.IsZero() || started.Before(earliest)) {
			earliest = started
		}
		identity := file.ObjectID
		if identity == "" {
			identity = file.AssetID
		}
		current := measured{started: started}
		if candidates, ok := fallback[file.AssetID]; ok {
			count := len(candidates)
			current.Cards = &count
		}
		if event := results[file.ID]; !event.At.IsZero() {
			var got counts
			if err := json.Unmarshal([]byte(event.Data), &got); err != nil {
				return err
			}
			if got.Cards != nil {
				current.Cards = got.Cards
			}
			if (previous.IsZero() || event.At.After(previous)) && !event.At.Before(started) {
				current.APICalls, current.APIRetries, current.APIMillis = got.APICalls, got.APIRetries, got.APIMillis
			}
		}
		seen, ok := objects[identity]
		if !ok || (seen.Cards == nil && current.Cards != nil) ||
			current.APICalls > 0 && (seen.APICalls == 0 || current.started.Before(seen.started)) {
			objects[identity] = current
		}
	}
	cards, apiKnown, calls, retries := 0, 0, 0, 0
	var apiMillis int64
	for _, object := range objects {
		if object.Cards != nil {
			cards += *object.Cards
		}
		if object.APICalls == 0 {
			continue
		}
		apiKnown++
		calls += object.APICalls
		retries += object.APIRetries
		apiMillis += object.APIMillis
	}
	reused := reusedStep && calls == 0
	fields := workflowFields{"files": total, "skippedFiles": skipped, "cards": cards, "reused": reused, "apiMeasuredFiles": apiKnown}
	if !earliest.IsZero() && !reused {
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

func venusAnalysisStart(file db.VenusFileRow) time.Time {
	if !file.AnalysisStarted.IsZero() {
		return file.AnalysisStarted
	}
	return file.AssetAdded
}
