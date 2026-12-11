package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// StartVenusUpload assigns the next attempt within the transaction that
// acquires the NAS upload slot for the project.
func (tx *Tx) StartVenusUpload(ctx context.Context, id string) (int64, error) {
	var attempt int64
	err := queryRow(ctx, tx.tx, "UPDATE venus_projects SET upload_attempt = upload_attempt + 1 WHERE id = ? RETURNING upload_attempt",
		id).Scan(&attempt)
	return attempt, err
}

// ExpireVenusUploads releases expired upload slots without touching settings
// or uploaded files. It runs in the same write transaction as a new claim.
func (tx *Tx) ExpireVenusUploads(ctx context.Context, cutoff time.Time) ([]string, error) {
	return column[string](ctx, tx.tx, "UPDATE venus_projects SET state = 'upload_interrupted' WHERE state = 'uploading' AND reported_at <= ? RETURNING id",
		sqlitedb.FormatTime(cutoff))
}

// StallVenusUploads releases only the active attempts in candidates.
func (tx *Tx) StallVenusUploads(ctx context.Context, candidates map[string]int64) ([]string, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	attempts, err := json.Marshal(candidates)
	if err != nil {
		return nil, err
	}
	return column[string](ctx, tx.tx, `UPDATE venus_projects SET state = 'upload_interrupted'
		WHERE state = 'uploading' AND upload_attempt =
			(SELECT value FROM json_each(?) WHERE key = venus_projects.id) RETURNING id`, string(attempts))
}

// ReportVenusUpload acts only on the identified attempt before its deadline.
// The boolean reports whether this call interrupted it.
func (tx *Tx) ReportVenusUpload(ctx context.Context, owner, id string, attempt int64, leaving bool, at, cutoff time.Time) (bool, error) {
	stillCurrent := "WHERE id = ? AND owner_user_id = ? AND state = 'uploading' AND upload_attempt = ? AND reported_at > ?"
	before := sqlitedb.FormatTime(cutoff)
	var result sql.Result
	var err error
	if leaving {
		result, err = tx.tx.ExecContext(ctx, "UPDATE venus_projects SET state = 'upload_interrupted' "+stillCurrent, id, owner, attempt, before)
	} else {
		result, err = tx.tx.ExecContext(ctx, "UPDATE venus_projects SET reported_at = MAX(reported_at, ?) "+stillCurrent,
			sqlitedb.FormatTime(at), id, owner, attempt, before)
	}
	if err != nil {
		return false, err
	}
	if changed, err := result.RowsAffected(); err != nil {
		return false, err
	} else if changed != 0 {
		return leaving, nil
	}
	// A stale departure is harmless, but a heartbeat must confirm admission.
	var exists bool
	if err := queryRow(ctx, tx.tx, "SELECT EXISTS(SELECT 1 FROM venus_projects WHERE id = ? AND owner_user_id = ?)",
		id, owner).Scan(&exists); err != nil {
		return false, err
	}
	if !exists {
		return false, ErrNotFound
	}
	if !leaving {
		return false, domain.ErrVenusUploadInactive
	}
	return false, nil
}
