package transfers

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// store keeps every user's transfers in transfers.db on the system disk.
// Running transfers are written when their state changes and every few
// seconds while bytes move, so a restart finds them with recent progress.
type store struct {
	db *sql.DB
}

func openStore(path string) (*store, error) {
	db, err := sqlitedb.Open(path, sqlitedb.Options{})
	if err != nil {
		return nil, err
	}
	if err := sqlitedb.Migrate(context.Background(), db, databaseSchema); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &store{db: db}, nil
}

func (s *store) close() error { return s.db.Close() }

const (
	transferIdentity = `id, direction, kind, name, location, `
	transferStatus   = `, total_bytes, transferred_bytes, state, error_code, error_message, batch, relative_path,
last_modified, entry_id, saved_name, replaced, skipped, created_at, updated_at, finished_at,
download_mtime, prior_download_mtime`
	transferColumns = transferIdentity + `entries` + transferStatus
	// The polling response never uses the archive's selected entry IDs.
	// Keep the column position for scanTransfer without loading the payload.
	transferListColumns = transferIdentity + `NULL AS entries` + transferStatus
)

func (s *store) save(ctx context.Context, ownerID string, t Transfer) error {
	return saveTransfer(ctx, s.db, ownerID, t)
}

func saveTransfer(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, ownerID string, t Transfer) error {
	location, err := json.Marshal(t.Location)
	if err != nil {
		return err
	}
	entries, err := json.Marshal(t.entries)
	if err != nil {
		return err
	}
	var code, message, finished string
	if t.Error != nil {
		code, message = t.Error.Code, t.Error.Message
	}
	if t.FinishedAt != nil {
		finished = formatTime(*t.FinishedAt)
	}
	_, err = db.ExecContext(ctx, `
INSERT INTO transfers(owner_id, `+transferColumns+`)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(id) DO UPDATE SET
name = excluded.name, location = excluded.location, entries = excluded.entries, total_bytes = excluded.total_bytes,
transferred_bytes = excluded.transferred_bytes, state = excluded.state, error_code = excluded.error_code,
error_message = excluded.error_message, entry_id = excluded.entry_id, saved_name = excluded.saved_name,
replaced = excluded.replaced, skipped = excluded.skipped, updated_at = excluded.updated_at, finished_at = excluded.finished_at,
download_mtime = excluded.download_mtime, prior_download_mtime = excluded.prior_download_mtime
WHERE owner_id = excluded.owner_id`,
		ownerID, t.ID, t.Direction, t.Kind, t.Name, string(location), string(entries), t.TotalBytes, t.TransferredBytes, t.State,
		code, message, t.Batch, t.RelativePath, t.LastModified, t.EntryID, t.SavedName, t.Replaced, t.Skipped,
		formatTime(t.CreatedAt), formatTime(t.UpdatedAt), finished, t.downloadMtime, t.priorDownloadMtime)
	return err
}

func (s *store) get(ctx context.Context, ownerID, id string) (Transfer, error) {
	return getTransfer(ctx, s.db, ownerID, id)
}

func getTransfer(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, ownerID, id string) (Transfer, error) {
	row := db.QueryRowContext(ctx, "SELECT "+transferColumns+" FROM transfers WHERE id = ? AND owner_id = ?", id, ownerID)
	t, err := scanTransfer(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Transfer{}, ErrNotFound
	}
	return t, err
}

// list returns the owner's unfinished transfers and the latest finished ones,
// newest first.
func (s *store) list(ctx context.Context, ownerID string, finishedLimit int) ([]Transfer, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT `+transferListColumns+` FROM transfers WHERE owner_id = ?1 AND finished_at = ''
UNION ALL
SELECT * FROM (SELECT `+transferListColumns+` FROM transfers WHERE owner_id = ?1 AND finished_at <> '' ORDER BY finished_at DESC LIMIT ?2)
ORDER BY created_at DESC`, ownerID, finishedLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var transfers []Transfer
	for rows.Next() {
		t, err := scanTransfer(rows)
		if err != nil {
			return nil, err
		}
		transfers = append(transfers, t)
	}
	return transfers, rows.Err()
}

func (s *store) delete(ctx context.Context, ownerID, id string) error {
	result, err := s.db.ExecContext(ctx, "DELETE FROM transfers WHERE id = ? AND owner_id = ? AND finished_at <> ''", id, ownerID)
	if err != nil {
		return err
	}
	if count, _ := result.RowsAffected(); count == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *store) clearFinished(ctx context.Context, ownerID string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM transfers WHERE owner_id = ? AND finished_at <> ''", ownerID)
	return err
}

// markFinalizing fences automatic replay across a crash between committing
// the file and saving the receipt. The terminal save replaces this marker.
func (s *store) markFinalizing(ctx context.Context, ownerID, id string) error {
	r, err := s.db.ExecContext(ctx, `UPDATE transfers SET error_code = 'upload_receipt_pending'
WHERE owner_id = ? AND id = ? AND direction = 'upload' AND finished_at = ''`, ownerID, id)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrNotFound
	}
	return nil
}

// recover distinguishes lost temporary bytes from an uncertain final save.
func (s *store) recover(ctx context.Context, now time.Time) error {
	at := formatTime(now)
	if _, err := s.db.ExecContext(ctx, `
UPDATE transfers SET state = 'failed',
error_code = CASE WHEN error_code = 'upload_receipt_pending' THEN 'upload_result_unknown' ELSE 'service_restarted' END,
error_message = CASE WHEN error_code = 'upload_receipt_pending' THEN 'check the destination after the restart'
    ELSE 'the service restarted during the upload' END,
updated_at = ?1, finished_at = ?1 WHERE direction = 'upload' AND finished_at = ''`, at); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `
UPDATE transfers SET state = 'failed', error_code = 'interrupted', error_message = 'the connection dropped during the transfer',
updated_at = ?1, finished_at = ?1 WHERE direction = 'download' AND state IN ('running', 'interrupted')`, at)
	return err
}

// failStaleDownloads ends downloads that no browser requested in time, for
// example because a pop-up blocker stopped the link, and downloads that a
// range request left part-way for too long.
func (s *store) failStaleDownloads(ctx context.Context, unstarted, partial, now time.Time) error {
	at := formatTime(now)
	if _, err := s.db.ExecContext(ctx, `
UPDATE transfers SET state = 'failed', error_code = 'not_started', error_message = 'the browser did not start the download',
updated_at = ?1, finished_at = ?1 WHERE direction = 'download' AND state = 'pending' AND created_at < ?2`, at, formatTime(unstarted)); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `
UPDATE transfers SET state = 'failed', error_code = 'interrupted', error_message = 'the connection dropped during the transfer',
updated_at = ?1, finished_at = ?1 WHERE direction = 'download' AND state = 'interrupted' AND updated_at < ?2`, at, formatTime(partial))
	return err
}

// prune drops finished transfers past their retention and all but each
// owner's newest maxFinished.
func (s *store) prune(ctx context.Context, cutoff time.Time, maxFinished int) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM transfers WHERE finished_at <> '' AND finished_at < ?", formatTime(cutoff)); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `
DELETE FROM transfers WHERE id IN (
    SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY finished_at DESC) AS position
        FROM transfers WHERE finished_at <> ''
    ) WHERE position > ?
)`, maxFinished)
	return err
}

type rowScanner interface{ Scan(...any) error }

func scanTransfer(row rowScanner) (Transfer, error) {
	var t Transfer
	var location, code, message, created, updated, finished string
	var entries sql.NullString
	if err := row.Scan(&t.ID, &t.Direction, &t.Kind, &t.Name, &location, &entries, &t.TotalBytes, &t.TransferredBytes, &t.State,
		&code, &message, &t.Batch, &t.RelativePath, &t.LastModified, &t.EntryID, &t.SavedName, &t.Replaced, &t.Skipped,
		&created, &updated, &finished, &t.downloadMtime, &t.priorDownloadMtime); err != nil {
		return Transfer{}, err
	}
	if err := json.Unmarshal([]byte(location), &t.Location); err != nil {
		return Transfer{}, err
	}
	if entries.Valid {
		if err := json.Unmarshal([]byte(entries.String), &t.entries); err != nil {
			return Transfer{}, err
		}
	}
	if code != "" {
		t.Error = &Failure{Code: code, Message: message}
	}
	t.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	t.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updated)
	if finished != "" {
		at, _ := time.Parse(time.RFC3339Nano, finished)
		t.FinishedAt = &at
	}
	return t, nil
}

func formatTime(value time.Time) string { return sqlitedb.FormatTime(value) }

// databaseSchema is transfers.db's (sqlitedb.Migrate). Its baseline is the
// structure from before steps; a change is a new step with the Down that undoes
// it (ADR 0034).
var databaseSchema = sqlitedb.Schema{
	Name:     "transfers.db",
	Baseline: sqlitedb.Statements(baselineStatements),
	Steps: []sqlitedb.Step{{
		Up: `ALTER TABLE transfers ADD COLUMN download_mtime TEXT NOT NULL DEFAULT '';
ALTER TABLE transfers ADD COLUMN prior_download_mtime TEXT NOT NULL DEFAULT '';`,
		Down: `ALTER TABLE transfers DROP COLUMN prior_download_mtime;
ALTER TABLE transfers DROP COLUMN download_mtime;`,
	}},
}

const baselineStatements = `
CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('upload', 'download')),
    kind TEXT NOT NULL CHECK (kind IN ('file', 'archive')),
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    entries TEXT NOT NULL DEFAULT '[]',
    total_bytes INTEGER NOT NULL,
    transferred_bytes INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    error_code TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    batch TEXT NOT NULL DEFAULT '',
    relative_path TEXT NOT NULL DEFAULT '',
    last_modified INTEGER NOT NULL DEFAULT 0,
    entry_id TEXT NOT NULL DEFAULT '',
    saved_name TEXT NOT NULL DEFAULT '',
    replaced INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS transfers_owner ON transfers(owner_id, created_at);
`
