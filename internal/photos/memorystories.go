package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The memories' daily pass (docs/architecture/photo-memories.md#每天一遍):
// once a day per library, after 04:00 local time, the photo service reads
// what the Catalog holds of the library's photos, runs memories.Prepare and
// Day, and stores the day's stories with the history the next day reads.

const (
	// MemoryStoryDays is how long the stories' history is kept: the year
	// the cooldowns look back on, with a margin.
	MemoryStoryDays = 400
	// memoryFrom and memoryUntil bound the hours of the day a library's
	// pass may run, local time: a day starts at 04:00 (R2), and a pass that
	// could not run by noon keeps the day before's stories.
	memoryFrom, memoryUntil = 4, 12
	dayLayout               = "2006-01-02"
)

// RunMemories runs the day's pass of every library that has not run today,
// while it is between 04:00 and noon local time, and returns how many ran.
// A library that has no stories to keep, because it never ran or memories
// were just turned on again, runs after noon too; before 04:00 the day has
// not begun. admit is asked before each library; when it says no (the
// machine is busy) the rest wait for the next call. A library that fails is
// left for the next call too.
func (s *Service) RunMemories(ctx context.Context, admit func() bool) (int, error) {
	local := s.now().In(s.location)
	if local.Hour() < memoryFrom {
		return 0, nil
	}
	inHours := local.Hour() < memoryUntil
	today := memories.DateOf(local)
	day := today.Format(dayLayout)
	libraries, err := s.strings(ctx, `SELECT id FROM libraries WHERE memories = 1 AND NOT EXISTS
(SELECT 1 FROM memory_runs r WHERE r.library_id = libraries.id AND (r.day = ? OR NOT ?)) ORDER BY id`, day, inHours)
	if err != nil {
		return 0, err
	}
	ran := 0
	var failed error
	for _, library := range libraries {
		if ctx.Err() != nil {
			return ran, ctx.Err()
		}
		if admit != nil && !admit() {
			break
		}
		if err := s.runLibraryMemories(ctx, library, today); err != nil {
			failed = errors.Join(failed, fmt.Errorf("library %s: %w", library, err))
			continue
		}
		ran++
	}
	return ran, failed
}

// runLibraryMemories runs one library's pass for today and stores it.
func (s *Service) runLibraryMemories(ctx context.Context, library string, today memories.Date) error {
	photos, objectOf, err := s.memoryPhotos(ctx, library, nil)
	if err != nil {
		return err
	}
	history, err := s.memoryHistory(ctx, library, today)
	if err != nil {
		return err
	}
	opts := s.memoryOptions()
	if opts.Learn {
		if history.Learning, err = s.memoryLearning(ctx, library, today, objectOf); err != nil {
			return err
		}
		if err := s.memoryFeedback(ctx, photos, objectOf, history.Learning.Preference); err != nil {
			return err
		}
	}
	prepared := memories.Prepare(photos, s.places, opts, s.memoryVectorLoader(ctx, objectOf))
	chosen, cooled := prepared.Day(today, history)
	if err := prepared.Err(); err != nil {
		return err
	}
	facts := make(map[string]string, len(chosen))
	for _, story := range chosen {
		data, err := json.Marshal(prepared.TitleFacts(story))
		if err != nil {
			return err
		}
		facts[story.Key] = string(data)
	}
	places, err := json.Marshal(prepared.PlaceNames())
	if err != nil {
		return err
	}
	return s.writeStories(ctx, library, today, chosen, cooled, facts, string(places))
}

// memoryPhotos is what the pass knows of a library's photos: the ones in
// the trash, videos, S3's screenshots and documents, S7's sensitive
// pictures and photos with a hidden person are left out. objectOf maps
// each photo (asset ID) to its content object, whose vector it reads.
// only, when not nil, keeps just those assets (SelectSpan).
func (s *Service) memoryPhotos(ctx context.Context, library string, only map[string]bool) ([]*memories.Photo, map[string]string, error) {
	var peopleOn bool
	if err := s.db.QueryRowContext(ctx, `SELECT people FROM libraries WHERE id = ?`, library).Scan(&peopleOn); err != nil {
		return nil, nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT a.id, a.object_id, a.name, IFNULL(a.taken_at, ''), o.media_type, o.width,
       o.height, o.orientation, o.latitude, o.longitude, IFNULL(v.model, ''), IFNULL(v."values", ''), IFNULL(x."values", '')
FROM assets a JOIN objects o ON o.id = a.object_id
LEFT JOIN photo_signals v ON v.object_id = a.object_id AND v.derivation = ?
LEFT JOIN photo_signals x ON x.object_id = a.object_id AND x.derivation = ?
WHERE a.library_id = ? AND a.trashed_at IS NULL AND o.media_type LIKE 'image/%' AND `+inLocalAI("a.object_id")+`
ORDER BY a.id`, s.memories.Version, signalsDerivation, library)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	type read struct {
		photo  *memories.Photo
		object string
		blinks []*float64
	}
	var all []read
	for rows.Next() {
		var r read
		var takenAt, mediaType, model, vectorValues, pixelValues string
		var width, height, orientation int
		var lat, lon sql.NullFloat64
		r.photo = &memories.Photo{}
		if err := rows.Scan(&r.photo.Key, &r.object, &r.photo.Name, &takenAt, &mediaType, &width, &height, &orientation,
			&lat, &lon, &model, &vectorValues, &pixelValues); err != nil {
			return nil, nil, err
		}
		if only != nil && !only[r.photo.Key] {
			continue
		}
		p := r.photo
		if orientation >= 5 {
			width, height = height, width
		}
		p.Width, p.Height = width, height
		if takenAt != "" {
			if taken, err := parseTime(takenAt); err == nil {
				wall := taken.In(s.location)
				p.TakenAt = time.Date(wall.Year(), wall.Month(), wall.Day(), wall.Hour(), wall.Minute(), wall.Second(),
					wall.Nanosecond(), time.UTC)
			}
		}
		if lat.Valid && lon.Valid {
			p.Lat, p.Lon = &lat.Float64, &lon.Float64
		}
		if memories.Screenshot(p.Name, mediaType, p.Timed(), width, height) {
			continue // S3
		}
		if model == s.memories.Model && vectorValues != "" {
			var values memories.Values
			if json.Unmarshal([]byte(vectorValues), &values) == nil {
				if s.memories.Blocked(values) != "" {
					continue // S3's documents, S7's first path
				}
				p.Importance, p.Document, p.Aesthetic = values.Importance, values.Document, values.Aesthetic
			}
		}
		if pixelValues != "" {
			var pixels PixelSignals
			if json.Unmarshal([]byte(pixelValues), &pixels) == nil {
				if slices.ContainsFunc(mapValues(pixels.NSFW), func(v float64) bool { return v >= memories.ClassifierLine }) {
					continue // S7's classifiers
				}
				p.Sharpness, p.ClippedHigh, p.ClippedLow = &pixels.SharpnessTiles, &pixels.ClippedHigh, &pixels.ClippedLow
				if hash, err := strconv.ParseUint(pixels.PHash, 16, 64); err == nil {
					p.PHash = &hash
				}
				r.blinks = pixels.Blink
			}
		}
		all = append(all, r)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, nil, err
	}
	objects := make([]string, 0, len(all))
	for _, r := range all {
		objects = append(objects, r.object)
	}
	var faces map[string][]memoryFace
	var hiding map[string]bool
	if peopleOn {
		if faces, hiding, err = s.memoryFaces(ctx, library); err != nil {
			return nil, nil, err
		}
	}
	themes, err := s.memoryThemes(ctx, library, objects)
	if err != nil {
		return nil, nil, err
	}
	var photos []*memories.Photo
	objectOf := make(map[string]string, len(all))
	for _, r := range all {
		if hiding[r.object] {
			continue // a hidden person is out of every story (D4)
		}
		p := r.photo
		for _, f := range faces[r.object] {
			f.X, f.Y, f.W, f.H = f.X*float64(p.Width), f.Y*float64(p.Height), f.W*float64(p.Width), f.H*float64(p.Height)
			if f.Kind == OccurrenceFace && f.ordinal < len(r.blinks) {
				f.Blink = r.blinks[f.ordinal]
			}
			p.Faces = append(p.Faces, f.Face)
		}
		p.Labels = themes[p.Key]
		photos = append(photos, p)
		objectOf[p.Key] = r.object
	}
	return photos, objectOf, nil
}

func mapValues(m map[string]float64) []float64 {
	out := make([]float64, 0, len(m))
	for _, v := range m {
		out = append(out, v)
	}
	return out
}

// memoryFace is a face as the Catalog holds it: its box in fractions of the
// upright picture, and its place among the faces the signals' blinks follow.
type memoryFace struct {
	memories.Face
	ordinal int
}

// memoryFaces reads the faces and pets of a library's photos by content
// object, with whom the library placed them, and the objects that show a
// person the library hid.
func (s *Service) memoryFaces(ctx context.Context, library string) (map[string][]memoryFace, map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT oc.object_id, oc.ordinal, oc.kind, oc.box, IFNULL(pe.id, ''), IFNULL(pe.name, ''),
       IFNULL(pe.hidden, 0)
FROM occurrences oc
LEFT JOIN person_occurrences po ON po.occurrence_id = oc.id AND po.library_id = ?
LEFT JOIN people pe ON pe.id = po.person_id
WHERE oc.derivation IN (?, ?) AND oc.object_id IN (SELECT object_id FROM assets WHERE library_id = ? AND trashed_at IS NULL)
ORDER BY oc.object_id, oc.derivation, oc.ordinal`, library, facesDerivation, petsDerivation, library)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	faces := map[string][]memoryFace{}
	hiding := map[string]bool{}
	for rows.Next() {
		var object, kind, person, name string
		var ordinal int
		var box []byte
		var hidden bool
		if err := rows.Scan(&object, &ordinal, &kind, &box, &person, &name, &hidden); err != nil {
			return nil, nil, err
		}
		if hidden {
			hiding[object] = true
		}
		corners, err := decodeFractions(box, 4)
		if err != nil {
			continue
		}
		face := memories.Face{
			X: float64(corners[0]), Y: float64(corners[1]), W: float64(corners[2] - corners[0]), H: float64(corners[3] - corners[1]),
			Person: person, Named: name != "", Hidden: hidden, Kind: kind,
		}
		faces[object] = append(faces[object], memoryFace{Face: face, ordinal: ordinal})
	}
	return faces, hiding, errors.Join(rows.Err(), rows.Close())
}

// memoryThemes is R4's labels of a library's photos by asset ID: the
// calibrated labels of memories.Themes the AI page shows them under, less
// the ones a member took them out of. Before the label vectors are in the
// Catalog there are none.
func (s *Service) memoryThemes(ctx context.Context, library string, objects []string) (map[string][]string, error) {
	vectors, err := s.labelVectors(ctx)
	if err != nil || vectors == nil || len(objects) == 0 {
		return nil, err
	}
	var themes []string
	var queries []thresholdQuery
	for _, theme := range memories.Themes {
		if floor, ok := s.labels.Thresholds[theme]; ok && vectors[theme] != nil {
			themes = append(themes, theme)
			queries = append(queries, thresholdQuery{vector: vectors[theme], floor: floor})
		}
	}
	found, err := s.above(ctx, s.labels.Model, []string{library}, objects, queries, false)
	if err != nil {
		return nil, err
	}
	hiding, err := s.strings(ctx, `SELECT c.asset_id || char(31) || c.label_id FROM ai_tag_corrections c
JOIN assets a ON a.id = c.asset_id WHERE a.library_id = ?`, library)
	if err != nil {
		return nil, err
	}
	hidden := make(map[string]bool, len(hiding))
	for _, pair := range hiding {
		hidden[pair] = true
	}
	assets, err := s.db.QueryContext(ctx, `SELECT id, object_id FROM assets WHERE library_id = ? AND trashed_at IS NULL`, library)
	if err != nil {
		return nil, err
	}
	defer assets.Close()
	out := map[string][]string{}
	for assets.Next() {
		var asset, object string
		if err := assets.Scan(&asset, &object); err != nil {
			return nil, err
		}
		for i, theme := range themes {
			if _, ok := found[i][object]; ok && !hidden[asset+"\x1f"+theme] {
				out[asset] = append(out[asset], theme)
			}
		}
	}
	return out, errors.Join(assets.Err(), assets.Close())
}

// blockedForMemories is which of the content objects the daily pass would
// leave out now for their signals: S3's documents and S7's sensitive
// pictures. A signal can arrive after a story was made, so every read
// checks again.
func (s *Service) blockedForMemories(ctx context.Context, objects []string) (map[string]bool, error) {
	blocked := map[string]bool{}
	if len(objects) == 0 {
		return blocked, nil
	}
	args := []any{s.memories.Version, signalsDerivation}
	for _, object := range objects {
		args = append(args, object)
	}
	err := s.eachRow(ctx, `SELECT object_id, derivation, model, "values" FROM photo_signals
WHERE derivation IN (?, ?) AND object_id IN (`+sqlitedb.Placeholders(len(objects))+`)`, args, func(rows *sql.Rows) error {
		var object, derivation, model, values string
		if err := rows.Scan(&object, &derivation, &model, &values); err != nil {
			return err
		}
		if derivation == signalsDerivation {
			var pixels PixelSignals
			if json.Unmarshal([]byte(values), &pixels) == nil &&
				slices.ContainsFunc(mapValues(pixels.NSFW), func(v float64) bool { return v >= memories.ClassifierLine }) {
				blocked[object] = true
			}
			return nil
		}
		var scores memories.Values
		if model == s.memories.Model && json.Unmarshal([]byte(values), &scores) == nil && s.memories.Blocked(scores) != "" {
			blocked[object] = true
		}
		return nil
	})
	return blocked, err
}

// memoryVectorLoader reads image vectors a batch at a time, L2-normalised.
func (s *Service) memoryVectorLoader(ctx context.Context, objectOf map[string]string) memories.VectorLoader {
	return func(photos []*memories.Photo) error {
		for start := 0; start < len(photos); start += 500 {
			if err := s.loadMemoryVectors(ctx, objectOf, photos[start:min(start+500, len(photos))]); err != nil {
				return err
			}
		}
		return nil
	}
}

// loadMemoryVectors reads one batch of the photos' vectors.
func (s *Service) loadMemoryVectors(ctx context.Context, objectOf map[string]string, batch []*memories.Photo) error {
	byObject := map[string][]*memories.Photo{}
	args := []any{embeddingDerivation}
	for _, p := range batch {
		object := objectOf[p.Key]
		if _, ok := byObject[object]; !ok {
			args = append(args, object)
		}
		byObject[object] = append(byObject[object], p)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT object_id, vector FROM embeddings WHERE derivation = ? AND object_id IN (`+
		sqlitedb.Placeholders(len(args)-1)+`)`, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var object string
		var encoded []byte
		if err := rows.Scan(&object, &encoded); err != nil {
			return err
		}
		vector := normalizedVector(decodeVector(encoded))
		for _, p := range byObject[object] {
			p.Vector = vector
		}
	}
	return errors.Join(rows.Err(), rows.Close())
}

func normalizedVector(v []float32) []float32 {
	var sum float64
	for _, x := range v {
		sum += float64(x) * float64(x)
	}
	if sum == 0 {
		return nil
	}
	norm := math.Sqrt(sum)
	out := make([]float32, len(v))
	for i, x := range v {
		out[i] = float32(float64(x) / norm)
	}
	return out
}

// memoryHistory is the stories of the days before today the cooldowns look
// back on.
func (s *Service) memoryHistory(ctx context.Context, library string, today memories.Date) (memories.History, error) {
	history := memories.History{Cooled: map[string]memories.Date{}}
	rows, err := s.db.QueryContext(ctx, `SELECT day, story_key, kind, shown, picks FROM stories
WHERE library_id = ? AND day >= ? AND day < ? ORDER BY day, story_key`,
		library, today.AddDate(0, 0, -MemoryStoryDays).Format(dayLayout), today.Format(dayLayout))
	if err != nil {
		return history, err
	}
	defer rows.Close()
	for rows.Next() {
		var day, key, kind, picks string
		var shown bool
		if err := rows.Scan(&day, &key, &kind, &shown, &picks); err != nil {
			return history, err
		}
		date, err := time.Parse(dayLayout, day)
		if err != nil {
			continue
		}
		if !shown {
			if last, ok := history.Cooled[key]; !ok || date.After(last) {
				history.Cooled[key] = date
			}
			continue
		}
		var keys []string
		if json.Unmarshal([]byte(picks), &keys) != nil {
			continue
		}
		history.Shown = append(history.Shown, memories.Shown{Day: date, Kind: kind, Key: key, Picks: keys})
	}
	return history, errors.Join(rows.Err(), rows.Close())
}

// writeStories replaces today's stories of a library, drops the history
// older than MemoryStoryDays and records the run, in one transaction.
func (s *Service) writeStories(ctx context.Context, library string, today memories.Date, chosen []memories.Story,
	cooled []string, facts map[string]string, places string) error {
	day := today.Format(dayLayout)
	now := formatTime(s.now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// Memories turned off while the pass ran: what it chose is dropped.
	if on, err := memoriesOn(ctx, tx, library); errors.Is(err, ErrNotFound) || err == nil && !on {
		return nil
	} else if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM stories WHERE library_id = ? AND (day = ? OR day < ?)`, library, day,
		today.AddDate(0, 0, -MemoryStoryDays).Format(dayLayout)); err != nil {
		return err
	}
	insert := `INSERT INTO stories(library_id, day, story_key, kind, shown, anchor_date, picks, cover_asset_id, score,
       content, candidates, created_at, facts) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(library_id, day, story_key) DO NOTHING`
	for _, story := range chosen {
		picks, err := json.Marshal(story.Picks)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, insert, library, day, story.Key, story.Kind, 1, story.Anchor.Format(dayLayout),
			string(picks), story.Cover, story.Score, story.Content, story.Candidates, now, facts[story.Key]); err != nil {
			return err
		}
	}
	for _, key := range cooled {
		if _, err := tx.ExecContext(ctx, insert, library, day, key, "", 0, day, "[]", "", 0, 0, 0, now, ""); err != nil {
			return err
		}
	}
	// A title outlives its day: the story keeps it when chosen again with
	// the same facts. Titles of stories no longer kept go.
	if _, err := tx.ExecContext(ctx, `DELETE FROM story_titles WHERE library_id = ?
AND story_key NOT IN (SELECT story_key FROM stories WHERE library_id = ?)`, library, library); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO memory_runs(library_id, day, stories, finished_at, places) VALUES(?, ?, ?, ?, ?)
ON CONFLICT(library_id) DO UPDATE SET day = excluded.day, stories = excluded.stories, finished_at = excluded.finished_at,
places = excluded.places`, library, day, len(chosen), now, places); err != nil {
		return err
	}
	return tx.Commit()
}

// memoryOptions is how this service runs the memories: the product's, with
// the kinds on trial and the learning on where the service was asked to.
func (s *Service) memoryOptions() memories.Options {
	opts := memories.Product
	if s.memoryTrial {
		opts = memories.Trial()
	}
	opts.Learn = opts.Learn || s.memoryLearn
	return opts
}
