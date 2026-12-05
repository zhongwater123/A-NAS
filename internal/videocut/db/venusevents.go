package db

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The film page's events (#877): what the page sent, a batch at a time.

// VenusEvent is one event of a batch as it is kept: its data is the JSON
// object the page sent, checked already.
type VenusEvent struct {
	Name string
	At   time.Time
	Data string
}

// VenusEventRecord is a kept event as the CSV export reads it, with which of
// its work's exports it belongs to, 0 for none (EachVenusEvent).
type VenusEventRecord struct {
	Owner, Project, RequestKey string
	Position                   int
	VenusEvent
	Received     time.Time
	ExportNumber int
}

// VenusEventsKept reports whether owner's batch requestKey for project was
// kept already.
func (c *conn) VenusEventsKept(ctx context.Context, owner, project, requestKey string) (bool, error) {
	var kept bool
	err := queryRow(ctx, c.q, `SELECT EXISTS (SELECT 1 FROM venus_events
		WHERE owner_user_id = ? AND project_id = ? AND request_key = ?)`, owner, project, requestKey).Scan(&kept)
	return kept, err
}

// AddVenusEvent keeps event as the one at position of owner's batch
// requestKey for project, received at received.
func (tx *Tx) AddVenusEvent(ctx context.Context, owner, project, requestKey string, position int, event VenusEvent, received time.Time) error {
	_, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_events(owner_user_id, project_id, request_key, position, name, at,
		data_json, received_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
		owner, project, requestKey, position, event.Name, sqlitedb.FormatTime(event.At), event.Data,
		sqlitedb.FormatTime(received))
	return err
}

// DeleteVenusEvents forgets owner's events of project. A project's own go
// with it (the trigger of the step that made the table); the sample's are
// forgotten here.
func (tx *Tx) DeleteVenusEvents(ctx context.Context, owner, project string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_events WHERE owner_user_id = ? AND project_id = ?", owner, project)
	return err
}

// DeleteOwnerVenusEvents forgets every event of owner, the sample's too.
func (tx *Tx) DeleteOwnerVenusEvents(ctx context.Context, owner string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_events WHERE owner_user_id = ?", owner)
	return err
}

// VenusEventFields are the names of the fields the kept events' data has,
// in order.
func (c *conn) VenusEventFields(ctx context.Context) ([]string, error) {
	return column[string](ctx, c.q, `SELECT DISTINCT field.key FROM venus_events, json_each(venus_events.data_json) AS field
		ORDER BY field.key`)
}

// EachVenusEvent calls each with every kept event, a work's together, each
// work's in the order they happened, with which of the work's exports it
// belongs to, counted from every event kept now whatever order they arrived
// in (2026-12-02 决定 33): an event named exportStart is the number of the
// work's exportStart events, the sample's by member, that happened at or
// before it; another whose name begins with exportEvents takes the number of
// the last start at or before it; none before, or another event, 0.
func (c *conn) EachVenusEvent(ctx context.Context, exportStart, exportEvents string, each func(VenusEventRecord) error) error {
	rows, err := c.q.QueryContext(ctx, `SELECT owner_user_id, project_id, request_key, position, name, at, data_json,
		CASE WHEN substr(name, 1, length(?2)) = ?2 THEN
			SUM(name = ?1) OVER (PARTITION BY project_id, owner_user_id ORDER BY at RANGE UNBOUNDED PRECEDING)
		END, received_at
		FROM venus_events ORDER BY project_id, owner_user_id, at, received_at, request_key, position`, exportStart, exportEvents)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var record VenusEventRecord
		var at, received string
		var number sql.NullInt64
		if err := rows.Scan(&record.Owner, &record.Project, &record.RequestKey, &record.Position, &record.Name, &at,
			&record.Data, &number, &received); err != nil {
			return err
		}
		record.At, record.Received = timeOrZero(at), timeOrZero(received)
		record.ExportNumber = int(number.Int64) // NULL, or a SUM of 0, is none
		if err := each(record); err != nil {
			return err
		}
	}
	return rows.Err()
}

// OpenReadOnly opens the database in root to read, as the VideoCut service
// left it: it takes it to no other step, writes nothing and creates
// nothing, so that a command reads it while the service runs.
func OpenReadOnly(root string) (*DB, error) {
	path := filepath.Join(root, DatabaseName)
	database, err := sqlitedb.OpenReadOnly(path)
	if err != nil {
		return nil, err
	}
	// sql.Open does not touch the file: a missing one fails here, not later.
	if err := database.Ping(); err != nil {
		return nil, errors.Join(err, database.Close())
	}
	return &DB{q: database, db: database}, nil
}
