package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"os"
	"regexp"
	"sync"
)

// Memory signals (docs/architecture/photo-memories.md#回忆信号): the scores
// the memories need from a photo's image vector, the one search already
// keeps: importance, the document and sensitive-picture queries and the
// aesthetic score. They need no Worker once the phrases have vectors, which
// the AI runner fetches with the labels' and the text route's
// (embedQueryText). The hourly maintenance scores a batch of the vectors
// that have none under these definitions yet, so the daily pass reads
// numbers rather than every vector.

// MemorySignalBatch is how many photos one round of ScoreMemorySignals
// scores: each costs a few hundred thousand multiplications.
const MemorySignalBatch = 10000

// memoryIndex holds the memories' phrase vectors once every one is in the Catalog.
type memoryIndex struct {
	mu      sync.Mutex
	vectors map[string][]float32
}

// memoryVectors returns the phrases' vectors for the memories' model, or nil
// while any phrase still lacks one. It needs no Worker.
func (s *Service) memoryVectors(ctx context.Context) (map[string][]float32, error) {
	s.memoryIndex.mu.Lock()
	defer s.memoryIndex.mu.Unlock()
	if s.memoryIndex.vectors != nil {
		return s.memoryIndex.vectors, nil
	}
	have, err := s.queryVectors(ctx, s.memories.Model)
	if err != nil {
		return nil, err
	}
	vectors := make(map[string][]float32)
	for _, text := range s.memories.Texts() {
		vector, ok := have[text]
		if !ok {
			return nil, nil
		}
		vectors[text] = vector
	}
	s.memoryIndex.vectors = vectors
	return vectors, nil
}

// ScoreMemorySignals scores up to limit photos whose vector, of the model
// the signals were set for, has no signals under the current definitions,
// and returns how many it scored. Before the phrases have vectors it scores
// none; a vector of another model is left alone.
func (s *Service) ScoreMemorySignals(ctx context.Context, limit int) (int, error) {
	phrases, err := s.memoryVectors(ctx)
	if err != nil || phrases == nil {
		return 0, err
	}
	rows, err := s.db.QueryContext(ctx, `
SELECT e.object_id, e.vector FROM embeddings e
WHERE e.derivation = ? AND e.model = ?
  AND NOT EXISTS (SELECT 1 FROM photo_signals p WHERE p.object_id = e.object_id AND p.derivation = ? AND p.model = e.model)
ORDER BY e.object_id LIMIT ?`, embeddingDerivation, s.memories.Model, s.memories.Version, limit)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	type scored struct {
		objectID string
		values   []byte
	}
	var batch []scored
	for rows.Next() {
		var objectID string
		var encoded []byte
		if err := rows.Scan(&objectID, &encoded); err != nil {
			return 0, err
		}
		// A vector of another length than the head's scores nothing; it is
		// stored with every signal null, so the next round moves on.
		values, _ := s.memories.Score(decodeVector(encoded), phrases)
		data, err := json.Marshal(values)
		if err != nil {
			return 0, err
		}
		batch = append(batch, scored{objectID, data})
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil || len(batch) == 0 {
		return 0, err
	}
	now := formatTime(s.now())
	err = s.withTx(ctx, func(tx *sql.Tx) error {
		for _, photo := range batch {
			if _, err := tx.ExecContext(ctx, `
INSERT INTO photo_signals(object_id, derivation, model, "values", created_at) VALUES(?, ?, ?, ?, ?)
ON CONFLICT(object_id, derivation) DO UPDATE SET model = excluded.model, "values" = excluded."values",
  created_at = excluded.created_at`, photo.objectID, s.memories.Version, s.memories.Model, photo.values, now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return len(batch), nil
}

// PixelSignals are a photo's signals the AI Worker computes from its enlarged
// input (ai/anas_ai/signals.py). A value the Worker could not compute is
// nil, never 0 (D2): SharpnessFace without a face of 64 px, NSFW without a
// classifier, Blink without the landmarker, and one blink per face too small.
type PixelSignals struct {
	Sharpness      float64            `json:"sharpness"`
	SharpnessTiles float64            `json:"sharpnessTiles"`
	SharpnessFace  *float64           `json:"sharpnessFace"`
	Brightness     float64            `json:"brightness"`
	ClippedHigh    float64            `json:"clippedHigh"`
	ClippedLow     float64            `json:"clippedLow"`
	PHash          string             `json:"phash"`
	NSFW           map[string]float64 `json:"nsfw"`
	Blink          []*float64         `json:"blink"`
}

var phashPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)

// Valid reports whether the signals are what the Worker may have meant for
// faces boxes: finite, shares and probabilities in [0, 1], brightness in
// [0, 255], one blink per face.
func (p PixelSignals) Valid(faces int) bool {
	unit := func(v float64) bool { return v >= 0 && v <= 1 }
	finite := func(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 }
	if !finite(p.Sharpness) || !finite(p.SharpnessTiles) || (p.SharpnessFace != nil && !finite(*p.SharpnessFace)) ||
		!finite(p.Brightness) || p.Brightness > 255 || !unit(p.ClippedHigh) || !unit(p.ClippedLow) ||
		!phashPattern.MatchString(p.PHash) || len(p.NSFW) > 8 {
		return false
	}
	for name, score := range p.NSFW {
		if name == "" || !unit(score) {
			return false
		}
	}
	if p.Blink != nil && len(p.Blink) != faces {
		return false
	}
	for _, blink := range p.Blink {
		if blink != nil && !unit(*blink) {
			return false
		}
	}
	return true
}

// PhotoSignaler is the AI Worker's part of the memories' signals. An
// Embedder that is also a PhotoSignaler gets signal jobs while its Info
// names Signals.
type PhotoSignaler interface {
	// PhotoSignals returns the signals' model and the signals of an upright
	// image whose stored face boxes are faces, as fractions. Cancelling ctx
	// stops the work in the Worker.
	PhotoSignals(ctx context.Context, image *os.File, faces [][4]float32) (string, PixelSignals, error)
}

// signalsDerivation is the AI Worker's part of the memories' signals. Its
// job shares the enlarged input with the object's detection and face scan,
// and runs after the face scan, whose boxes it reads; its row in
// photo_signals is replaced when the Worker's signal models change.
const signalsDerivation = "memories-pixels/v1"

// signalsReady holds a signal job back while its object's face scan is
// still queued: the blinks and the face sharpness need its boxes.
const signalsReady = "NOT EXISTS (SELECT 1 FROM jobs p WHERE p.object_id = j.object_id AND p.derivation = '" + facesDerivation +
	"' AND p.state IN ('pending', 'running'))"

// enqueueSignals schedules the signals of a photo whose thumbnail proves it
// decodes, unless it has them.
func (s *Service) enqueueSignals(ctx context.Context, tx *sql.Tx, objectID string) error {
	now := formatTime(s.now())
	_, err := tx.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT ?, ?, 'pending', ?, ?
WHERE NOT EXISTS (SELECT 1 FROM photo_signals WHERE object_id = ? AND derivation = ?) AND `+inLocalAI("?")+`
ON CONFLICT(object_id, derivation) DO NOTHING`,
		objectID, signalsDerivation, now, now, objectID, signalsDerivation, objectID)
	return err
}

// requeueStaleSignals queues the signals of every photo that has none, or
// has them from other models than model: photos indexed before the Worker
// computed signals, or under an earlier release. Old rows stay until their
// replacements exist.
func (s *Service) requeueStaleSignals(ctx context.Context, model string) error {
	now := formatTime(s.now())
	_, err := s.db.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT d.object_id, ?, 'pending', ?, ? FROM derived_files d
WHERE d.derivation = ? AND `+inLocalAI("d.object_id")+`
  AND NOT EXISTS (SELECT 1 FROM photo_signals p WHERE p.object_id = d.object_id AND p.derivation = ? AND p.model = ?)
ON CONFLICT(object_id, derivation) DO NOTHING`,
		signalsDerivation, now, now, thumbnailDerivation, signalsDerivation, model)
	return err
}

// storedFaceBoxes lists the face boxes of an object's stored face scan, in order.
func (s *Service) storedFaceBoxes(ctx context.Context, objectID string) ([][4]float32, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT box FROM occurrences WHERE object_id = ? AND derivation = ? AND kind = ?
ORDER BY ordinal`, objectID, facesDerivation, OccurrenceFace)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var boxes [][4]float32
	for rows.Next() {
		var encoded []byte
		if err := rows.Scan(&encoded); err != nil {
			return nil, err
		}
		values, err := decodeFractions(encoded, 4)
		if err != nil {
			continue
		}
		boxes = append(boxes, [4]float32(values))
	}
	return boxes, errors.Join(rows.Err(), rows.Close())
}

// finishSignals stores a photo's signals or records why they failed.
func (s *Service) finishSignals(ctx context.Context, job claimedJob, model string, faces int, signals PixelSignals, err error) error {
	switch {
	case errors.Is(err, ErrAIRejected):
		return s.failJob(ctx, job, jobErrorUndecodable)
	case err != nil:
		return s.failJob(ctx, job, jobErrorIO)
	case !signals.Valid(faces):
		return s.failJob(ctx, job, jobErrorInvalidResult)
	}
	values, err := json.Marshal(signals)
	if err != nil {
		return err
	}
	return s.withTx(ctx, func(tx *sql.Tx) error {
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM jobs WHERE object_id = ? AND derivation = ?)",
			job.objectID, job.derivation).Scan(&exists); err != nil || !exists {
			// Purged while the Worker was busy.
			return err
		}
		if _, err := tx.ExecContext(ctx, `
INSERT INTO photo_signals(object_id, derivation, model, "values", created_at) VALUES(?, ?, ?, ?, ?)
ON CONFLICT(object_id, derivation) DO UPDATE SET model = excluded.model, "values" = excluded."values",
  created_at = excluded.created_at`, job.objectID, signalsDerivation, model, values, formatTime(s.now())); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "DELETE FROM jobs WHERE object_id = ? AND derivation = ?", job.objectID, job.derivation)
		return err
	})
}
