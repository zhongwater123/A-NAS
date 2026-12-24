package db

import (
	"context"
	"database/sql"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of a Venus film's edits (#884): its timeline at its
// revision, with the step an undo and a redo go to.

// VenusTimelineRow is a Venus film's timeline as kept: the revision, which
// every edit is made on, the timeline, and the timelines an undo and a redo
// go back to ("" when there is none).
type VenusTimelineRow struct {
	Revision   int
	Timeline   string
	Undo, Redo string
}

// VenusTimelineRow is Venus project id's timeline with its undo and redo;
// ErrNotFound when it has none.
func (c *conn) VenusTimelineRow(ctx context.Context, id string) (VenusTimelineRow, error) {
	var row VenusTimelineRow
	var undo, redo sql.NullString
	err := queryRow(ctx, c.q, "SELECT revision, timeline_json, undo_json, redo_json FROM venus_timelines WHERE project_id = ?", id).
		Scan(&row.Revision, &row.Timeline, &undo, &redo)
	row.Undo, row.Redo = undo.String, redo.String
	return row, err
}

// VenusTimelineRevision checks the export precondition without loading
// the timeline or its undo and redo snapshots into the transaction.
func (tx *Tx) VenusTimelineRevision(ctx context.Context, id string) (int, error) {
	var revision int
	err := queryRow(ctx, tx.tx, "SELECT revision FROM venus_timelines WHERE project_id = ?", id).Scan(&revision)
	return revision, err
}

// AdvanceVenusTimeline takes Venus project id's timeline from revision base
// to row's, holding row's timeline, undo and redo ("" keeps none); false
// when it is no longer at base.
func (tx *Tx) AdvanceVenusTimeline(ctx context.Context, id string, base int, row VenusTimelineRow, at time.Time) (bool, error) {
	result, err := tx.tx.ExecContext(ctx, `UPDATE venus_timelines SET revision = ?, timeline_json = ?, undo_json = ?, redo_json = ?, updated_at = ?
		WHERE project_id = ? AND revision = ?`,
		row.Revision, row.Timeline, nullString(row.Undo), nullString(row.Redo), sqlitedb.FormatTime(at), id, base)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

// ForgetVenusFilm forgets the film Venus project id's last export made: its
// timeline changed, it is no longer the timeline's film, and the page offers
// no download until the next export (M9-1; the user's decision of 12-05).
// The file stays until that export replaces it or the project is deleted.
func (tx *Tx) ForgetVenusFilm(ctx context.Context, id string) error {
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_projects SET exported_at = NULL, film_size = NULL, film_duration = NULL, film_render = '' WHERE id = ?", id)
	return err
}

func nullString(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }
