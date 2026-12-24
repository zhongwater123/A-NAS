package files

import (
	"context"
	"database/sql"
	"fmt"

	_ "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

type Store struct {
	db *sql.DB
}

func OpenSQLite(path string) (*Store, error) { return openSQLite("sqlite3", path) }

// openSQLite opens the catalog through the named database/sql driver, which
// tests replace with one that fails reads part way.
func openSQLite(driverName, path string) (*Store, error) {
	db, err := sqlitedb.Open(path, sqlitedb.Options{Driver: driverName})
	if err != nil {
		return nil, err
	}
	store := &Store{db: db}
	if err := store.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	return store, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
	// Before #1217 took step 2, a preview of #1218 used it for the
	// snapshot index. Only that exact Down identifies the preview. Undo
	// its index through the normal migrator, then apply both in order.
	var version int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version > 0 {
		if err := s.renumberNASSelections(ctx); err != nil {
			return err
		}
	}
	if version == 2 {
		var preview bool
		if err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM schema_downgrades WHERE version = 2 AND statements = ?)", databaseSchema.Steps[2].Down).Scan(&preview); err != nil {
			return err
		}
		if preview {
			common := databaseSchema
			common.Steps = common.Steps[:1]
			if err := sqlitedb.Migrate(ctx, s.db, common); err != nil {
				return err
			}
		}
	}
	return sqlitedb.Migrate(ctx, s.db, databaseSchema)
}

// renumberNASSelections makes the released step 1 in a database whose step 1
// was Venus v2's table of selected NAS videos, now step 4. Only that exact
// Down identifies it, at any version: a released build that opened it since
// took step 1 as its own and applied the later ones, without step 1's column.
// The table and the members' selections in it stay: step 4 keeps a table
// already there.
func (s *Store) renumberNASSelections(ctx context.Context) error {
	return sqlitedb.WithTx(ctx, s.db, func(tx *sql.Tx) error {
		first := databaseSchema.Steps[0]
		renumbered, err := tx.ExecContext(ctx, "UPDATE schema_downgrades SET statements = ? WHERE version = 1 AND statements = ?",
			first.Down, databaseSchema.Steps[3].Down)
		if err != nil {
			return err
		}
		if count, err := renumbered.RowsAffected(); err != nil || count == 0 {
			return err
		}
		_, err = tx.ExecContext(ctx, first.Up)
		return err
	})
}

// databaseSchema is files.db's (sqlitedb.Migrate). Its baseline is the
// structure from before steps; a change is a new step with the Down that undoes
// it (ADR 0034).
var databaseSchema = sqlitedb.Schema{
	Name:     "files.db",
	Baseline: func(ctx context.Context, db *sql.DB) error { return (&Store{db: db}).baseline(ctx) },
	Steps: []sqlitedb.Step{{
		Up:   "ALTER TABLE snapshot_schedules ADD COLUMN cadence_revision INTEGER NOT NULL DEFAULT 0",
		Down: "ALTER TABLE snapshot_schedules DROP COLUMN cadence_revision",
	}, {
		// An item's rows in the recycle bin, without reading every file's.
		Up:   "CREATE INDEX entries_by_trash ON entries(trash_id) WHERE trash_id IS NOT NULL",
		Down: "DROP INDEX entries_by_trash",
	}, {
		// One folder of a snapshot, without reading the whole snapshot's
		// rows: opening a folder asks once, restoring one once per folder.
		Up:   "CREATE INDEX snapshot_entries_by_parent ON snapshot_entries(snapshot_id, parent_id)",
		Down: "DROP INDEX snapshot_entries_by_parent",
	}, {
		// The NAS videos members selected for Venus, at the version selected.
		// Venus v2 builds made the table as step 1 (renumberNASSelections).
		Up: `CREATE TABLE IF NOT EXISTS nas_video_selections (
                entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
                owner_id TEXT NOT NULL,
                inode INTEGER NOT NULL,
                changed_ns INTEGER NOT NULL,
                PRIMARY KEY(entry_id, owner_id)
            )`,
		Down: "DROP TABLE nas_video_selections",
	}},
}

// baseline is the structure the store made before it had steps.
func (s *Store) baseline(ctx context.Context) error {
	const schema = `
CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    parent_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
    relative_path TEXT NOT NULL,
    inode INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    modified_at TEXT NOT NULL,
	trashed INTEGER NOT NULL DEFAULT 0,
	trash_id TEXT,
    UNIQUE(space_id, relative_path),
    UNIQUE(space_id, inode)
);
CREATE TABLE IF NOT EXISTS trash (
    id TEXT PRIMARY KEY,
    entry_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    original_parent_id TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL,
    trash_relative_path TEXT NOT NULL,
    deleted_by TEXT NOT NULL,
    deleted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(space_id, name)
);
CREATE TABLE IF NOT EXISTS pending_snapshots (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_entries (
    id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
    size_bytes INTEGER NOT NULL,
    backend_key TEXT NOT NULL,
    UNIQUE(snapshot_id, backend_key)
);
CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS snapshot_schedules (
    space_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    frequency TEXT NOT NULL CHECK (frequency IN ('hourly', 'daily', 'weekly')),
    minute_of_day INTEGER NOT NULL,
    weekday INTEGER NOT NULL,
    keep INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_run_at TEXT NOT NULL DEFAULT '',
    last_status TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    last_snapshot_id TEXT NOT NULL DEFAULT ''
);
`
	if _, err := s.db.ExecContext(ctx, schema); err != nil {
		return err
	}
	// Columns that catalogs created by earlier versions lack. Totals of -1 are
	// filled in below from the snapshot's entries.
	for _, column := range []struct{ table, name, definition string }{
		{"snapshots", "origin", "TEXT NOT NULL DEFAULT 'manual'"},
		{"snapshots", "file_count", "INTEGER NOT NULL DEFAULT -1"},
		{"snapshots", "size_bytes", "INTEGER NOT NULL DEFAULT -1"},
		{"snapshot_entries", "modified_at", "TEXT NOT NULL DEFAULT ''"},
		{"trash", "original_path", "TEXT NOT NULL DEFAULT ''"},
		{"snapshot_schedules", "retention", "TEXT NOT NULL DEFAULT 'count'"},
		{"snapshot_schedules", "keep_hourly", "INTEGER NOT NULL DEFAULT 0"},
		{"snapshot_schedules", "keep_daily", "INTEGER NOT NULL DEFAULT 0"},
		{"snapshot_schedules", "keep_weekly", "INTEGER NOT NULL DEFAULT 0"},
		{"snapshot_schedules", "keep_monthly", "INTEGER NOT NULL DEFAULT 0"},
	} {
		if err := s.ensureColumn(ctx, column.table, column.name, column.definition); err != nil {
			return err
		}
	}
	if _, err := s.db.ExecContext(ctx, `
CREATE INDEX IF NOT EXISTS snapshots_by_space ON snapshots(space_id, created_at);
CREATE INDEX IF NOT EXISTS entries_by_parent ON entries(space_id, parent_id);
`+activity.IndexStatement+`;
UPDATE trash SET original_path = (SELECT relative_path FROM entries p WHERE p.id = trash.original_parent_id AND p.trashed = 0)
WHERE original_path = '' AND original_parent_id <> ''
    AND EXISTS (SELECT 1 FROM entries p WHERE p.id = trash.original_parent_id AND p.trashed = 0);
UPDATE snapshots SET
    file_count = (SELECT COUNT(*) FROM snapshot_entries e WHERE e.snapshot_id = snapshots.id AND e.kind = 'file'),
    size_bytes = (SELECT COALESCE(SUM(e.size_bytes), 0) FROM snapshot_entries e WHERE e.snapshot_id = snapshots.id AND e.kind = 'file')
WHERE file_count < 0 OR size_bytes < 0;`); err != nil {
		return err
	}
	return s.addAuditSpaces(ctx)
}

// addAuditSpaces records the space of each audit event. Events written before
// the column existed get it from the entry, trash item or snapshot they name;
// what no longer exists stays unknown.
func (s *Store) addAuditSpaces(ctx context.Context) error {
	var present int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('audit_events') WHERE name = 'space_id'").Scan(&present); err != nil {
		return err
	}
	if present > 0 {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `ALTER TABLE audit_events ADD COLUMN space_id TEXT NOT NULL DEFAULT '';
UPDATE audit_events SET space_id = COALESCE(
    (SELECT space_id FROM entries WHERE entries.id = audit_events.resource_id),
    (SELECT space_id FROM trash WHERE trash.entry_id = audit_events.resource_id ORDER BY deleted_at DESC LIMIT 1),
    (SELECT space_id FROM snapshots WHERE snapshots.id = audit_events.resource_id),
    '');`)
	return err
}

// ensureColumn adds a column that databases created by earlier versions lack.
func (s *Store) ensureColumn(ctx context.Context, table, column, definition string) error {
	rows, err := s.db.QueryContext(ctx, "SELECT name FROM pragma_table_info(?)", table)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		if name == column {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, column, definition))
	return err
}
