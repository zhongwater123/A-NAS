package db

import (
	"context"
	"database/sql"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// What a Venus project's estimate reads and keeps (#852, G8,
// docs/architecture/venus-generate.md 决策 7). All of it is the server's
// own: none of it changes updated_at.

// venusRecent is how many of the latest measures the NAS's averages take.
const venusRecent = 50

// SetVenusUploadStarted keeps that Venus project id began uploading at at.
func (tx *Tx) SetVenusUploadStarted(ctx context.Context, id string, at time.Time) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_projects SET upload_started_at = ? WHERE id = ?", sqlitedb.FormatTime(at), id)
	return err
}

// SetVenusResumed keeps that Venus project id's failed job went on, tried
// again, at at.
func (tx *Tx) SetVenusResumed(ctx context.Context, id string, at time.Time) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_projects SET resumed_at = ? WHERE id = ?", sqlitedb.FormatTime(at), id)
	return err
}

// VenusEstimating are the projects an estimate is worked out for: those
// uploading or generating, by id.
func (c *conn) VenusEstimating(ctx context.Context) ([]string, error) {
	return column[string](ctx, c.q, "SELECT id FROM venus_projects WHERE state IN ('uploading', 'generating') ORDER BY id")
}

// VenusEstimateFiles are Venus project id's selected files as an estimate
// reads them: size, when given ("" before), analysis and when it ended.
func (c *conn) VenusEstimateFiles(ctx context.Context, id string) ([]VenusFileRow, error) {
	files, err := c.venusFiles(ctx, id)
	if err != nil {
		return nil, err
	}
	selected := files[:0]
	for _, f := range files {
		if f.Selected {
			selected = append(selected, f)
		}
	}
	return selected, nil
}

// VenusRecentAnalysis are the latest videos analysed on this NAS, in any
// Venus project but id: when each was given and when its analysis ended,
// the project's, latest first.
func (c *conn) VenusRecentAnalysis(ctx context.Context, id string) ([][3]string, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT project_id, asset_added_at, analysed_at FROM venus_files
		WHERE project_id <> ? AND analysis = 'done' AND asset_added_at <> '' AND analysed_at <> ''
		ORDER BY analysed_at DESC LIMIT ?`, id, venusRecent*4)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][3]string
	for rows.Next() {
		var r [3]string
		if err := rows.Scan(&r[0], &r[1], &r[2]); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// VenusStepTime is how long a step of a Venus job took, or has run.
type VenusStepTime struct {
	Name     string
	Done     bool
	Started  time.Time
	Finished time.Time
}

// VenusRecentSteps are the steps of the latest Venus jobs done on this NAS,
// but those of projects tried again: a step their job went on with kept when
// it first started, so its time holds the hours between failing and trying
// again (review round 1 M1). Those planned from words alone, with no
// pictures step, say nothing of how long a pick takes now.
func (c *conn) VenusRecentSteps(ctx context.Context) ([]VenusStepTime, error) {
	return c.venusSteps(ctx, `SELECT s.name, s.state, s.started_at, s.finished_at FROM steps s JOIN jobs j ON j.id = s.job_id
		JOIN venus_projects p ON p.id = j.venus_project_id
		WHERE j.kind = 'venus' AND j.state = 'done' AND s.state = 'done' AND s.finished_at IS NOT NULL AND p.failure_retries = 0
			AND EXISTS (SELECT 1 FROM steps w WHERE w.job_id = j.id AND w.name = 'venus-pictures')
		ORDER BY s.finished_at DESC LIMIT ?`, venusRecent*6)
}

// VenusJobSteps are the steps of Venus project id's job not ended.
func (c *conn) VenusJobSteps(ctx context.Context, id string) ([]VenusStepTime, error) {
	return c.venusSteps(ctx, `SELECT s.name, s.state, s.started_at, s.finished_at FROM steps s JOIN jobs j ON j.id = s.job_id
		WHERE j.venus_project_id = ? AND j.`+activeStateQuery, id)
}

func (c *conn) venusSteps(ctx context.Context, query string, args ...any) ([]VenusStepTime, error) {
	rows, err := c.q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VenusStepTime
	for rows.Next() {
		var step VenusStepTime
		var state, started string
		var finished sql.NullString
		if err := rows.Scan(&step.Name, &state, &started, &finished); err != nil {
			return nil, err
		}
		step.Done, step.Started = state == "done", timeOrZero(started)
		if finished.Valid {
			step.Finished = timeOrZero(finished.String)
		}
		out = append(out, step)
	}
	return out, rows.Err()
}

// SetVenusEstimate keeps estimate as Venus project id's, while it is still
// uploading or generating and on the same way as when it was worked out:
// tried again as many times (retries), a retry having dropped the estimate
// since (review round 1, 9).
func (c *conn) SetVenusEstimate(ctx context.Context, id string, retries int, estimate VenusEstimateRow) error {
	_, err := c.q.ExecContext(ctx, `UPDATE venus_projects SET estimate_seconds = ?, estimate_at = ?, estimate_first = ?, estimate_started_at = ?
		WHERE id = ? AND state IN ('uploading', 'generating') AND failure_retries = ?`,
		estimate.Seconds, sqlitedb.FormatTime(estimate.At), estimate.First, sqlitedb.FormatTime(estimate.Started), id, retries)
	return err
}

// ForgetVenusEstimates drops the estimates of projects no longer on their
// way (queued, interrupted, failed, made): one given again starts afresh
// (排队中不给估时；失败后重试从头重新估).
func (c *conn) ForgetVenusEstimates(ctx context.Context) error {
	_, err := c.q.ExecContext(ctx, `UPDATE venus_projects SET estimate_seconds = NULL, estimate_at = NULL, estimate_first = NULL, estimate_started_at = NULL
		WHERE state NOT IN ('uploading', 'generating') AND estimate_seconds IS NOT NULL`)
	return err
}
