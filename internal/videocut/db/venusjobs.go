package db

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of Venus's generating (#852,
// docs/architecture/venus-generate.md): a project's job, the snapshot it is
// built from, its end as the project's failure, and the sweep's filling in
// of old videos' content (J1). None of them changes a project's updated_at:
// the server's progress is not the member's change (决策 1).

// VenusSnapshotFile is a selected video given to a project, as a job's
// snapshot takes it.
type VenusSnapshotFile struct {
	FileID, AssetID, ObjectID, Analysis string
	Starred                             bool
}

// VenusSnapshot are the videos given to projectID's selected files, in the
// list's order.
func (tx *Tx) VenusSnapshot(ctx context.Context, projectID string) ([]VenusSnapshotFile, error) {
	rows, err := tx.tx.QueryContext(ctx, `SELECT id, asset_id, object_id, analysis, starred FROM venus_files
		WHERE project_id = ? AND selected AND NOT read_failed AND asset_id <> '' ORDER BY position`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VenusSnapshotFile
	for rows.Next() {
		var file VenusSnapshotFile
		if err := rows.Scan(&file.FileID, &file.AssetID, &file.ObjectID, &file.Analysis, &file.Starred); err != nil {
			return nil, err
		}
		out = append(out, file)
	}
	return out, rows.Err()
}

// LatestVenusJob is projectID's job made last and its state; ErrNotFound
// when it has none.
func (c *conn) LatestVenusJob(ctx context.Context, projectID string) (jobID, state string, err error) {
	err = queryRow(ctx, c.q, "SELECT id, state FROM jobs WHERE venus_project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", projectID).
		Scan(&jobID, &state)
	return jobID, state, err
}

// VenusProjectJobIDs are the jobs of Venus project projectID not ended.
func (tx *Tx) VenusProjectJobIDs(ctx context.Context, projectID string) ([]string, error) {
	return column[string](ctx, tx.tx, "SELECT id FROM jobs WHERE venus_project_id = ? AND "+activeStateQuery, projectID)
}

// ReopenVenusJob puts failed jobID back in the queue, due and changed at at,
// its attempts and its wait for VNAS from none; false when it is not failed.
// Its steps stay, so those done with the same input are not done again.
func (tx *Tx) ReopenVenusJob(ctx context.Context, jobID string, at time.Time) (bool, error) {
	now := sqlitedb.FormatTime(at)
	result, err := tx.tx.ExecContext(ctx, `UPDATE jobs SET state = 'queued', attempts = 0, not_before = ?, updated_at = ?, finished_at = NULL,
		wait_reason = '', error_class = '', error = '', missing_json = NULL, plan_wanted = 0, vnas_waited = 0, vnas_since = NULL,
		photos_waited = 0, photos_since = NULL
		WHERE id = ? AND state = 'failed'`, now, now, jobID)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed > 0, err
}

// SetVenusJobSettings keeps settings, encoded, as failed jobID's: what it
// goes on with once it is reopened.
func (tx *Tx) SetVenusJobSettings(ctx context.Context, jobID, settings string) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE jobs SET settings_json = ? WHERE id = ? AND state = 'failed'", settings, jobID)
	return err
}

// VenusWait is how long a Venus job waited for one thing: seconds in waits
// that ended, and since when it waits now (nil when it does not).
type VenusWait struct {
	Waited float64
	Since  *time.Time
}

// VenusWaits are how long jobID waited for VNAS and for the photo library.
func (tx *Tx) VenusWaits(ctx context.Context, jobID string) (vnas, photos VenusWait, err error) {
	var vnasSince, photosSince sql.NullString
	err = queryRow(ctx, tx.tx, "SELECT vnas_waited, vnas_since, photos_waited, photos_since FROM jobs WHERE id = ?", jobID).
		Scan(&vnas.Waited, &vnasSince, &photos.Waited, &photosSince)
	vnas.Since, photos.Since = timeOrNil(vnasSince), timeOrNil(photosSince)
	return vnas, photos, err
}

// SetVenusWaits keeps how long jobID waited for VNAS and for the photo
// library.
func (tx *Tx) SetVenusWaits(ctx context.Context, jobID string, vnas, photos VenusWait) error {
	at := func(since *time.Time) any {
		if since == nil {
			return nil
		}
		return sqlitedb.FormatTime(*since)
	}
	_, err := tx.tx.ExecContext(ctx, "UPDATE jobs SET vnas_waited = ?, vnas_since = ?, photos_waited = ?, photos_since = ? WHERE id = ?",
		vnas.Waited, at(vnas.Since), photos.Waited, at(photos.Since), jobID)
	return err
}

// ShiftVenusWaits moves the waits Venus jobs have open to start at at, as
// the service starts: the time it was stopped was no waiting (round 2, N2).
func (tx *Tx) ShiftVenusWaits(ctx context.Context, at time.Time) error {
	now := sqlitedb.FormatTime(at)
	_, err := tx.tx.ExecContext(ctx, `UPDATE jobs SET vnas_since = CASE WHEN vnas_since IS NULL THEN NULL ELSE ? END,
		photos_since = CASE WHEN photos_since IS NULL THEN NULL ELSE ? END
		WHERE kind = 'venus' AND (vnas_since IS NOT NULL OR photos_since IS NOT NULL)`, now, now)
	return err
}

// JobError is jobID's last error, "" for none.
func (tx *Tx) JobError(ctx context.Context, jobID string) (string, error) {
	var message string
	err := queryRow(ctx, tx.tx, "SELECT error FROM jobs WHERE id = ?", jobID).Scan(&message)
	return message, err
}

// FailVenus fails Venus project id, while it generates, as step and reason
// (VideoCutFailure), and says how often it was tried again before; failed
// false when it was not generating.
func (tx *Tx) FailVenus(ctx context.Context, id, step, reason string) (retries int, failed bool, err error) {
	err = queryRow(ctx, tx.tx, `UPDATE venus_projects SET state = 'failed', failure_step = ?, failure_reason = ?, backfill_failing_since = NULL
		WHERE id = ? AND state = 'generating' RETURNING failure_retries`, step, reason, id).Scan(&retries)
	if errors.Is(err, ErrNotFound) {
		return 0, false, nil
	}
	return retries, err == nil, err
}

// DiscardFailedVenusJobs drops saved steps and rounds from inputs that the
// member changed in preparation.
func (tx *Tx) DiscardFailedVenusJobs(ctx context.Context, id string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM jobs WHERE venus_project_id = ? AND kind = 'venus' AND state = 'failed'", id)
	return err
}

// ResetVenusGeneration clears the previous failure and estimate. Retrying
// the same inputs counts as another attempt, changed inputs start afresh.
func (tx *Tx) ResetVenusGeneration(ctx context.Context, id string, retried bool) error {
	_, err := tx.tx.ExecContext(ctx, `UPDATE venus_projects SET failure_retries = CASE WHEN ? THEN failure_retries + 1 ELSE 0 END,
		failure_step = '', failure_reason = '', backfill_failing_since = NULL, resumed_at = NULL,
		filled_slots = NULL, total_slots = NULL, estimate_seconds = NULL, estimate_at = NULL, estimate_first = NULL, estimate_started_at = NULL
		WHERE id = ?`, retried, id)
	return err
}

// VenusGeneratingWithoutJob are the projects generating without a job that
// has not ended: from before jobs were built, or whose old videos' content
// was filled in since (J1).
func (c *conn) VenusGeneratingWithoutJob(ctx context.Context) ([]string, error) {
	return column[string](ctx, c.q, `SELECT id FROM venus_projects p WHERE state = 'generating'
		AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.venus_project_id = p.id AND j.`+activeStateQuery+`) ORDER BY id`)
}

// VenusObjectless is a video given to a project before its content was kept
// (J1), with its project's state and grant.
type VenusObjectless struct {
	ProjectID, State, GrantID, FileID, AssetID string
}

// VenusObjectless are the videos given to projects that may still generate
// (uploading, interrupted, queued, generating or failed) whose content is
// not kept and that are not skipped, project by project.
func (c *conn) VenusObjectless(ctx context.Context) ([]VenusObjectless, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT p.id, p.state, p.grant_id, f.id, f.asset_id
		FROM venus_files f JOIN venus_projects p ON p.id = f.project_id
		WHERE p.state IN ('uploading', 'upload_interrupted', 'queued', 'generating', 'failed') AND p.grant_id <> ''
			AND f.asset_id <> '' AND f.object_id = '' AND f.analysis <> 'skipped'
		ORDER BY p.id, f.position`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VenusObjectless
	for rows.Next() {
		var file VenusObjectless
		if err := rows.Scan(&file.ProjectID, &file.State, &file.GrantID, &file.FileID, &file.AssetID); err != nil {
			return nil, err
		}
		out = append(out, file)
	}
	return out, rows.Err()
}

// SetVenusObject keeps objectID as the content of projectID's file fileID,
// while none is kept.
func (c *conn) SetVenusObject(ctx context.Context, projectID, fileID, objectID string) error {
	_, err := c.q.ExecContext(ctx, "UPDATE venus_files SET object_id = ? WHERE project_id = ? AND id = ? AND object_id = ''", objectID, projectID, fileID)
	return err
}

// SkipVenusFile skips projectID's file fileID at at: its video can no longer
// be used.
func (tx *Tx) SkipVenusFile(ctx context.Context, projectID, fileID string, at time.Time) (bool, error) {
	result, err := tx.tx.ExecContext(ctx, "UPDATE venus_files SET analysis = 'skipped', analysed_at = ? WHERE project_id = ? AND id = ? AND analysis <> 'skipped'",
		sqlitedb.FormatTime(at), projectID, fileID)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

// SetVenusFilled keeps how many of total slots arranging Venus project id
// has filled, in a write of its own (决策 4, arrange's first part).
func (c *conn) SetVenusFilled(ctx context.Context, id string, filled, total int) error {
	_, err := c.q.ExecContext(ctx, "UPDATE venus_projects SET filled_slots = ?, total_slots = ? WHERE id = ?", filled, total, id)
	return err
}

// ClearVenusFillProgress keeps a restarted arrange from showing older counts
// until the new fill initializes its own slots.
func (tx *Tx) ClearVenusFillProgress(ctx context.Context, jobID string) error {
	_, err := tx.tx.ExecContext(ctx, `UPDATE venus_projects SET filled_slots = NULL, total_slots = NULL
		WHERE id = (SELECT venus_project_id FROM jobs WHERE id = ?)`, jobID)
	return err
}

// SetVenusTag keeps tag as Venus project id's {标签} (G6).
func (tx *Tx) SetVenusTag(ctx context.Context, id, tag string) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_projects SET tag = ? WHERE id = ?", tag, id)
	return err
}

// VenusMade is what a film just made tells its member.
type VenusMade struct {
	Shortened, FewGoodPictures bool
}

// FinishVenus makes generating Venus project id ready, with its timeline's
// first revision and what the film tells, at at; false when it was not
// generating.
func (tx *Tx) FinishVenus(ctx context.Context, id, timeline string, made VenusMade, at time.Time) (bool, error) {
	now := sqlitedb.FormatTime(at)
	result, err := tx.tx.ExecContext(ctx, `UPDATE venus_projects SET state = 'ready', few_assets = 0, starred_left_out = 0, shortened = ?, few_good_pictures = ?,
		failure_step = '', failure_reason = '' WHERE id = ? AND state = 'generating'`, made.Shortened, made.FewGoodPictures, id)
	if err != nil {
		return false, err
	}
	if changed, err := result.RowsAffected(); err != nil || changed == 0 {
		return false, err
	}
	_, err = tx.tx.ExecContext(ctx, `INSERT INTO venus_timelines(project_id, revision, timeline_json, created_at, updated_at) VALUES(?, 1, ?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET revision = 1, timeline_json = excluded.timeline_json, updated_at = excluded.updated_at`,
		id, timeline, now, now)
	return err == nil, err
}

// VenusTimeline is Venus project id's timeline as kept; ErrNotFound when it
// has none.
func (c *conn) VenusTimeline(ctx context.Context, id string) (string, error) {
	var timeline string
	err := queryRow(ctx, c.q, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", id).Scan(&timeline)
	return timeline, err
}

// NoteVenusBackfillFailing notes that the photo library could not be asked
// for Venus project id's old videos at at, unless it was noted before.
func (tx *Tx) NoteVenusBackfillFailing(ctx context.Context, id string, at time.Time) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_projects SET backfill_failing_since = IFNULL(backfill_failing_since, ?) WHERE id = ?",
		sqlitedb.FormatTime(at), id)
	return err
}

// ClearVenusBackfillFailing forgets that the photo library could not be
// asked for Venus project id's old videos: it answered.
func (c *conn) ClearVenusBackfillFailing(ctx context.Context, id string) error {
	_, err := c.q.ExecContext(ctx, "UPDATE venus_projects SET backfill_failing_since = NULL WHERE id = ? AND backfill_failing_since IS NOT NULL", id)
	return err
}
