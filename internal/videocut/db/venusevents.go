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

// VenusEventCount is how many of owner's events for project are kept, read
// along the table's key.
func (c *conn) VenusEventCount(ctx context.Context, owner, project string) (int, error) {
	var count int
	err := queryRow(ctx, c.q, `SELECT COUNT(*) FROM venus_events WHERE owner_user_id = ? AND project_id = ?`,
		owner, project).Scan(&count)
	return count, err
}

// AddVenusEvent keeps event as the one at position of owner's batch
// requestKey for project, received at received.
func (tx *Tx) AddVenusEvent(ctx context.Context, owner, project, requestKey string, position int, event VenusEvent, received time.Time) error {
	_, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_events(owner_user_id, project_id, request_key, position, name, at,
		data_json, received_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_user_id, project_id, request_key, position) DO NOTHING`,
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
	if _, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_events WHERE owner_user_id = ?", owner); err != nil {
		return err
	}
	if _, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_import_drafts WHERE owner_user_id = ?", owner); err != nil {
		return err
	}
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_workflow_counters WHERE owner_user_id = ?", owner)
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
// belongs to, counted from the starts kept now whatever order they arrived
// in (2026-12-02 决定 33). An event whose name begins with exportEvents takes
// the number of the work's exportStart events at or before it, the sample's
// by member. Reused starts do not count (12-11); no counted start, or an
// event outside exportEvents, gives 0.
func (c *conn) EachVenusEvent(ctx context.Context, exportStart, exportEvents, exportReused string, each func(VenusEventRecord) error) error {
	rows, err := c.q.QueryContext(ctx, `SELECT owner_user_id, project_id, request_key, position, name, at, data_json,
		CASE WHEN substr(name, 1, length(?2)) = ?2 THEN
			SUM(CASE WHEN name = ?1 THEN json_type(data_json, '$.' || ?3) IS NOT 'true' END)
				OVER (PARTITION BY project_id, owner_user_id ORDER BY at RANGE UNBOUNDED PRECEDING)
		END, received_at
		FROM venus_events ORDER BY project_id, owner_user_id, at, received_at, request_key, position`, exportStart, exportEvents, exportReused)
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

// NextVenusProjectNumber counts committed creations, including works later deleted.
func (tx *Tx) NextVenusProjectNumber(ctx context.Context, owner string) (int, error) {
	var number int
	err := tx.tx.QueryRowContext(ctx, `INSERT INTO venus_workflow_counters(owner_user_id, creations) VALUES(?, 1)
        ON CONFLICT(owner_user_id) DO UPDATE SET creations = creations + 1 RETURNING creations`, owner).Scan(&number)
	return number, err
}

// LatestVenusEvent is the last committed workflow event of this name.
func (c *conn) LatestVenusEvent(ctx context.Context, project, name string) (string, time.Time, error) {
	var key, at string
	err := queryRow(ctx, c.q, `SELECT request_key, at FROM venus_events WHERE project_id = ? AND name = ?
        ORDER BY rowid DESC LIMIT 1`, project, name).Scan(&key, &at)
	if errors.Is(err, ErrNotFound) {
		return "", time.Time{}, nil
	}
	return key, timeOrZero(at), err
}

func (c *conn) CountVenusEventName(ctx context.Context, project, name string) (int, error) {
	var count int
	err := queryRow(ctx, c.q, "SELECT COUNT(*) FROM venus_events WHERE project_id = ? AND name = ?", project, name).Scan(&count)
	return count, err
}

func (c *conn) VenusTransferTotals(ctx context.Context, project, attempt string) (transferred, reused, unknown int, bytes int64, err error) {
	err = queryRow(ctx, c.q, `SELECT COUNT(*) FILTER (WHERE json_extract(data_json, '$.transferSource') = 'tus'),
        COUNT(*) FILTER (WHERE json_extract(data_json, '$.transferSource') = 'album'),
        COUNT(*) FILTER (WHERE json_extract(data_json, '$.transferSource') = 'unknown'),
        COALESCE(SUM(json_extract(data_json, '$.bytes')), 0)
        FROM venus_events WHERE project_id = ? AND name = 'upload.file'
            AND json_extract(data_json, '$.uploadAttempt') = ?`, project, attempt).Scan(&transferred, &reused, &unknown, &bytes)
	return
}

// VenusImportProject resolves submitted draft events, including late events
// after a work was removed. The caller verifies the resolved work still exists.
func (tx *Tx) VenusImportProject(ctx context.Context, owner, draft string) (string, error) {
	var project string
	err := queryRow(ctx, tx.tx, "SELECT project_id FROM venus_import_drafts WHERE owner_user_id = ? AND draft_id = ?", owner, draft).Scan(&project)
	if errors.Is(err, ErrNotFound) {
		return "", nil
	}
	return project, err
}

// AttachVenusImport moves the import's already recorded events without changing
// their browser occurrence time or idempotency key. The caller has checked, in
// tx, that the draft is not yet attached to a work.
func (tx *Tx) AttachVenusImport(ctx context.Context, owner, draft, project string) error {
	if _, err := tx.tx.ExecContext(ctx, "INSERT INTO venus_import_drafts(owner_user_id, draft_id, project_id) VALUES (?, ?, ?)", owner, draft, project); err != nil {
		return err
	}
	_, err := tx.tx.ExecContext(ctx, "UPDATE venus_events SET project_id = ? WHERE owner_user_id = ? AND project_id = ?", project, owner, draft)
	return err
}

// VenusDraftEventCount bounds an owner's telemetry for unmade works.
func (tx *Tx) VenusDraftEventCount(ctx context.Context, owner string) (int, error) {
	var count int
	err := queryRow(ctx, tx.tx, "SELECT COUNT(*) FROM venus_events WHERE owner_user_id = ? AND project_id LIKE 'import:%'", owner).Scan(&count)
	return count, err
}

// VenusAnalysisEvents reads the latest result for each file in one pass.
func (tx *Tx) VenusAnalysisEvents(ctx context.Context, project string) (map[string]VenusEvent, error) {
	rows, err := tx.tx.QueryContext(ctx, `SELECT json_extract(data_json, '$.fileId'), at, data_json
        FROM venus_events WHERE project_id = ? AND name = 'analysis.file' ORDER BY rowid`, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	results := map[string]VenusEvent{}
	for rows.Next() {
		var file, at string
		var event VenusEvent
		if err := rows.Scan(&file, &at, &event.Data); err != nil {
			return nil, err
		}
		event.At = timeOrZero(at)
		results[file] = event
	}
	return results, rows.Err()
}

// VenusUploadReceiptSeen prevents a file attached more than once from
// claiming the same original transfer twice.
func (tx *Tx) VenusUploadReceiptSeen(ctx context.Context, project, receipt string) (bool, error) {
	var found bool
	err := queryRow(ctx, tx.tx, `SELECT EXISTS (SELECT 1 FROM venus_events WHERE project_id = ? AND name = 'upload.file'
        AND json_extract(data_json, '$.receiptId') = ?)`, project, receipt).Scan(&found)
	return found, err
}

// FirstVenusUploadStart is when the work first asked to collect selected
// originals, including originals the album could already give it.
func (tx *Tx) FirstVenusUploadStart(ctx context.Context, project string) (time.Time, error) {
	var at string
	err := queryRow(ctx, tx.tx, `SELECT at FROM venus_events WHERE project_id = ? AND name = 'upload.start'
        AND json_extract(data_json, '$.pendingFiles') > 0 ORDER BY rowid LIMIT 1`, project).Scan(&at)
	if errors.Is(err, ErrNotFound) {
		return time.Time{}, nil
	}
	return timeOrZero(at), err
}
