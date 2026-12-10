package app

import (
	"context"
	"encoding/json"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Workflow events record committed server transitions, even when the member
// has closed the browser. They share the film page's event table and CSV.
type workflowFields map[string]any

func writeWorkflowEvent(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, name string, data workflowFields, now time.Time) error {
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return tx.AddVenusEvent(ctx, row.Owner, row.ID, newID("workflow"), 0, db.VenusEvent{Name: name, At: now, Data: string(encoded)}, now)
}

func (s *Store) recordSettingsChanges(ctx context.Context, tx *db.Tx, p *venusProject, before domain.VenusSettings) error {
	old, next := before, p.settings
	for _, change := range []struct{ field, old, next string }{
		{"aspect", old.Aspect, next.Aspect}, {"aspectMode", old.AspectMode, next.AspectMode},
		{"style", old.Style, next.Style}, {"songId", workflowSongID(old.Song), workflowSongID(next.Song)},
	} {
		if change.old != change.next {
			fields := workflowFields{"setting": change.field, "oldValue": change.old, "newValue": change.next, "finalValue": change.next}
			if err := writeWorkflowEvent(ctx, tx, p.row, "settings.change", fields, s.now()); err != nil {
				return err
			}
		}
	}
	if !sameOptionalDuration(old.FilmDuration, next.FilmDuration) {
		fields := workflowFields{"setting": "filmDuration", "oldValue": optionalDurationValue(old.FilmDuration),
			"newValue": optionalDurationValue(next.FilmDuration), "finalValue": optionalDurationValue(next.FilmDuration)}
		if err := writeWorkflowEvent(ctx, tx, p.row, "settings.change", fields, s.now()); err != nil {
			return err
		}
	}
	if old.StyleText != next.StyleText {
		// Free text might name people or places. Store presence, never text.
		fields := workflowFields{"setting": "customStylePresent", "oldValue": old.StyleText != "", "newValue": next.StyleText != "", "finalValue": next.StyleText != ""}
		return writeWorkflowEvent(ctx, tx, p.row, "settings.change", fields, s.now())
	}
	return nil
}

func sameOptionalDuration(old, next *float64) bool {
	return old == nil && next == nil || old != nil && next != nil && *old == *next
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
		selected, pending := 0, 0
		var expected int64
		for _, file := range project.files {
			if file.Selected && !file.ReadFailed {
				selected++
				if file.AssetID == "" {
					pending++
					expected += file.Size
				}
			}
		}
		fields := workflowFields{"files": selected, "pendingFiles": pending, "expectedBytes": expected,
			"alreadyAttachedFiles": selected - pending, "resumed": before == domain.VenusUploadInterrupted}
		if err := writeWorkflowEvent(ctx, tx, project.row, "upload.start", fields, s.now()); err != nil {
			return err
		}
	}
	if before == domain.VenusUploading && state == domain.VenusUploadInterrupted {
		return s.recordUploadInterruption(ctx, tx, project.row.ID, "interrupted")
	}
	if isVenusAnalysisState(state) && (before == domain.VenusUploading || before == domain.VenusUploadInterrupted || before == domain.VenusPending) {
		return s.recordUploadEnd(ctx, tx, project.row, project.files, "upload.done", "")
	}
	return nil
}

func isVenusAnalysisState(state domain.VenusState) bool {
	return state == domain.VenusQueued || state == domain.VenusGenerating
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
	selected, outstanding := 0, 0
	for _, file := range files {
		if file.Selected && !file.ReadFailed {
			selected++
			if file.AssetID == "" {
				outstanding++
			}
		}
	}
	fields := workflowFields{"files": selected, "failedFiles": outstanding, "transferredFiles": transferred,
		"reusedFiles": reused, "unknownTransferFiles": unknown, "bytes": bytes, "interruptions": interrupted}
	if reason != "" {
		fields["reason"], fields["interruptions"] = reason, interrupted+1
	}
	if !start.IsZero() {
		fields["durationMs"] = max(0, s.now().Sub(start).Milliseconds())
	}
	return writeWorkflowEvent(ctx, tx, row, name, fields, s.now())
}

func (s *Store) recordGenerationStart(ctx context.Context, tx *db.Tx, row db.VenusProjectRow, retry bool) error {
	var settings domain.VenusSettings
	if err := json.Unmarshal([]byte(row.Settings), &settings); err != nil {
		return err
	}
	fields := workflowFields{"aspect": settings.Aspect, "aspectMode": settings.AspectMode, "style": settings.Style,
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

type venusTransferGrant interface {
	LookupTransfer(ctx context.Context, grantID, assetID string, file photos.FileKey) (*photos.GrantedTransfer, error)
}

func (s *Store) venusUploadReceipt(ctx context.Context, grantID, assetID string, file db.VenusFileRow) *photos.GrantedTransfer {
	transfers, ok := s.grants.(venusTransferGrant)
	if !ok {
		return nil
	}
	value, err := transfers.LookupTransfer(ctx, grantID, assetID, photos.FileKey{
		Name: file.Name, Size: file.Size, ModifiedMS: file.ModifiedAt.UnixMilli(),
	})
	if err != nil {
		return nil
	}
	return value
}

func (s *Store) recordUploadFile(ctx context.Context, tx *db.Tx, project *venusProject, transfer *photos.GrantedTransfer) error {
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
