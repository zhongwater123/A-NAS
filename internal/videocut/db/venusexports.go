package db

import (
	"context"
	"errors"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of a Venus film's export (#886,
// docs/architecture/venus-cut.md, 决策 6). The NAS renders one export at a
// time, whoever's it is (docs/specs/venus.md#排队): the projects exporting
// wait in the order they were asked for, and the one rendering has
// export_started_at. None of them changes a project's updated_at: the
// server's progress is not the member's change; asking for the export is,
// and app keeps that with the project.

// RequestVenusExport notes that project id's export was asked for at at:
// it waits its turn, none of it rendered, and the last one's failure is
// told no more; how many failed in a row stays, for the next failure.
func (tx *Tx) RequestVenusExport(ctx context.Context, id string, at time.Time) error {
	_, err := tx.tx.ExecContext(ctx, `UPDATE venus_projects SET export_requested_at = ?, export_started_at = NULL, export_done = 0,
		export_total = 0, export_failure_reason = '', export_failed_at = NULL WHERE id = ?`, sqlitedb.FormatTime(at), id)
	return err
}

// NextVenusExport is the project whose export is due: the one rendering,
// else the one asked for first; ErrNotFound when none is exporting.
func (c *conn) NextVenusExport(ctx context.Context) (string, error) {
	var id string
	err := queryRow(ctx, c.q, `SELECT id FROM venus_projects WHERE state = 'exporting'
		ORDER BY export_started_at IS NULL, IFNULL(export_requested_at, updated_at), id LIMIT 1`).Scan(&id)
	return id, err
}

// VenusExportRendering reports whether a project other than except has its
// export rendering: one waiting for it is queued (排队中).
func (c *conn) VenusExportRendering(ctx context.Context, except string) (bool, error) {
	var found bool
	err := queryRow(ctx, c.q, "SELECT EXISTS(SELECT 1 FROM venus_projects WHERE id <> ? AND state = 'exporting' AND export_started_at IS NOT NULL)",
		except).Scan(&found)
	return found, err
}

// StartVenusExport notes that project id's export starts rendering its
// total shots at at; false when it is no longer exporting.
func (c *conn) StartVenusExport(ctx context.Context, id string, total int, at time.Time) (bool, error) {
	result, err := c.q.ExecContext(ctx, `UPDATE venus_projects SET export_started_at = ?, export_done = 0, export_total = ?
		WHERE id = ? AND state = 'exporting'`, sqlitedb.FormatTime(at), total, id)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed > 0, err
}

// SetVenusExportDone notes that done of project id's shots are rendered;
// false when it is no longer exporting, as when it was deleted.
func (c *conn) SetVenusExportDone(ctx context.Context, id string, done int) (bool, error) {
	result, err := c.q.ExecContext(ctx, "UPDATE venus_projects SET export_done = ? WHERE id = ? AND state = 'exporting'", done, id)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed > 0, err
}

// RestartVenusExports puts every export back to wait its turn, none of it
// rendered, as the service starts: what was rendering stopped with it.
func (c *conn) RestartVenusExports(ctx context.Context) error {
	_, err := c.q.ExecContext(ctx, `UPDATE venus_projects SET export_started_at = NULL, export_done = 0, export_total = 0
		WHERE state = 'exporting' AND (export_started_at IS NOT NULL OR export_done <> 0 OR export_total <> 0)`)
	return err
}

// FinishVenusExport makes exporting project id exported at at, with a film
// of size bytes lasting duration seconds that render made: the export's
// failures in a row are over. False when it was not exporting.
func (tx *Tx) FinishVenusExport(ctx context.Context, id string, size int64, duration float64, render string, at time.Time) (bool, error) {
	result, err := tx.tx.ExecContext(ctx, `UPDATE venus_projects SET state = 'exported', exported_at = ?, film_size = ?, film_duration = ?,
		film_render = ?, export_requested_at = NULL, export_started_at = NULL, export_done = 0, export_total = 0,
		export_failure_reason = '', export_failed_at = NULL, export_failures = 0
		WHERE id = ? AND state = 'exporting'`, sqlitedb.FormatTime(at), size, duration, render, id)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed > 0, err
}

// FailVenusExport makes exporting project id ready again, its export failed
// at at as reason (VideoCutExportFailure), and says how many failed in a
// row before it; failed false when it was not exporting. The film of the
// export before stays (M9-1: the new one would have taken its place).
func (tx *Tx) FailVenusExport(ctx context.Context, id, reason string, at time.Time) (retries int, failed bool, err error) {
	err = queryRow(ctx, tx.tx, `UPDATE venus_projects SET state = 'ready', export_failure_reason = ?, export_failed_at = ?,
		export_failures = export_failures + 1, export_requested_at = NULL, export_started_at = NULL, export_done = 0, export_total = 0
		WHERE id = ? AND state = 'exporting' RETURNING export_failures - 1`, reason, sqlitedb.FormatTime(at), id).Scan(&retries)
	if errors.Is(err, ErrNotFound) {
		return 0, false, nil
	}
	return retries, err == nil, err
}
