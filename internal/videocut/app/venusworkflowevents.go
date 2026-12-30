package app

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Workflow events record committed server transitions, even when the member
// has closed the browser. They share the film page's event table and CSV.
type workflowFields map[string]any

func writeWorkflowEvent(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, name string, data workflowFields, now time.Time) error {
	return writeWorkflowEventKeyed(ctx, tx, row, newID("workflow"), name, data, now)
}

// writeWorkflowEventKeyed writes under a fixed key, so the same transition
// written twice is kept once.
func writeWorkflowEventKeyed(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, key, name string, data workflowFields, now time.Time) error {
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return tx.AddVenusEvent(ctx, row.Owner, row.ID, key, 0, db.VenusEvent{Name: name, At: now, Data: string(encoded)}, now)
}

func (s *Store) recordSettingsChanges(ctx context.Context, tx *db.Tx, p *venusProject, before domain.VenusSettings) error {
	old, next := before, p.settings
	for _, change := range []struct {
		field     string
		old, next any
	}{
		{"aspect", old.Aspect, next.Aspect}, {"aspectMode", old.AspectMode, next.AspectMode},
		{"style", old.Style, next.Style}, {"songId", workflowSongID(old.Song), workflowSongID(next.Song)},
		{"length", string(old.Length), string(next.Length)}, {"lengthMode", old.LengthMode, next.LengthMode},
		{"filmDuration", optionalDurationValue(old.FilmDuration), optionalDurationValue(next.FilmDuration)},
	} {
		if change.old != change.next {
			fields := workflowFields{"setting": change.field, "oldValue": change.old, "newValue": change.next, "finalValue": change.next}
			if err := writeWorkflowEvent(ctx, tx, p.row, "settings.change", fields, s.now()); err != nil {
				return err
			}
		}
	}
	if old.StyleText != next.StyleText {
		// Free text might name people or places. Store presence, never text.
		fields := workflowFields{"setting": "customStylePresent", "oldValue": old.StyleText != "", "newValue": next.StyleText != "", "finalValue": next.StyleText != ""}
		return writeWorkflowEvent(ctx, tx, p.row, "settings.change", fields, s.now())
	}
	return nil
}

func optionalDurationValue(value *float64) any {
	if value == nil {
		return ""
	}
	return *value
}

func workflowSongID(song *domain.VenusSong) string {
	if song == nil {
		return ""
	}
	return song.ID
}

func (s *Store) recordVenusCreation(ctx context.Context, tx *db.Tx, row db.VenusProjectRow) error {
	number, err := tx.NextVenusProjectNumber(ctx, row.Owner)
	if err != nil {
		return err
	}
	return writeWorkflowEvent(ctx, tx, row, "project.create", workflowFields{"projectNumber": number}, s.now())
}

func (s *Store) recordVenusUploadChange(ctx context.Context, tx *db.Tx, project *venusProject, before domain.VenusState) error {
	state := project.state()
	if state == before || before == "" {
		return nil
	}
	if state == domain.VenusUploading || (before == domain.VenusPending || before == domain.VenusUploadInterrupted) && isVenusAnalysisState(state) {
		selected, pending, expected := countSelectedFiles(project.files)
		fields := workflowFields{"files": selected, "pendingFiles": pending, "expectedBytes": expected,
			"alreadyAttachedFiles": selected - pending, "resumed": before == domain.VenusUploadInterrupted}
		key := newID("workflow")
		if state == domain.VenusUploading && project.row.UploadAttempt > 0 {
			key = fmt.Sprintf("workflow:upload.start:%s:%020d", project.row.ID, project.row.UploadAttempt)
		}
		if err := writeWorkflowEventKeyed(ctx, tx, project.row, key, "upload.start", fields, s.now()); err != nil {
			return err
		}
	}
	if before == domain.VenusUploading && state == domain.VenusUploadInterrupted {
		// This path is a file arriving after the attempt's report deadline.
		return s.recordUploadInterruption(ctx, tx, project.row.ID, "lease_expired")
	}
	if isVenusAnalysisState(state) && (before == domain.VenusUploading || before == domain.VenusUploadInterrupted || before == domain.VenusPending) {
		return s.recordUploadEnd(ctx, tx, project.row, project.files, "upload.done", "")
	}
	return nil
}

// countSelectedFiles counts the readable selected files, and those of them
// still without an asset, with their bytes.
func countSelectedFiles(files []db.VenusFileRow) (selected, pending int, pendingBytes int64) {
	for _, file := range files {
		if file.Selected && !file.ReadFailed {
			selected++
			if file.AssetID == "" {
				pending++
				pendingBytes += file.Size
			}
		}
	}
	return selected, pending, pendingBytes
}

func isVenusAnalysisState(state domain.VenusState) bool {
	return state == domain.VenusQueued || state == domain.VenusGenerating
}

func (s *Store) expireVenusUploads(ctx context.Context, tx *db.Tx, now time.Time) error {
	expired, stalled, err := s.reapVenusUploads(ctx, tx, now)
	if err != nil {
		return err
	}
	for _, id := range expired {
		if err := s.recordUploadInterruption(ctx, tx, id, "lease_expired"); err != nil {
			return err
		}
	}
	for _, id := range stalled {
		if err := s.recordUploadInterruption(ctx, tx, id, "stalled"); err != nil {
			return err
		}
	}
	return nil
}

// recordUploadInterruption also serves upload lease paths which change the
// database state directly. Call it once, in the successful transition's transaction.
func (s *Store) recordUploadInterruption(ctx context.Context, tx *db.Tx, projectID, reason string) error {
	row, err := tx.VenusProjectByID(ctx, projectID)
	if err != nil {
		return err
	}
	_, files, err := tx.VenusProject(ctx, row.Owner, projectID)
	if err != nil {
		return err
	}
	return s.recordUploadEnd(ctx, tx, row, files, "upload.fail", reason)
}

func (s *Store) recordUploadEnd(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, files []db.VenusFileRow, name, reason string) error {
	attempt, start, err := tx.LatestVenusEvent(ctx, row.ID, "upload.start")
	if err != nil {
		return err
	}
	transferred, reused, unknown, bytes, err := tx.VenusTransferTotals(ctx, row.ID, attempt)
	if err != nil {
		return err
	}
	interrupted, err := tx.CountVenusEventName(ctx, row.ID, "upload.fail")
	if err != nil {
		return err
	}
	selected, outstanding, _ := countSelectedFiles(files)
	fields := workflowFields{"files": selected, "failedFiles": outstanding, "transferredFiles": transferred,
		"reusedFiles": reused, "unknownTransferFiles": unknown, "bytes": bytes, "interruptions": interrupted}
	if reason != "" {
		fields["reason"], fields["interruptions"] = reason, interrupted+1
	}
	if !start.IsZero() {
		fields["durationMs"] = max(0, s.now().Sub(start).Milliseconds())
	}
	if name == "upload.fail" && row.UploadAttempt > 0 {
		key := fmt.Sprintf("workflow:upload.fail:%s:%020d", row.ID, row.UploadAttempt)
		return writeWorkflowEventKeyed(ctx, tx, row, key, name, fields, s.now())
	}
	return writeWorkflowEvent(ctx, tx, row, name, fields, s.now())
}

func (s *Store) recordGenerationStart(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, retry bool) error {
	var settings domain.VenusSettings
	if err := json.Unmarshal([]byte(row.Settings), &settings); err != nil {
		return err
	}
	_, files, err := tx.VenusProject(ctx, row.Owner, row.ID)
	if err != nil {
		return err
	}
	// The length asked for and the one recommended; the one cut is at
	// generate.done.
	fields := workflowFields{"length": string(settings.Length), "lengthMode": settings.LengthMode,
		"recommendedLength": string(venusRecommendedLength(files)), "aspect": settings.Aspect, "aspectMode": settings.AspectMode,
		// The style planned by, which a style kept from before it was closed is not.
		"style":              domain.VenusOpenStyle(settings.Style),
		"customStylePresent": settings.StyleText != "", "songId": workflowSongID(settings.Song), "retry": retry}
	if settings.FilmDuration != nil {
		fields["filmSeconds"] = *settings.FilmDuration
	}
	return writeWorkflowEvent(ctx, tx, row, "generate.start", fields, s.now())
}

func (s *Store) recordGenerationEnd(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, name string, fields workflowFields) error {
	_, start, err := tx.LatestVenusEvent(ctx, row.ID, "generate.start")
	if err != nil {
		return err
	}
	if !start.IsZero() {
		fields["durationMs"] = max(0, s.now().Sub(start).Milliseconds())
	}
	return writeWorkflowEvent(ctx, tx, row, name, fields, s.now())
}

func (s *Store) venusUploadReceipt(ctx context.Context, grantID, assetID string, file db.VenusFileRow) *photoTransferReceipt {
	transfers, ok := s.grants.(venusTransferGrant)
	if !ok {
		return nil
	}
	value, err := transfers.LookupTransfer(ctx, grantID, assetID, photoFileKey{
		Name: file.Name, Size: file.Size, ModifiedMS: file.ModifiedAt.UnixMilli(),
	})
	if err != nil {
		return nil
	}
	return value
}

func (s *Store) recordUploadFile(ctx context.Context, tx *db.Tx, project *venusProject, transfer *photoTransferReceipt) error {
	attempt, _, err := tx.LatestVenusEvent(ctx, project.row.ID, "upload.start")
	if err != nil {
		return err
	}
	fields := workflowFields{"transferSource": "unknown", "uploadAttempt": attempt}
	if transfer != nil {
		if transfer.Bytes != nil && transfer.ReceiptID != "" {
			seen, err := tx.VenusUploadReceiptSeen(ctx, project.row.ID, transfer.ReceiptID)
			if err != nil {
				return err
			}
			if seen {
				fields["transferSource"] = "album"
			} else {
				fields["transferSource"], fields["bytes"], fields["receiptId"] = "tus", *transfer.Bytes, transfer.ReceiptID
			}
		} else if transfer.CoverageFrom != nil && !transfer.ImportedAt.IsZero() {
			first, err := tx.FirstVenusUploadStart(ctx, project.row.ID)
			if err != nil {
				return err
			}
			if !first.IsZero() && !first.Before(*transfer.CoverageFrom) && transfer.ImportedAt.Before(first) {
				fields["transferSource"] = "album"
			}
		}
	}
	return writeWorkflowEvent(ctx, tx, project.row, "upload.file", fields, s.now())
}
