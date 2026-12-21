package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// AppleTIFFID and JPEGAPP1 expose the hand-written Exif readers to their fuzz
// test; imagemeta drops Apple's ContentIdentifier (see appleContentID).
var (
	AppleTIFFID = appleTIFFID
	JPEGAPP1    = jpegAPP1
)

// SetPressureRecheck shortens how soon RunAI looks again after a pressure
// pause, for tests; the returned function restores it.
func SetPressureRecheck(d time.Duration) (restore func()) {
	previous := pressureRecheck
	pressureRecheck = d
	return func() { pressureRecheck = previous }
}

// CheckRunning reports whether RunVectorCheck is taking searches.
func (s *Service) CheckRunning() bool { return s.checking.Load() }

// SetIndexOverfetch sets how many more objects than it needs ranking first
// asks the index for, and returns a function that restores it.
func SetIndexOverfetch(n int) func() {
	previous := indexOverfetch
	indexOverfetch = n
	return func() { indexOverfetch = previous }
}

// UseVectorIndex makes ranking read index, or the Catalog alone when it is
// nil, as Options.Vectors would.
func UseVectorIndex(s *Service, index VectorIndex) { s.vectors = index }

// VectorSyncBackoff is how long vector sync waits after failures in a row.
func VectorSyncBackoff(idle time.Duration, failures int) time.Duration {
	return vectorSyncBackoff(idle, failures)
}

// QueueWindows queues object for the window index, as its triggers do.
func (s *Service) QueueWindows(ctx context.Context, object string) error {
	_, err := s.db.ExecContext(ctx, "INSERT INTO window_outbox(object_id) VALUES (?)", object)
	return err
}

// QueueDescribe queues the card descriptions of object as the quality step
// of #556 will once it is done, for tests that stand in for it.
func (s *Service) QueueDescribe(ctx context.Context, object string) error {
	return s.withTx(ctx, func(tx *sql.Tx) error { return s.queueDescribe(ctx, tx, object) })
}

// WaitUploads waits for the imports of resumable uploads already started.
func (s *Service) WaitUploads() { s.uploadWork.Wait() }

// SetUploadState puts an upload in state, as a stop during its import
// leaves it.
func (s *Service) SetUploadState(ctx context.Context, id, state string) error {
	_, err := s.db.ExecContext(ctx, "UPDATE uploads SET state = ? WHERE id = ?", state, id)
	return err
}

// SetMaxUploadResults lowers how many finished upload results a member
// keeps, and returns a function that restores it.
func SetMaxUploadResults(n int) func() {
	previous := maxUploadResults
	maxUploadResults = n
	return func() { maxUploadResults = previous }
}

// HoldImports takes every import slot, as long imports would, and returns a
// function that frees them.
func (s *Service) HoldImports() (release func()) {
	s.imports.mu.Lock()
	s.imports.running += importSlots
	s.imports.mu.Unlock()
	return func() {
		s.imports.mu.Lock()
		s.imports.running -= importSlots
		s.imports.mu.Unlock()
		s.startImports()
	}
}

// ImportsInLine reports how many uploads wait for an import slot and how many
// hold one.
func (s *Service) ImportsInLine() (waiting, running int) {
	s.imports.mu.Lock()
	defer s.imports.mu.Unlock()
	return len(s.imports.waiting), s.imports.running
}

// SetAfterUploadImport runs f once each import returns, before its result is
// recorded, and returns a function that removes it.
func SetAfterUploadImport(f func(uploadID string)) func() {
	afterUploadImport = f
	return func() { afterUploadImport = nil }
}

// AssetLocation is where the Catalog says an asset's original was taken.
func (s *Service) AssetLocation(ctx context.Context, assetID string) (latitude, longitude float64, ok bool, err error) {
	var objectID string
	if err := s.db.QueryRowContext(ctx, `SELECT object_id FROM assets WHERE id = ?`, assetID).Scan(&objectID); err != nil {
		return 0, 0, false, err
	}
	location, ok, err := s.objectLocation(ctx, s.db, objectID)
	return location.Latitude, location.Longitude, ok, err
}

// ForgetLocation makes an asset's original look imported before migration
// 26, or, with missing, also takes its original away.
func (s *Service) ForgetLocation(ctx context.Context, assetID string, missing bool) error {
	var objectID string
	if err := s.db.QueryRowContext(ctx, `SELECT object_id FROM assets WHERE id = ?`, assetID).Scan(&objectID); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE objects SET latitude = NULL, longitude = NULL, location_read = 0 WHERE id = ?`, objectID); err != nil {
		return err
	}
	if missing {
		return s.removeObject(objectID)
	}
	return nil
}

// MemorySignals is what the Catalog holds of an asset's memory signals: the
// model and the values' JSON, or ok false without a row.
func (s *Service) MemorySignals(ctx context.Context, assetID string) (model, values string, ok bool, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT p.model, p."values" FROM photo_signals p JOIN assets a ON a.object_id = p.object_id
WHERE a.id = ? AND p.derivation = ?`, assetID, s.memories.Version).Scan(&model, &values)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	return model, values, err == nil, err
}

// PixelSignals is what the Catalog holds of an asset's Worker signals.
func (s *Service) PixelSignals(ctx context.Context, assetID string) (model, values string, ok bool, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT p.model, p."values" FROM photo_signals p JOIN assets a ON a.object_id = p.object_id
WHERE a.id = ? AND p.derivation = ?`, assetID, signalsDerivation).Scan(&model, &values)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	return model, values, err == nil, err
}

// StoryRow is one row of the memories' stories, for the tests.
type StoryRow struct {
	Key, Kind, Cover string
	Shown            bool
	Picks            []string
}

// Stories is what the Catalog holds of a library's stories on a day.
func (s *Service) Stories(ctx context.Context, library, day string) ([]StoryRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT story_key, kind, cover_asset_id, shown, picks FROM stories
WHERE library_id = ? AND day = ? ORDER BY story_key`, library, day)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []StoryRow
	for rows.Next() {
		var r StoryRow
		var picks string
		if err := rows.Scan(&r.Key, &r.Kind, &r.Cover, &r.Shown, &picks); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(picks), &r.Picks); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// PutStory stores a chosen story of a library's day, as the daily pass
// would, for kinds a test cannot make from its photos.
func (s *Service) PutStory(ctx context.Context, library, day, key, kind string, picks []string) error {
	data, err := json.Marshal(picks)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO stories(library_id, day, story_key, kind, shown, anchor_date, picks,
       cover_asset_id, score, content, candidates, created_at) VALUES(?, ?, ?, ?, 1, ?, ?, ?, 1, 1, ?, ?)`,
		library, day, key, kind, day, string(data), picks[0], len(picks), formatTime(s.now()))
	return err
}

// AddPersonFace puts a face of a person of the asset's library in the
// asset's photo, founding the person when it is new, as clustering would.
func (s *Service) AddPersonFace(ctx context.Context, assetID, personID string, hidden bool) error {
	var object, library string
	if err := s.db.QueryRowContext(ctx, `SELECT object_id, library_id FROM assets WHERE id = ?`, assetID).Scan(&object, &library); err != nil {
		return err
	}
	occurrence := "occ:" + assetID + ":" + personID
	if _, err := s.db.ExecContext(ctx, `INSERT INTO people(id, library_id, kind, name, hidden, created_at, updated_at)
VALUES(?, ?, 'person', ?, ?, '', '') ON CONFLICT(id) DO UPDATE SET hidden = excluded.hidden`, personID, library, personID, hidden); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO occurrences(id, object_id, derivation, ordinal, kind, model, box, score, vector, created_at)
VALUES(?, ?, ?, (SELECT COUNT(*) FROM occurrences WHERE object_id = ?), 'face', 'm', ?, 0.9, x'00', '')`,
		occurrence, object, facesDerivation, object, encodeFractions([]float32{0.2, 0.2, 0.6, 0.6})); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO person_occurrences(library_id, occurrence_id, person_id, source, created_at)
VALUES(?, ?, ?, 'auto', '')`, library, occurrence, personID)
	return err
}

// SetNudityScore stores pixel signals for the asset's photo whose nudity
// classifier gives score, as the Worker would.
func (s *Service) SetNudityScore(ctx context.Context, assetID string, score float64) error {
	values, err := json.Marshal(PixelSignals{PHash: "0000000000000000", NSFW: map[string]float64{"marqo": score}})
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO photo_signals(object_id, derivation, model, "values", created_at)
SELECT object_id, ?, 'test', ?, '' FROM assets WHERE id = ?
ON CONFLICT(object_id, derivation) DO UPDATE SET "values" = excluded."values"`, signalsDerivation, string(values), assetID)
	return err
}

// SetPersonHidden hides or shows a person of the library.
func (s *Service) SetPersonHidden(ctx context.Context, personID string, hidden bool) error {
	_, err := s.db.ExecContext(ctx, `UPDATE people SET hidden = ? WHERE id = ?`, hidden, personID)
	return err
}

// StoryTitle is the stored title of a library's story: the title, where it
// came from and why it is the template.
func (s *Service) StoryTitle(ctx context.Context, library, key string) (title, source, why string, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT title, source, error FROM story_titles WHERE library_id = ? AND story_key = ?`,
		library, key).Scan(&title, &source, &why)
	return title, source, why, err
}

// PutStoryTitle stores local AI's title of a story PutStory stored, naming
// no one.
func (s *Service) PutStoryTitle(ctx context.Context, library, key, title string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO story_titles(library_id, story_key, facts, title, source, identity, created_at)
VALUES(?, ?, '', ?, 'model', 'test', ?)`, library, key, title, formatTime(s.now()))
	return err
}

// ForgetStoryTitles deletes every stored title, so that the reader titles
// today's stories again.
func (s *Service) ForgetStoryTitles(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM story_titles`)
	return err
}

// RunLibraryMemoriesAnyway runs a library's pass for today as if it had
// started before memories were turned off.
func (s *Service) RunLibraryMemoriesAnyway(ctx context.Context, library string) error {
	return s.runLibraryMemories(ctx, library, memories.DateOf(s.now().In(s.location)))
}

// MemoryActivity counts a library's views and its actions of each kind.
func (s *Service) MemoryActivity(ctx context.Context, library string) (views int, actions map[string]int, err error) {
	if err = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM story_views WHERE library_id = ?`, library).Scan(&views); err != nil {
		return 0, nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT kind, COUNT(*) FROM story_actions WHERE library_id = ? GROUP BY kind`, library)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = rows.Close() }()
	actions = map[string]int{}
	for rows.Next() {
		var kind string
		var n int
		if err := rows.Scan(&kind, &n); err != nil {
			return 0, nil, err
		}
		actions[kind] = n
	}
	return views, actions, rows.Err()
}

// SetMemoryLearning turns the memories' learning on or off ahead of the
// product.
func (s *Service) SetMemoryLearning(on bool) { s.memoryLearn = on }

// MemoryLearning is what the learning reads of a library before today, and
// how many of the pass's photos got a preference score.
func (s *Service) MemoryLearning(ctx context.Context, library string) (*memories.Learning, int, error) {
	today := memories.DateOf(s.now().In(s.location))
	photos, objectOf, err := s.memoryPhotos(ctx, library, nil)
	if err != nil {
		return nil, 0, err
	}
	learning, err := s.memoryLearning(ctx, library, today, objectOf)
	if err != nil {
		return nil, 0, err
	}
	if err := s.memoryFeedback(ctx, photos, objectOf, learning.Preference); err != nil {
		return nil, 0, err
	}
	scored := 0
	for _, p := range photos {
		if p.Feedback != nil {
			scored++
		}
	}
	return learning, scored, nil
}
