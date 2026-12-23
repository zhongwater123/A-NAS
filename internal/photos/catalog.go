package photos

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// migrations are applied in order and recorded in PRAGMA user_version
// (sqlitedb.Migrate). The Catalog lives on the data volume and is restored
// from backups taken by older builds, so an applied migration is never edited;
// add a new one, with the Down that undoes it (ADR 0034).
var migrations = []sqlitedb.Step{
	{Up: `
CREATE TABLE libraries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('private', 'shared')),
    owner_user_id TEXT,
    created_at TEXT NOT NULL,
    CHECK ((kind = 'private') = (owner_user_id IS NOT NULL))
);
CREATE UNIQUE INDEX libraries_private_owner ON libraries(owner_user_id) WHERE kind = 'private';
CREATE UNIQUE INDEX libraries_single_shared ON libraries(kind) WHERE kind = 'shared';

CREATE TABLE directories (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id),
    parent_id TEXT REFERENCES directories(id),
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX directories_sibling_name ON directories(library_id, IFNULL(parent_id, ''), name);

-- One row per immutable original; id is the lowercase hex SHA-256 of its bytes.
CREATE TABLE objects (
    id TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id),
    directory_id TEXT REFERENCES directories(id) ON DELETE SET NULL,
    object_id TEXT NOT NULL REFERENCES objects(id),
    name TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    trashed_at TEXT,
    trashed_by TEXT,
    purge_after TEXT,
    CHECK ((trashed_at IS NULL) = (purge_after IS NULL)),
    CHECK ((trashed_at IS NULL) = (trashed_by IS NULL))
);
CREATE INDEX assets_timeline ON assets(library_id, imported_at, id) WHERE trashed_at IS NULL;
CREATE INDEX assets_directory ON assets(library_id, directory_id);
CREATE INDEX assets_object ON assets(object_id, library_id);
CREATE INDEX assets_purge ON assets(purge_after) WHERE purge_after IS NOT NULL;

CREATE TABLE audit_events (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
`},
	// 2: header metadata, capture-time ordering, derived files and the
	// durable media job queue. Objects imported before this migration keep
	// unknown metadata but still get thumbnails.
	{Up: `
ALTER TABLE objects ADD COLUMN width INTEGER NOT NULL DEFAULT 0;
ALTER TABLE objects ADD COLUMN height INTEGER NOT NULL DEFAULT 0;
ALTER TABLE objects ADD COLUMN orientation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE assets ADD COLUMN taken_at TEXT;
DROP INDEX assets_timeline;
CREATE INDEX assets_timeline ON assets(library_id, IFNULL(taken_at, imported_at), id) WHERE trashed_at IS NULL;

CREATE TABLE derived_files (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    media_type TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, derivation)
);

CREATE TABLE jobs (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before TEXT NOT NULL,
    lease_until TEXT,
    error_class TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, derivation)
);
CREATE INDEX jobs_ready ON jobs(state, not_before);

INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT id, 'thumbnail/v1', 'pending', created_at, created_at FROM objects;
`},
	// 3: the owner's username, which cross-member duplicate hints show.
	{Up: `
ALTER TABLE libraries ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';
`},
	// 4: image vectors from the AI Worker, one per content object and
	// derivation, with the model that produced them. Originals that already
	// have thumbnails are queued for a vector.
	{Up: `
CREATE TABLE embeddings (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    model TEXT NOT NULL,
    vector BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, derivation)
);

INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT object_id, 'embedding/v1', 'pending', created_at, created_at FROM derived_files WHERE derivation = 'thumbnail/v1'
ON CONFLICT(object_id, derivation) DO NOTHING;
`},
	// 5: text vectors the AI Worker made for label texts, per model, so
	// labels survive a restart without the Worker.
	{Up: `
CREATE TABLE query_vectors (
    model TEXT NOT NULL,
    text TEXT NOT NULL,
    vector BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (model, text)
);
`},
	// 6: user metadata. Albums group photo assets of their own library;
	// user tags and AI corrections belong to one photo asset. All of it is
	// user data, kept apart from derived results and never rebuilt.
	{Up: `
CREATE TABLE albums (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id),
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (library_id, name)
);

CREATE TABLE album_assets (
    album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (album_id, asset_id)
);
CREATE INDEX album_assets_by_asset ON album_assets(asset_id);

CREATE TABLE user_tags (
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (asset_id, name)
);

CREATE TABLE ai_tag_corrections (
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    label_id TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('hidden')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (asset_id, label_id)
);
CREATE INDEX ai_tag_corrections_by_label ON ai_tag_corrections(label_id);
`},
	// 7: the objects the detector found in each content object
	// (docs/architecture/photo-objects.md), with the model that found them;
	// an empty list means the detector found nothing. Originals that already
	// have thumbnails are queued for detection.
	{Up: `
CREATE TABLE detections (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    model TEXT NOT NULL,
    boxes BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, derivation)
);

INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT object_id, 'objects/v1', 'pending', created_at, created_at FROM derived_files WHERE derivation = 'thumbnail/v1'
ON CONFLICT(object_id, derivation) DO NOTHING;
`},
	{Up: `ALTER TABLE assets ADD COLUMN motion_object_id TEXT REFERENCES objects(id);
ALTER TABLE assets ADD COLUMN motion_name TEXT NOT NULL DEFAULT '';
ALTER TABLE assets ADD COLUMN motion_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE assets ADD COLUMN motion_duration REAL NOT NULL DEFAULT 0;
CREATE INDEX assets_by_motion ON assets(motion_object_id);`},
	// A still's Apple Live Photo identifier, so that its MOV can follow in a
	// later upload: NULL while unread (objects imported before this
	// migration), '' when the still has none.
	{Up: `ALTER TABLE objects ADD COLUMN live_id TEXT;
CREATE INDEX objects_by_live_id ON objects(live_id) WHERE live_id IS NOT NULL AND live_id <> '';`},
	// 10: people and pets (docs/architecture/photo-people.md). A scan
	// records that the face models, or the animal model, looked at a content
	// object; each face or pet they found is an occurrence, derived data
	// keyed by the object. People
	// belong to a library: who is who there, and what the user named,
	// confirmed, merged or took out, is user data. An occurrence a library
	// has considered has a row in person_occurrences, with no person while
	// it is nobody yet; its source says whether clustering put it there, a
	// member did, or it moved over from a face found by earlier models and
	// waits to be checked against the new ones. Originals that already have
	// thumbnails are queued.
	{Up: `
CREATE TABLE scans (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, derivation)
);

CREATE TABLE occurrences (
    id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    derivation TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('face', 'cat', 'dog')),
    model TEXT NOT NULL,
    box BLOB NOT NULL,
    landmarks BLOB,
    score REAL NOT NULL,
    vector BLOB NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (object_id, derivation, ordinal)
);

CREATE TABLE people (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id),
    kind TEXT NOT NULL CHECK (kind IN ('person', 'cat', 'dog')),
    name TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    cover_occurrence_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX people_by_library ON people(library_id, kind);

CREATE TABLE person_occurrences (
    library_id TEXT NOT NULL REFERENCES libraries(id),
    occurrence_id TEXT NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
    person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
    source TEXT NOT NULL CHECK (source IN ('auto', 'user', 'moved')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (library_id, occurrence_id)
);
CREATE INDEX person_occurrences_by_person ON person_occurrences(person_id);
CREATE INDEX person_occurrences_by_occurrence ON person_occurrences(occurrence_id);

CREATE TABLE occurrence_rejections (
    library_id TEXT NOT NULL REFERENCES libraries(id),
    occurrence_id TEXT NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (library_id, occurrence_id, person_id)
);
CREATE INDEX occurrence_rejections_by_occurrence ON occurrence_rejections(occurrence_id);

INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT object_id, 'faces/v1', 'pending', created_at, created_at FROM derived_files WHERE derivation = 'thumbnail/v1'
ON CONFLICT(object_id, derivation) DO NOTHING;
`},
	// 11: whether a library recognises people and pets; on by default
	// (docs/architecture/photo-people.md#关闭与清除).
	{Up: `ALTER TABLE libraries ADD COLUMN people INTEGER NOT NULL DEFAULT 1;`},
	// 12: pet scans told only dogs apart; cats are pets too now. Without
	// their scans, every photo with a cat or a dog is scanned again when the
	// service first sees the animal model; the dogs found keep what members
	// decided, by the place they were found in.
	{Up: `DELETE FROM scans WHERE derivation = 'pets/v1';`},
	// 13: videos (docs/specs/photo-video.md). A content object that is a
	// video original keeps how long it plays and what the FFmpeg Worker read
	// from it, so the timeline and the decision how a browser plays it need
	// no decoder. Videos take no part in local AI.
	{Up: `
CREATE TABLE videos (
    object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    duration REAL NOT NULL,
    info TEXT NOT NULL
);
`},
	// 14: the vector index's outbox (docs/architecture/vector-index.md). Every
	// change to an object's image vector, or to which libraries hold it,
	// queues the object in the same transaction; the sync loop brings the
	// index in line and drops the row unless it changed again meanwhile.
	// The outbox has no foreign key: when an object goes, its row must stay
	// for the index to drop the point. A cascade from objects deletes the
	// vector through the embeddings trigger as well. The triggers upsert
	// rather than INSERT OR REPLACE: an upsert that fires them, as storing a
	// vector does, makes their own conflict handling abort.
	{Up: `
CREATE TABLE vector_outbox (
    object_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1
);

-- The sync loop finds the newest vector's model before every batch.
CREATE INDEX embeddings_by_age ON embeddings(derivation, created_at, object_id);

-- Which collection holds the index, once the sync loop has made one.
CREATE TABLE vector_index_state (
    name TEXT PRIMARY KEY,
    collection TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TRIGGER embeddings_vector_outbox_insert AFTER INSERT ON embeddings BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER embeddings_vector_outbox_update AFTER UPDATE ON embeddings BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER embeddings_vector_outbox_delete AFTER DELETE ON embeddings BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (OLD.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_vector_outbox_insert AFTER INSERT ON assets BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_vector_outbox_delete AFTER DELETE ON assets BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (OLD.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_vector_outbox_update AFTER UPDATE OF trashed_at, library_id, object_id ON assets
WHEN OLD.trashed_at IS NOT NEW.trashed_at OR OLD.library_id IS NOT NEW.library_id OR OLD.object_id IS NOT NEW.object_id
BEGIN
    INSERT INTO vector_outbox(object_id) VALUES (OLD.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
    INSERT INTO vector_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
`},
	// 15: the text read from photos (docs/architecture/photo-ocr.md). A
	// reading is derived, one per content object that copies share: its
	// document type, its whole text and how that ended (finish: stop, or
	// length or repetition for a text cut off), and its fields with their
	// checks as JSON. What members correct is user data per library and
	// object; it stays when the library turns reading off and when a new
	// model reads again. Each library can turn reading off, as with people.
	{Up: `
ALTER TABLE libraries ADD COLUMN texts INTEGER NOT NULL DEFAULT 1;

CREATE TABLE texts (
    object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    finish TEXT NOT NULL,
    fields TEXT NOT NULL,
    checks TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE text_corrections (
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    account TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (library_id, object_id, field)
);
`},
	// 16: corrections belong to the content object, whichever library a
	// member corrected it in, and the last one stands (ADR 0033). Each change
	// is kept, with who made it from which library: the library is kept by
	// its ID only, so that the change outlives it. No code wrote the
	// per-library corrections of 15, so the table is made anew. The handles
	// a member's assistant gets for sensitive values stand for one value of
	// one photo for that member.
	{Up: `
DROP TABLE text_corrections;

CREATE TABLE text_corrections (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    account TEXT NOT NULL,
    account_name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (object_id, field)
);

CREATE TABLE text_changes (
    id INTEGER PRIMARY KEY,
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    old_value TEXT NOT NULL,
    new_value TEXT NOT NULL,
    restored INTEGER NOT NULL,
    account TEXT NOT NULL,
    account_name TEXT NOT NULL,
    library_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX text_changes_by_object ON text_changes(object_id, id);

CREATE TABLE text_handles (
    handle TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (account, asset_id, key)
);
`},
	// 17: project grants of the montage center (ADR 0038 decision 3). A
	// member registers a project's videos while present; the montage center
	// then reaches them under the grant, and the Policy decides again on
	// every use. A grant is one per (owner, project); an asset leaves it when
	// it is purged. A revoked grant lets go of its assets and keeps only its
	// row, marked, until the owner's account is removed.
	{Up: `
CREATE TABLE montage_grants (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE (owner_user_id, project_id)
);

CREATE TABLE montage_grant_assets (
    grant_id TEXT NOT NULL REFERENCES montage_grants(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL,
    PRIMARY KEY (grant_id, asset_id)
);
CREATE INDEX montage_grant_assets_by_asset ON montage_grant_assets(asset_id);
`, Down: `
DROP TABLE montage_grant_assets;
DROP TABLE montage_grants;
`},
	// 18: the montage center's analysis of the videos its grants asked for
	// (ADR 0038 decision 4), starting with the window vectors
	// (montage-windows/v1). Results follow the content object; the vectors
	// stay here, the record, and reach the vector index through their own
	// outbox, as the image vectors do (ADR 0028 decision 1).
	// montage_objects says, per object, which analysis a grant asked for
	// and since when no grant has referred to it.
	{Up: `
CREATE TABLE montage_objects (
    object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    requested_at TEXT NOT NULL,
    unreferenced_since TEXT
);

CREATE TABLE video_windows (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    flat INTEGER NOT NULL,
    vector BLOB NOT NULL,
    identity TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_id, idx)
);
CREATE INDEX video_windows_by_created ON video_windows(created_at);

CREATE TABLE window_outbox (
    object_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1
);

CREATE TRIGGER video_windows_outbox_insert AFTER INSERT ON video_windows BEGIN
    INSERT INTO window_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER video_windows_outbox_update AFTER UPDATE ON video_windows BEGIN
    INSERT INTO window_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER video_windows_outbox_delete AFTER DELETE ON video_windows BEGIN
    INSERT INTO window_outbox(object_id) VALUES (OLD.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_window_outbox_insert AFTER INSERT ON assets
WHEN EXISTS (SELECT 1 FROM video_windows WHERE object_id = NEW.object_id)
BEGIN
    INSERT INTO window_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_window_outbox_delete AFTER DELETE ON assets
WHEN EXISTS (SELECT 1 FROM video_windows WHERE object_id = OLD.object_id)
BEGIN
    INSERT INTO window_outbox(object_id) VALUES (OLD.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER assets_window_outbox_update AFTER UPDATE OF trashed_at, library_id ON assets
WHEN (OLD.trashed_at IS NOT NEW.trashed_at OR OLD.library_id IS NOT NEW.library_id)
  AND EXISTS (SELECT 1 FROM video_windows WHERE object_id = NEW.object_id)
BEGIN
    INSERT INTO window_outbox(object_id) VALUES (NEW.object_id)
    ON CONFLICT(object_id) DO UPDATE SET version = version + 1;
END;
`, Down: `
DROP TRIGGER assets_window_outbox_update;
DROP TRIGGER assets_window_outbox_delete;
DROP TRIGGER assets_window_outbox_insert;
DROP TRIGGER video_windows_outbox_delete;
DROP TRIGGER video_windows_outbox_update;
DROP TRIGGER video_windows_outbox_insert;
DROP TABLE window_outbox;
DROP TABLE video_windows;
DROP TABLE montage_objects;
DELETE FROM jobs WHERE derivation LIKE 'montage-%';
DELETE FROM vector_index_state WHERE name = 'windows';
`},
	// 19: the montage analysis's cards and their quality
	// (montage-cards/v1, montage-quality/v1), cut and measured by the
	// montage compute Worker from the windows; per content object, like the
	// windows.
	{Up: `
CREATE TABLE montage_card_results (
    object_id TEXT PRIMARY KEY REFERENCES montage_objects(object_id) ON DELETE CASCADE,
    cards_identity TEXT NOT NULL,
    quality_identity TEXT NOT NULL DEFAULT ''
);

CREATE TABLE video_cards (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    card INTEGER NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    keyframes TEXT NOT NULL,
    identity TEXT NOT NULL,
    PRIMARY KEY (object_id, card)
);

CREATE TABLE video_card_quality (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    card INTEGER NOT NULL,
    result TEXT NOT NULL,
    identity TEXT NOT NULL,
    PRIMARY KEY (object_id, card)
);
`, Down: `
DROP TABLE video_card_quality;
DROP TABLE video_cards;
DROP TABLE montage_card_results;
DELETE FROM jobs WHERE derivation IN ('montage-cards/v1', 'montage-quality/v1');
`},
	// 20: the montage center's card descriptions (montage-describe/v1). A
	// card the reader could not describe keeps its error and no result.
	// millis is how long the description took, for the NAS's measurements.
	{Up: `
CREATE TABLE video_card_descriptions (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    card INTEGER NOT NULL,
    result TEXT,
    error TEXT NOT NULL DEFAULT '',
    identity TEXT NOT NULL,
    millis INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (object_id, card)
);
`, Down: `
DROP TABLE video_card_descriptions;
DELETE FROM jobs WHERE derivation = 'montage-describe/v1';
`},
	// 21: the films the montage center saved (ADR 0038): one per
	// (owner, version key), written with the film's asset, so that a save
	// cut short and tried again never makes a second film.
	{Up: `
CREATE TABLE montage_films (
    owner_user_id TEXT NOT NULL,
    version_key TEXT NOT NULL,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, version_key)
);
`, Down: `
DROP TABLE montage_films;
`},
	// 22: the release that wrote each card description. A description that
	// failed under another release is tried again (staleFailure); those
	// written before this step have none, so the first release with it
	// tries the failures it found once.
	{Up: `
ALTER TABLE video_card_descriptions ADD COLUMN written_release TEXT;
`, Down: `
ALTER TABLE video_card_descriptions DROP COLUMN written_release;
`},
	// 23: each card's beats (#676): the beat of each keyframe as JSON,
	// alike neighbours sharing one. Cards cut before it have none and are
	// cut again under the new cards identity.
	{Up: `
ALTER TABLE video_cards ADD COLUMN beats TEXT NOT NULL DEFAULT '';
`, Down: `
ALTER TABLE video_cards DROP COLUMN beats;
`},
	// 24: resumable uploads (tus, docs/specs/photo-library.md#断点续传) and
	// the original file's modification time, in Unix milliseconds, that a
	// browser sends with one. An upload keeps its result after it is done,
	// so the browser can ask which asset it became; asset_id has no foreign
	// key because the asset may be purged before the upload row expires.
	{Up: `
ALTER TABLE assets ADD COLUMN modified_ms INTEGER;
CREATE INDEX assets_file_key ON assets(library_id, name, modified_ms) WHERE modified_ms IS NOT NULL AND trashed_at IS NULL;
CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    directory_id TEXT,
    name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    modified_ms INTEGER,
    reuse INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK (state IN ('receiving', 'importing', 'done', 'failed')),
    asset_id TEXT,
    reused INTEGER NOT NULL DEFAULT 0,
    completed TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX uploads_by_update ON uploads(updated_at);
`, Down: `
DROP TABLE uploads;
DROP INDEX assets_file_key;
ALTER TABLE assets DROP COLUMN modified_ms;
`},
	// 25: an original whose GPS values the phone zeroed before uploading
	// (imagerender.EXIF.LocationRemoved). Objects imported before this step
	// keep 0 until the same bytes are uploaded again: the flag is only a
	// hint, and reading every original again to set it is not worth the
	// disk time.
	{Up: `
ALTER TABLE objects ADD COLUMN location_removed INTEGER NOT NULL DEFAULT 0;
`, Down: `
ALTER TABLE objects DROP COLUMN location_removed;
`},
	// 26: analysis call measurements and project-scoped upload receipts.
	{Up: `
ALTER TABLE uploads ADD COLUMN venus_project_id TEXT NOT NULL DEFAULT '';
CREATE INDEX uploads_venus_receipt ON uploads(user_id, venus_project_id, asset_id)
    WHERE venus_project_id <> '' AND state = 'done';
CREATE TABLE video_card_description_calls (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    card INTEGER NOT NULL,
    identity TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    millis INTEGER NOT NULL,
    retry INTEGER NOT NULL
);
CREATE INDEX video_card_description_calls_scope
    ON video_card_description_calls(object_id, identity, started_at);
CREATE INDEX video_card_description_calls_card
    ON video_card_description_calls(object_id, identity, card);
`, Down: "DROP TABLE video_card_description_calls; DROP INDEX uploads_venus_receipt; ALTER TABLE uploads DROP COLUMN venus_project_id"},
	// 27: a work can resume after its ordinary tus results have been pruned.
	{Up: `
CREATE TABLE venus_upload_receipts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    filename_sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    modified_ms INTEGER NOT NULL,
    completed_at TEXT NOT NULL
);
CREATE INDEX venus_upload_receipts_match ON venus_upload_receipts(user_id, project_id, asset_id, filename_sha256, size_bytes, modified_ms);
CREATE INDEX venus_upload_receipts_age ON venus_upload_receipts(completed_at);
CREATE TABLE venus_upload_receipt_epoch (created_at TEXT NOT NULL);
INSERT INTO venus_upload_receipt_epoch VALUES (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000000Z');
`, Down: "DROP TABLE venus_upload_receipts; DROP TABLE venus_upload_receipt_epoch"},
	// 28: NAS originals are not immutable blobs in objects/. Older releases
	// must not display their private references as ordinary album assets.
	{Up: `
CREATE TABLE venus_nas_sources (
    object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    unreferenced_since TEXT
);
`, Down: `
-- Downgrades run with foreign keys off. Remove the references and their
-- possible video-analysis results explicitly, preserving the album.
DELETE FROM montage_grant_assets WHERE asset_id IN (SELECT id FROM assets WHERE object_id IN (SELECT object_id FROM venus_nas_sources));
DELETE FROM video_card_descriptions WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM video_card_description_calls WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM video_card_quality WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM video_cards WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM video_windows WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM montage_card_results WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM montage_objects WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM jobs WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM derived_files WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM videos WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM assets WHERE object_id IN (SELECT object_id FROM venus_nas_sources);
DELETE FROM objects WHERE id IN (SELECT object_id FROM venus_nas_sources);
DROP TABLE venus_nas_sources;
`},
}

// migrationsWithoutDown counts the migrations released before migrations had
// Downs (ADR 0034).
const migrationsWithoutDown = 16

func openCatalog(path string) (*sql.DB, error) {
	db, err := sqlitedb.Open(path, sqlitedb.Options{Durable: true})
	if err != nil {
		return nil, err
	}
	if err := migrate(context.Background(), db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func migrate(ctx context.Context, db *sql.DB) error {
	var version int
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == 23 {
		if err := alignPreviewUploadStep(ctx, db); err != nil {
			return err
		}
	}
	if version == 25 || version == 26 {
		if err := alignVenusReceiptSteps(ctx, db, version); err != nil {
			return err
		}
	}
	return sqlitedb.Migrate(ctx, db, sqlitedb.Schema{Name: "the photo catalog", Steps: migrations, WithoutDown: migrationsWithoutDown})
}

// The Venus preview put receipts at steps 25 and 26, before it included
// the location step from main. Identify it by its recorded Down and move
// the steps without dropping the receipt rows or their original epoch.
func alignVenusReceiptSteps(ctx context.Context, db *sql.DB, version int) error {
	location, uploads, receipts := migrations[24], migrations[25], migrations[26]
	return sqlitedb.WithTx(ctx, db, func(tx *sql.Tx) error {
		var step25 string
		err := tx.QueryRowContext(ctx, "SELECT statements FROM schema_downgrades WHERE version = 25").Scan(&step25)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if version == 25 && step25 == "DROP TABLE video_card_description_calls" {
			return errors.New("the first Venus measurement preview requires its prior catalog backup or a fresh test volume")
		}
		if step25 != uploads.Down {
			return nil
		}
		if version == 26 {
			moved, err := tx.ExecContext(ctx, "UPDATE schema_downgrades SET version = 27 WHERE version = 26 AND statements = ?", receipts.Down)
			if err != nil {
				return err
			}
			if n, err := moved.RowsAffected(); err != nil || n != 1 {
				return errors.Join(errors.New("unrecognized Venus preview receipt migration"), err)
			}
		}
		if _, err := tx.ExecContext(ctx, "UPDATE schema_downgrades SET version = 26 WHERE version = 25"); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, location.Up); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO schema_downgrades(version, statements) VALUES (25, ?)", location.Down); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", version+1))
		return err
	})
}

// An early build of #785 recorded uploads at step 23 before beats took that
// number. Its stored reverse SQL identifies that schema. Keep the upload
// rows and record both steps atomically so an older release can undo them.
func alignPreviewUploadStep(ctx context.Context, db *sql.DB) error {
	beats, uploads := migrations[22], migrations[23]
	return sqlitedb.WithTx(ctx, db, func(tx *sql.Tx) error {
		moved, err := tx.ExecContext(ctx, `UPDATE schema_downgrades SET version = 24
			WHERE version = 23 AND statements = ? AND (SELECT user_version FROM pragma_user_version) = 23`, uploads.Down)
		if err != nil {
			return err
		}
		n, err := moved.RowsAffected()
		if err != nil || n == 0 {
			return err
		}
		if _, err := tx.ExecContext(ctx, beats.Up); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO schema_downgrades(version, statements) VALUES (23, ?)", beats.Down); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "PRAGMA user_version = 24")
		return err
	})
}

// timeLayout is how stored timestamps are read (sqlitedb.TimeLayout).
const timeLayout = sqlitedb.TimeLayout

func formatTime(value time.Time) string { return sqlitedb.FormatTime(value) }

func parseTime(value string) (time.Time, error) { return time.Parse(timeLayout, value) }

func (s *Service) randomID(prefix string) string { return prefix + ":" + s.randomHex() }

func (s *Service) randomHex() string {
	value := make([]byte, 16)
	if _, err := io.ReadFull(s.random, value); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value)
}

type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type rowScanner interface {
	Scan(...any) error
}

func (s *Service) audit(ctx context.Context, q queryer, actorID, action, resourceID, detail string) error {
	_, err := q.ExecContext(ctx,
		"INSERT INTO audit_events(id, actor_user_id, action, resource_type, resource_id, occurred_at, detail) VALUES(?,?,?,?,?,?,?)",
		s.randomID("audit"), actorID, action, "photo", resourceID, formatTime(s.now()), detail)
	return err
}

func (s *Service) ensureSharedLibrary() error {
	ctx := context.Background()
	err := s.db.QueryRowContext(ctx, "SELECT id FROM libraries WHERE kind = 'shared'").Scan(&s.sharedLibraryID)
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	s.sharedLibraryID = s.randomID("library")
	_, err = s.db.ExecContext(ctx, "INSERT INTO libraries(id, kind, created_at) VALUES(?, 'shared', ?)",
		s.sharedLibraryID, formatTime(s.now()))
	return err
}

// ensurePrivateLibrary returns the caller's private library, creating it on
// first use and keeping the owner's name current.
func (s *Service) ensurePrivateLibrary(ctx context.Context, p Principal) (library, error) {
	lib, err := s.privateLibrary(ctx, s.db, p.UserID)
	if errors.Is(err, ErrNotFound) {
		lib = library{id: s.randomID("library"), kind: LibraryKindPrivate, ownerUserID: p.UserID, ownerName: p.Username, createdAt: s.now().UTC()}
		if _, err := s.db.ExecContext(ctx,
			"INSERT INTO libraries(id, kind, owner_user_id, owner_name, created_at) VALUES(?, 'private', ?, ?, ?) ON CONFLICT DO NOTHING",
			lib.id, p.UserID, p.Username, formatTime(lib.createdAt)); err != nil {
			return library{}, err
		}
		return s.privateLibrary(ctx, s.db, p.UserID)
	}
	if err != nil || p.Username == "" || lib.ownerName == p.Username {
		return lib, err
	}
	if _, err := s.db.ExecContext(ctx, "UPDATE libraries SET owner_name = ? WHERE id = ?", p.Username, lib.id); err != nil {
		return library{}, err
	}
	lib.ownerName = p.Username
	return lib, nil
}

// ownLibrary returns the caller's private library and whether it has one. A
// member's own request creates it on first use; the member's assistant only
// reads, so until the member has opened the photo library it has none.
func (s *Service) ownLibrary(ctx context.Context, p Principal) (library, bool, error) {
	if !p.Assistant {
		lib, err := s.ensurePrivateLibrary(ctx, p)
		return lib, err == nil, err
	}
	lib, err := s.privateLibrary(ctx, s.db, p.UserID)
	if errors.Is(err, ErrNotFound) {
		return library{}, false, nil
	}
	return lib, err == nil, err
}

type library struct {
	id          string
	kind        LibraryKind
	ownerUserID string
	ownerName   string
	createdAt   time.Time
}

const libraryColumns = "id, kind, IFNULL(owner_user_id, ''), owner_name, created_at"

func scanLibrary(row rowScanner) (library, error) {
	var lib library
	var createdAt string
	if err := row.Scan(&lib.id, &lib.kind, &lib.ownerUserID, &lib.ownerName, &createdAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return library{}, ErrNotFound
		}
		return library{}, err
	}
	parsed, err := parseTime(createdAt)
	if err != nil {
		return library{}, err
	}
	lib.createdAt = parsed
	return lib, nil
}

func (s *Service) privateLibrary(ctx context.Context, q queryer, userID string) (library, error) {
	return scanLibrary(q.QueryRowContext(ctx,
		"SELECT "+libraryColumns+" FROM libraries WHERE kind = 'private' AND owner_user_id = ?", userID))
}

func (s *Service) libraryByID(ctx context.Context, q queryer, libraryID string) (library, error) {
	return scanLibrary(q.QueryRowContext(ctx, "SELECT "+libraryColumns+" FROM libraries WHERE id = ?", libraryID))
}

// assetSelect reads an asset with its library. The duplicate role is derived
// from the non-trashed assets of the same library that share its original.
const assetSelect = `
SELECT a.id, a.library_id, IFNULL(a.directory_id, ''), a.name, o.media_type, o.size_bytes,
       a.uploaded_by, a.imported_at, IFNULL(a.trashed_at, ''), IFNULL(a.trashed_by, ''),
       IFNULL(a.purge_after, ''), IFNULL(a.taken_at, ''), o.width, o.height, o.orientation,
       CASE
         WHEN EXISTS (SELECT 1 FROM derived_files f WHERE f.object_id = a.object_id AND f.derivation = '` + thumbnailDerivation + `') THEN 'ready'
         WHEN EXISTS (SELECT 1 FROM jobs j WHERE j.object_id = a.object_id AND j.derivation = '` + thumbnailDerivation + `'
                      AND j.state = 'failed') THEN 'failed'
         ELSE 'pending'
       END,
       CASE
         WHEN a.trashed_at IS NOT NULL THEN ''
         WHEN NOT EXISTS (SELECT 1 FROM assets d WHERE d.object_id = a.object_id AND IFNULL(d.motion_object_id, '') = IFNULL(a.motion_object_id, '') AND d.library_id = a.library_id
                          AND d.id <> a.id AND d.trashed_at IS NULL) THEN ''
         WHEN EXISTS (SELECT 1 FROM assets d WHERE d.object_id = a.object_id AND IFNULL(d.motion_object_id, '') = IFNULL(a.motion_object_id, '') AND d.library_id = a.library_id
                      AND d.trashed_at IS NULL
                      AND (d.imported_at < a.imported_at OR (d.imported_at = a.imported_at AND d.id < a.id))) THEN 'duplicate'
         ELSE 'first'
       END,
       a.object_id, IFNULL(a.motion_object_id, ''), a.motion_name, a.motion_kind, a.motion_duration,
       a.motion_object_id IS NULL AND IFNULL(o.live_id, '') <> '', IFNULL(v.duration, -1),
       o.location_removed, l.kind, IFNULL(l.owner_user_id, ''), l.created_at
FROM assets a
JOIN objects o ON o.id = a.object_id
JOIN libraries l ON l.id = a.library_id
LEFT JOIN videos v ON v.object_id = a.object_id`

type assetRecord struct {
	Asset
	// orientation is the EXIF orientation of the original (1 when upright).
	orientation    int
	objectID       string
	motionObjectID string
	motionName     string
	library        library
}

func scanAsset(row rowScanner) (assetRecord, error) {
	var record assetRecord
	var importedAt, trashedAt, trashedBy, purgeAfter, takenAt, libraryCreatedAt string
	var duplicate, thumbnail string
	var metadata photoMetadata
	var motion Motion
	var video Video
	if err := row.Scan(&record.ID, &record.LibraryID, &record.DirectoryID, &record.Name, &record.MediaType,
		&record.SizeBytes, &record.UploadedBy, &importedAt, &trashedAt, &trashedBy, &purgeAfter,
		&takenAt, &metadata.width, &metadata.height, &metadata.orientation, &thumbnail, &duplicate,
		&record.objectID, &record.motionObjectID, &record.motionName, &motion.Kind, &motion.Duration,
		&record.LiveVideoMissing, &video.Duration, &record.LocationRemoved, &record.library.kind, &record.library.ownerUserID, &libraryCreatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return assetRecord{}, ErrNotFound
		}
		return assetRecord{}, err
	}
	if record.motionObjectID != "" {
		record.Motion = &motion
	}
	if video.Duration >= 0 {
		record.Video = &video
	}
	record.Duplicate = DuplicateRole(duplicate)
	record.Thumbnail = ThumbnailState(thumbnail)
	record.Width, record.Height = metadata.displaySize()
	record.orientation = metadata.orientation
	record.library.id = record.LibraryID
	var err error
	if record.ImportedAt, err = parseTime(importedAt); err != nil {
		return assetRecord{}, err
	}
	if takenAt != "" {
		parsed, err := parseTime(takenAt)
		if err != nil {
			return assetRecord{}, err
		}
		record.TakenAt = &parsed
	}
	if record.library.createdAt, err = parseTime(libraryCreatedAt); err != nil {
		return assetRecord{}, err
	}
	if trashedAt != "" {
		trash := &TrashState{TrashedBy: trashedBy}
		if trash.TrashedAt, err = parseTime(trashedAt); err != nil {
			return assetRecord{}, err
		}
		if trash.PurgeAfter, err = parseTime(purgeAfter); err != nil {
			return assetRecord{}, err
		}
		record.Trash = trash
	}
	return record, nil
}

func (s *Service) assetByID(ctx context.Context, q queryer, assetID string) (assetRecord, error) {
	return scanAsset(q.QueryRowContext(ctx, assetSelect+" WHERE a.id = ?", assetID))
}

func (s *Service) queryAssets(ctx context.Context, q queryer, where string, args ...any) ([]assetRecord, error) {
	rows, err := q.QueryContext(ctx, assetSelect+" "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var records []assetRecord
	for rows.Next() {
		record, err := scanAsset(rows)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

type directoryRecord struct {
	Directory
	library library
}

const directorySelect = `
SELECT d.id, d.library_id, IFNULL(d.parent_id, ''), d.name, d.created_by, d.created_at,
       l.kind, IFNULL(l.owner_user_id, ''), l.created_at
FROM directories d
JOIN libraries l ON l.id = d.library_id`

func scanDirectory(row rowScanner) (directoryRecord, error) {
	var record directoryRecord
	var createdAt, libraryCreatedAt string
	if err := row.Scan(&record.ID, &record.LibraryID, &record.ParentID, &record.Name, &record.CreatedBy, &createdAt,
		&record.library.kind, &record.library.ownerUserID, &libraryCreatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return directoryRecord{}, ErrNotFound
		}
		return directoryRecord{}, err
	}
	record.library.id = record.LibraryID
	var err error
	if record.CreatedAt, err = parseTime(createdAt); err != nil {
		return directoryRecord{}, err
	}
	if record.library.createdAt, err = parseTime(libraryCreatedAt); err != nil {
		return directoryRecord{}, err
	}
	return record, nil
}

func (s *Service) directoryByID(ctx context.Context, q queryer, directoryID string) (directoryRecord, error) {
	return scanDirectory(q.QueryRowContext(ctx, directorySelect+" WHERE d.id = ?", directoryID))
}

func (s *Service) withTx(ctx context.Context, fn func(*sql.Tx) error) error {
	return sqlitedb.WithTx(ctx, s.db, fn)
}

// catalogState changes with every row the Catalog gains, loses or updates: the
// rows this service's one connection has written, and SQLite's mark of other
// connections' commits. Taken before a costly read, it tells later whether the
// read would still find the same. The zero value is no state of any Catalog.
type catalogState struct{ written, others int64 }

func (s *Service) catalogState(ctx context.Context) (catalogState, error) {
	var state catalogState
	err := s.db.QueryRowContext(ctx, "SELECT total_changes(), data_version FROM pragma_data_version").Scan(&state.written, &state.others)
	return state, err
}
