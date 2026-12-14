package photos

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

// A Catalog written by the first schema keeps its rows and gains thumbnail
// jobs for its existing originals.
func TestMigrationFromFirstSchemaQueuesThumbnails(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	db, err := sql.Open("sqlite3", filepath.Join(mustMkdir(t, root), catalogFile)+"?_foreign_keys=on")
	if err != nil {
		t.Fatalf("open catalog: %v", err)
	}
	for _, statement := range []string{
		migrations[0].Up,
		"PRAGMA user_version = 1",
		"INSERT INTO libraries(id, kind, owner_user_id, created_at) VALUES('library:a', 'private', 'user:alice', '2026-10-01T00:00:00.000000000Z')",
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('" + zeroObjectID + "', 1, 'image/png', '2026-10-01T00:00:00.000000000Z')",
		"INSERT INTO assets(id, library_id, object_id, name, uploaded_by, imported_at) VALUES('photo:a', 'library:a', '" + zeroObjectID + "', 'a.png', 'user:alice', '2026-10-01T00:00:00.000000000Z')",
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("prepare first schema: %v", err)
		}
	}
	_ = db.Close()

	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer func() { _ = service.Close() }()
	var version, jobs int
	if err := service.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != len(migrations) {
		t.Fatalf("user_version = %d, %v; want %d", version, err, len(migrations))
	}
	if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE object_id = ?", zeroObjectID).Scan(&jobs); err != nil || jobs != 1 {
		t.Fatalf("thumbnail jobs = %d, %v; want 1", jobs, err)
	}
	asset, err := service.Get(ctx, Principal{UserID: "user:alice"}, "photo:a")
	if err != nil || asset.Thumbnail != ThumbnailPending || asset.Width != 0 {
		t.Fatalf("Get() = %+v, %v", asset, err)
	}
}

// Originals that already had thumbnails before vectors existed are queued
// for one.
func TestMigrationQueuesVectorsForExistingThumbnails(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	db, err := sql.Open("sqlite3", filepath.Join(mustMkdir(t, root), catalogFile)+"?_foreign_keys=on")
	if err != nil {
		t.Fatalf("open catalog: %v", err)
	}
	statements := upStatements(migrations[:3])
	statements = append(statements,
		"PRAGMA user_version = 3",
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('"+zeroObjectID+"', 1, 'image/png', '2026-10-01T00:00:00.000000000Z')",
		"INSERT INTO derived_files(object_id, derivation, media_type, width, height, size_bytes, created_at) VALUES('"+zeroObjectID+"', 'thumbnail/v1', 'image/jpeg', 4, 3, 10, '2026-10-01T00:00:00.000000000Z')",
		"DELETE FROM jobs",
	)
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("prepare schema 3: %v", err)
		}
	}
	_ = db.Close()

	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer func() { _ = service.Close() }()
	var derivation string
	if err := service.db.QueryRowContext(ctx, "SELECT derivation FROM jobs WHERE object_id = ?", zeroObjectID).Scan(&derivation); err != nil || derivation != embeddingDerivation {
		t.Fatalf("queued job = %q, %v; want %s", derivation, err, embeddingDerivation)
	}
}

func TestMigrationQueuesDetectionsAndFaceScansForExistingThumbnails(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	db, err := sql.Open("sqlite3", filepath.Join(mustMkdir(t, root), catalogFile)+"?_foreign_keys=on")
	if err != nil {
		t.Fatalf("open catalog: %v", err)
	}
	statements := upStatements(migrations[:6])
	statements = append(statements,
		"PRAGMA user_version = 6",
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('"+zeroObjectID+"', 1, 'image/png', '2026-10-01T00:00:00.000000000Z')",
		"INSERT INTO derived_files(object_id, derivation, media_type, width, height, size_bytes, created_at) VALUES('"+zeroObjectID+"', 'thumbnail/v1', 'image/jpeg', 4, 3, 10, '2026-10-01T00:00:00.000000000Z')",
		"DELETE FROM jobs",
	)
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("prepare schema 6: %v", err)
		}
	}
	_ = db.Close()

	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer func() { _ = service.Close() }()
	var queued string
	err = service.db.QueryRowContext(ctx,
		"SELECT group_concat(derivation, ' ') FROM (SELECT derivation FROM jobs WHERE object_id = ? ORDER BY derivation)",
		zeroObjectID).Scan(&queued)
	if want := facesDerivation + " " + detectionDerivation; err != nil || queued != want {
		t.Fatalf("queued jobs = %q, %v; want %s", queued, err, want)
	}
}

func TestStoredBoxesRoundTrip(t *testing.T) {
	boxes := []Box{{Class: 62, Score: 0.875, X0: 0.25, Y0: 0.5, X1: 0.75, Y1: 1}, {Class: 365, Score: 0.05, X1: 0.001, Y1: 0.002}}
	decoded, err := decodeBoxes(encodeBoxes(boxes))
	if err != nil || len(decoded) != 2 {
		t.Fatalf("decodeBoxes() = %v, %v", decoded, err)
	}
	for i, box := range decoded {
		want := boxes[i]
		if box.Class != want.Class || box.Score != want.Score {
			t.Fatalf("box %d = %+v, want %+v", i, box, want)
		}
		for _, pair := range [][2]float32{{box.X0, want.X0}, {box.Y0, want.Y0}, {box.X1, want.X1}, {box.Y1, want.Y1}} {
			if diff := pair[0] - pair[1]; diff > 1e-4 || diff < -1e-4 {
				t.Fatalf("box %d = %+v, want %+v", i, box, want)
			}
		}
	}
	if empty, err := decodeBoxes(encodeBoxes(nil)); err != nil || len(empty) != 0 {
		t.Fatalf("an empty detection = %v, %v", empty, err)
	}
	if _, err := decodeBoxes([]byte{2, 0}); err == nil {
		t.Fatal("decodeBoxes() accepted another version")
	}
}

// undoMontageGrants is what a build before the montage center's grants does
// with migration 17's stored Down when it opens the Catalog; the statements
// that undo older migrations by hand come after it.
var undoMontageGrants = []string{
	migrations[32].Down,
	"DELETE FROM schema_downgrades WHERE version = 33",
	migrations[31].Down,
	"DELETE FROM schema_downgrades WHERE version = 32",
	migrations[30].Down,
	"DELETE FROM schema_downgrades WHERE version = 31",
	migrations[29].Down,
	"DELETE FROM schema_downgrades WHERE version = 30",
	migrations[28].Down,
	"DELETE FROM schema_downgrades WHERE version = 29",
	migrations[27].Down,
	"DELETE FROM schema_downgrades WHERE version = 28",
	migrations[26].Down,
	"DELETE FROM schema_downgrades WHERE version = 27",
	migrations[25].Down,
	"DELETE FROM schema_downgrades WHERE version = 26",
	migrations[24].Down,
	"DELETE FROM schema_downgrades WHERE version = 25",
	migrations[23].Down,
	"DELETE FROM schema_downgrades WHERE version = 24",
	migrations[22].Down,
	"DELETE FROM schema_downgrades WHERE version = 23",
	migrations[21].Down,
	"DELETE FROM schema_downgrades WHERE version = 22",
	"DROP TABLE montage_films",
	"DELETE FROM schema_downgrades WHERE version = 21",
	"DROP TABLE video_card_descriptions",
	"DELETE FROM schema_downgrades WHERE version = 20",
	"DROP TABLE video_card_quality",
	"DROP TABLE video_cards",
	"DROP TABLE montage_card_results",
	"DELETE FROM schema_downgrades WHERE version = 19",
	"DROP TRIGGER assets_window_outbox_update",
	"DROP TRIGGER assets_window_outbox_delete",
	"DROP TRIGGER assets_window_outbox_insert",
	"DROP TRIGGER video_windows_outbox_delete",
	"DROP TRIGGER video_windows_outbox_update",
	"DROP TRIGGER video_windows_outbox_insert",
	"DROP TABLE window_outbox",
	"DROP TABLE video_windows",
	"DROP TABLE montage_objects",
	"DELETE FROM schema_downgrades WHERE version = 18",
	"DROP TABLE montage_grant_assets",
	"DROP TABLE montage_grants",
	"DELETE FROM schema_downgrades WHERE version = 17",
	"PRAGMA user_version = 16",
}

// A build before the montage center's grants takes migration 17 back with
// the Down the newer build stored, and a later build adds the tables again.
func TestMontageGrantsMigrationGoesBackWithItsDown(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:16], WithoutDown: migrationsWithoutDown}
	// The newer build's steps 17 to 20 go back with their stored Downs.
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	var version, tables int
	if err := service.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != 16 {
		t.Fatalf("user_version after going back = %d, %v", version, err)
	}
	if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sqlite_schema WHERE name LIKE 'montage_%' OR name LIKE '%window%' OR name LIKE 'video_card%'").Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("grant tables left after going back = %d, %v", tables, err)
	}
	_ = service.Close()
	service, err = Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	if _, err := service.db.ExecContext(ctx, "SELECT COUNT(*) FROM montage_grant_assets"); err != nil {
		t.Fatalf("grant tables after migrating again: %v", err)
	}
}

// undoTextCorrections are the statements of docs/architecture/photo-ocr.md#交付
// that take the Catalog back to migration 15, before corrections belonged to
// the content object.
var undoTextCorrections = []string{
	"DROP TABLE text_handles",
	"DROP TABLE text_changes",
	"DROP TABLE text_corrections",
	`CREATE TABLE text_corrections (
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    account TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (library_id, object_id, field)
)`,
	"PRAGMA user_version = 15",
}

// Going back to a build before corrections belonged to the content object
// takes undoTextCorrections; a later build makes them so again.
func TestTextCorrectionsMigrationCanBeUndone(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range append(slices.Clone(undoMontageGrants), undoTextCorrections...) {
		if _, err := service.db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	_ = service.Close()
	service, err = Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	var version, columns int
	if err := service.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != len(migrations) {
		t.Fatalf("user_version = %d, %v", version, err)
	}
	if err := service.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM pragma_table_info('text_corrections') WHERE name = 'library_id'").Scan(&columns); err != nil || columns != 0 {
		t.Fatalf("text_corrections still keyed by library: %d, %v", columns, err)
	}
	for _, table := range []string{"text_changes", "text_handles"} {
		if _, err := service.db.ExecContext(ctx, "SELECT COUNT(*) FROM "+table); err != nil {
			t.Fatalf("%s after migrating again: %v", table, err)
		}
	}
}

// Going back to a build before the vector index takes the statements of
// docs/runbooks/enable-vector-index.md#回滚或恢复, after those that undo
// migrations 16 and 15: the Catalog is then the older build's, and a later
// build adds the outbox and the text tables again.
func TestVectorIndexMigrationCanBeUndone(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range append(append(slices.Clone(undoMontageGrants), undoTextCorrections...),
		// Migrations 16 and 15 first, as docs/architecture/photo-ocr.md#交付 says.
		"DROP TABLE text_corrections",
		"DROP TABLE texts",
		"ALTER TABLE libraries DROP COLUMN texts",
		"DROP TRIGGER embeddings_vector_outbox_insert",
		"DROP TRIGGER embeddings_vector_outbox_update",
		"DROP TRIGGER embeddings_vector_outbox_delete",
		"DROP TRIGGER assets_vector_outbox_insert",
		"DROP TRIGGER assets_vector_outbox_delete",
		"DROP TRIGGER assets_vector_outbox_update",
		"DROP TABLE vector_outbox",
		"DROP TABLE vector_index_state",
		"DROP INDEX embeddings_by_age",
		"PRAGMA user_version = 13",
	) {
		if _, err := service.db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	var leftovers int
	if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sqlite_schema WHERE name LIKE '%vector_outbox%' OR name LIKE '%vector_index%' OR name = 'embeddings_by_age'").Scan(&leftovers); err != nil || leftovers != 0 {
		t.Fatalf("schema objects left after undoing = %d, %v", leftovers, err)
	}
	_ = service.Close()

	service, err = Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	var version, queued int
	if err := service.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != len(migrations) {
		t.Fatalf("user_version = %d, %v", version, err)
	}
	if _, err := service.db.ExecContext(ctx, "INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES(?, 1, 'image/png', '')", zeroObjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.db.ExecContext(ctx, "INSERT INTO assets(id, library_id, object_id, name, uploaded_by, imported_at) VALUES('photo:a', ?, ?, 'a.png', 'user:a', '')",
		service.sharedLibraryID, zeroObjectID); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM vector_outbox").Scan(&queued); err != nil || queued != 1 {
		t.Fatalf("queued after migrating again = %d, %v", queued, err)
	}
}

const zeroObjectID = "0000000000000000000000000000000000000000000000000000000000000000"

func mustMkdir(t *testing.T, path string) string {
	t.Helper()
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	return path
}

// upStatements are the Ups of steps, as a build with only them ran them.
func upStatements(steps []sqlitedb.Step) []string {
	statements := make([]string, 0, len(steps))
	for _, step := range steps {
		statements = append(statements, step.Up)
	}
	return statements
}

func TestCatalogMigrationsAfterThePackagedReleasesHaveDowns(t *testing.T) {
	sqlitedbtest.CheckReversible(t, sqlitedb.Schema{Name: "the photo catalog", Steps: migrations, WithoutDown: migrationsWithoutDown},
		func(path string) (*sql.DB, error) { return sqlitedb.Open(path, sqlitedb.Options{Durable: true}) })
}

// Migration 22 records the release that wrote each card description; its
// Down drops the column and keeps the descriptions, and going forward
// again leaves the release unrecorded.
func TestDescriptionReleaseMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	for _, statement := range []string{
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('" + zeroObjectID + "', 1, 'video/mp4', '')",
		"INSERT INTO video_card_descriptions(object_id, card, result, error, identity, written_release) VALUES('" + zeroObjectID + "', 1, NULL, 'too many frames', 'reader|quality=q', '1.0.0')",
	} {
		if _, err := service.db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	state := func() (columns, rows int, release string) {
		t.Helper()
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('video_card_descriptions') WHERE name = 'written_release'").Scan(&columns); err != nil {
			t.Fatal(err)
		}
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM video_card_descriptions").Scan(&rows); err != nil {
			t.Fatal(err)
		}
		if columns == 1 {
			if err := service.db.QueryRowContext(ctx, "SELECT IFNULL(written_release, '') FROM video_card_descriptions").Scan(&release); err != nil {
				t.Fatal(err)
			}
		}
		return columns, rows, release
	}
	if columns, rows, release := state(); columns != 1 || rows != 1 || release != "1.0.0" {
		t.Fatalf("migrated: %d columns, %d rows, release %q", columns, rows, release)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:21], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	if columns, rows, _ := state(); columns != 0 || rows != 1 {
		t.Fatalf("after going back: %d columns, %d rows", columns, rows)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if columns, rows, release := state(); columns != 1 || rows != 1 || release != "" {
		t.Fatalf("after migrating again: %d columns, %d rows, release %q", columns, rows, release)
	}
}

// Migration 24 adds resumable uploads and the original's modification time;
// its Down drops both and keeps the assets, and going forward again leaves
// the time unrecorded.
func TestUploadsMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	var library string
	if err := service.db.QueryRowContext(ctx, "SELECT id FROM libraries WHERE kind = 'shared'").Scan(&library); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('" + zeroObjectID + "', 1, 'video/mp4', '')",
		"INSERT INTO assets(id, library_id, object_id, name, uploaded_by, imported_at, modified_ms) VALUES('photo:a', '" + library + "', '" + zeroObjectID + "', 'a.mp4', 'user:alice', '', 1764565200123)",
		"INSERT INTO uploads(id, user_id, library_id, name, size_bytes, state, created_at, updated_at) VALUES('u', 'user:alice', '" + library + "', 'b.mp4', 2, 'receiving', '', '')",
	} {
		if _, err := service.db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	state := func() (columns, uploads, assets int, modified sql.NullInt64) {
		t.Helper()
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('assets') WHERE name = 'modified_ms'").Scan(&columns); err != nil {
			t.Fatal(err)
		}
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('uploads', 'assets_file_key')").Scan(&uploads); err != nil {
			t.Fatal(err)
		}
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM assets").Scan(&assets); err != nil {
			t.Fatal(err)
		}
		if columns == 1 {
			if err := service.db.QueryRowContext(ctx, "SELECT modified_ms FROM assets").Scan(&modified); err != nil {
				t.Fatal(err)
			}
		}
		return columns, uploads, assets, modified
	}
	if columns, uploads, assets, modified := state(); columns != 1 || uploads != 2 || assets != 1 || modified.Int64 != 1764565200123 {
		t.Fatalf("migrated: %d columns, %d schema objects, %d assets, modified %v", columns, uploads, assets, modified)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:23], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	if columns, uploads, assets, _ := state(); columns != 0 || uploads != 0 || assets != 1 {
		t.Fatalf("after going back: %d columns, %d schema objects, %d assets", columns, uploads, assets)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if columns, uploads, assets, modified := state(); columns != 1 || uploads != 2 || assets != 1 || modified.Valid {
		t.Fatalf("after migrating again: %d columns, %d schema objects, %d assets, modified %v", columns, uploads, assets, modified)
	}
}

// A #785 preview numbered uploads 23. Opening it twice preserves the
// upload and leaves the same rollback history as the released ordering.
func TestPreviewUploadCatalogKeepsItsUploads(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), catalogFile)
	db, err := sqlitedb.Open(path, sqlitedb.Options{Durable: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	oldSteps := append(slices.Clone(migrations[:22]), migrations[23])
	schema := sqlitedb.Schema{Name: "preview catalog", Steps: oldSteps, WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id, kind, created_at) VALUES('lib', 'shared', '');
		INSERT INTO uploads(id, library_id, user_id, name, size_bytes, state, created_at, updated_at)
		VALUES('upload', 'lib', 'user', 'a.png', 10, 'receiving', '', '')`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := migrate(ctx, db); err != nil {
			t.Fatal(err)
		}
	}
	var state string
	if err := db.QueryRow("SELECT state FROM uploads WHERE id='upload'").Scan(&state); err != nil || state != UploadReceiving {
		t.Fatalf("original upload = %q, %v", state, err)
	}
	var version, beats int
	if err := db.QueryRow(`SELECT user_version, (SELECT count(*) FROM pragma_table_info('video_cards') WHERE name='beats') FROM pragma_user_version`).Scan(&version, &beats); err != nil || version != len(migrations) || beats != 1 {
		t.Fatalf("version %d, beats columns %d, %v", version, beats, err)
	}
	for _, step := range []int{23, 24} {
		var down string
		if err := db.QueryRow("SELECT statements FROM schema_downgrades WHERE version=?", step).Scan(&down); err != nil || down != migrations[step-1].Down {
			t.Fatalf("wrong reverse migration at step %d: %v", step, err)
		}
	}
	schema.Steps = migrations[:22]
	if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
		t.Fatalf("back to 22: %v", err)
	}
}

// Step 23 adds each card's beats and its Down takes them away again, keeping
// the cards: 22 → 23 → 22 → 23 with a card cut under step 22.
func TestCardBeatsMigrationRoundTripsWithACard(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := Open(root, Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	release22 := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:22], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, release22); err != nil {
		t.Fatalf("back to step 22: %v", err)
	}
	const keyframes, identity = `[1200,3400]`, "cards/v1|input=window"
	for _, statement := range []string{
		"INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('" + zeroObjectID + "', 1, 'video/mp4', '')",
		"INSERT INTO video_cards(object_id, card, start_ms, end_ms, keyframes, identity) VALUES('" + zeroObjectID + "', 1, 1000, 4000, '" + keyframes + "', '" + identity + "')",
	} {
		if _, err := service.db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	columns := func() int {
		t.Helper()
		var n int
		if err := service.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('video_cards') WHERE name = 'beats'").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	card := func() (start, end int64, frames, cut string) {
		t.Helper()
		if err := service.db.QueryRowContext(ctx, "SELECT start_ms, end_ms, keyframes, identity FROM video_cards WHERE object_id = ? AND card = 1",
			zeroObjectID).Scan(&start, &end, &frames, &cut); err != nil {
			t.Fatal(err)
		}
		return start, end, frames, cut
	}
	beats := func() string {
		t.Helper()
		var b string
		if err := service.db.QueryRowContext(ctx, "SELECT beats FROM video_cards WHERE object_id = ? AND card = 1", zeroObjectID).Scan(&b); err != nil {
			t.Fatal(err)
		}
		return b
	}

	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if got := beats(); got != "" {
		t.Fatalf("beats after step 23 = %q, want empty", got)
	}
	if _, err := service.db.ExecContext(ctx, "UPDATE video_cards SET beats = ? WHERE object_id = ?", `[[0,1]]`, zeroObjectID); err != nil {
		t.Fatal(err)
	}
	if err := sqlitedb.Migrate(ctx, service.db, release22); err != nil {
		t.Fatalf("back to step 22 with beats: %v", err)
	}
	if n := columns(); n != 0 {
		t.Fatalf("beats columns after going back = %d", n)
	}
	if start, end, frames, cut := card(); start != 1000 || end != 4000 || frames != keyframes || cut != identity {
		t.Fatalf("card after going back = %d–%d %s %s", start, end, frames, cut)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if start, end, frames, cut := card(); start != 1000 || end != 4000 || frames != keyframes || cut != identity {
		t.Fatalf("card after step 23 again = %d–%d %s %s", start, end, frames, cut)
	}
	if got := beats(); got != "" {
		t.Fatalf("beats after step 23 again = %q, want empty", got)
	}
}

// Step 25 marks the originals whose phone removed their location; its Down
// takes the mark away and keeps the objects, and migrating again starts them
// unmarked.
func TestLocationRemovedMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	if _, err := service.db.ExecContext(ctx, "INSERT INTO objects(id, size_bytes, media_type, created_at, location_removed) VALUES('"+zeroObjectID+"', 1, 'image/jpeg', '', 1)"); err != nil {
		t.Fatal(err)
	}
	state := func() (columns, objects int) {
		t.Helper()
		if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM pragma_table_info('objects') WHERE name = 'location_removed'),
			(SELECT COUNT(*) FROM objects)`).Scan(&columns, &objects); err != nil {
			t.Fatal(err)
		}
		return columns, objects
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:24], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	if columns, objects := state(); columns != 0 || objects != 1 {
		t.Fatalf("after going back: %d columns, %d objects", columns, objects)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	var removed int
	if err := service.db.QueryRowContext(ctx, "SELECT location_removed FROM objects").Scan(&removed); err != nil || removed != 0 {
		t.Fatalf("after migrating again: location_removed = %d, %v", removed, err)
	}
}

// Step 26 keeps where photos were taken; its Down drops the columns and
// keeps the objects, and migrating again marks the photos, not the videos,
// for the backfill.
func TestLocationMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	const videoID = "1111111111111111111111111111111111111111111111111111111111111111"
	if _, err := service.db.ExecContext(ctx, `INSERT INTO objects(id, size_bytes, media_type, created_at, latitude, longitude, location_read)
		VALUES('`+zeroObjectID+`', 1, 'image/jpeg', '', 30.5, 120.25, 1), ('`+videoID+`', 1, 'video/mp4', '', NULL, NULL, 1)`); err != nil {
		t.Fatal(err)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:25], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	var columns, objects int
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM pragma_table_info('objects')
		WHERE name IN ('latitude', 'longitude', 'location_read')), (SELECT COUNT(*) FROM objects)`).Scan(&columns, &objects); err != nil {
		t.Fatal(err)
	}
	if columns != 0 || objects != 2 {
		t.Fatalf("after going back: %d columns, %d objects", columns, objects)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	unread := map[string]int{}
	rows, err := service.db.QueryContext(ctx, `SELECT media_type, location_read FROM objects`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var mediaType string
		var read int
		if err := rows.Scan(&mediaType, &read); err != nil {
			t.Fatal(err)
		}
		unread[mediaType] = 1 - read
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if unread["image/jpeg"] != 1 || unread["video/mp4"] != 0 {
		t.Fatalf("after migrating again, unread = %v; want the photo only", unread)
	}
}

// Step 27 adds the memories' signal table; its Down drops it and keeps the objects.
func TestPhotoSignalsMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	if _, err := service.db.ExecContext(ctx, `INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES('`+zeroObjectID+`', 1, 'image/jpeg', '');
INSERT INTO photo_signals(object_id, derivation, model, "values", created_at) VALUES('`+zeroObjectID+`', 'memories-signals/v1', 'm', '{}', '')`); err != nil {
		t.Fatal(err)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:26], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	var tables, objects int
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE name = 'photo_signals'),
		(SELECT COUNT(*) FROM objects)`).Scan(&tables, &objects); err != nil || tables != 0 || objects != 1 {
		t.Fatalf("after going back: %d tables, %d objects, %v", tables, objects, err)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM photo_signals`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("after migrating again: %d rows, %v", tables, err)
	}
}

func TestStoriesMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	if _, err := service.db.ExecContext(ctx, `INSERT INTO libraries(id, kind, owner_user_id, created_at) VALUES('l', 'private', 'memories-test-user', '');
INSERT INTO stories(library_id, day, story_key, kind, shown, anchor_date, picks, cover_asset_id, score, content, candidates, created_at)
VALUES('l', '2026-12-11', 'event:x', 'event', 1, '2025-12-11', '[]', 'a', 0.5, 0.5, 6, '');
INSERT INTO memory_runs(library_id, day, stories, finished_at) VALUES('l', '2026-12-11', 1, '')`); err != nil {
		t.Fatal(err)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:27], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	var tables, libraries int
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE name IN ('stories', 'memory_runs')),
		(SELECT COUNT(*) FROM libraries WHERE id = 'l')`).Scan(&tables, &libraries); err != nil || tables != 0 || libraries != 1 {
		t.Fatalf("after going back: %d tables, %d libraries, %v", tables, libraries, err)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM stories) + (SELECT COUNT(*) FROM memory_runs)`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("after migrating again: %d rows, %v", tables, err)
	}
}

func TestStoryMemberTablesMigrationRoundTrips(t *testing.T) {
	ctx := context.Background()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = service.Close() }()
	if _, err := service.db.ExecContext(ctx, `INSERT INTO libraries(id, kind, owner_user_id, created_at) VALUES('l', 'private', 'memories-test-user', '');
INSERT INTO story_views(account_id, library_id, story_key, day, shown_at) VALUES('u', 'l', 'event:x', '2026-12-11', '');
INSERT INTO story_actions(account_id, library_id, story_key, kind, created_at) VALUES('u', 'l', 'event:x', 'open', '');
INSERT INTO story_preferences(id, account_id, library_id, scope, key, decision, created_at) VALUES('p', 'u', 'l', 'kind', 'event', 'less', '')`); err != nil {
		t.Fatal(err)
	}
	older := sqlitedb.Schema{Name: "the photo catalog", Steps: migrations[:28], WithoutDown: migrationsWithoutDown}
	if err := sqlitedb.Migrate(ctx, service.db, older); err != nil {
		t.Fatalf("the older build's migration: %v", err)
	}
	var tables, stories int
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE name IN ('story_views', 'story_actions', 'story_preferences')),
		(SELECT COUNT(*) FROM sqlite_master WHERE name = 'stories')`).Scan(&tables, &stories); err != nil || tables != 0 || stories != 1 {
		t.Fatalf("after going back: %d member tables, %d stories tables, %v", tables, stories, err)
	}
	if err := migrate(ctx, service.db); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM story_views) + (SELECT COUNT(*) FROM story_actions)
		+ (SELECT COUNT(*) FROM story_preferences)`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("after migrating again: %d rows, %v", tables, err)
	}
}
