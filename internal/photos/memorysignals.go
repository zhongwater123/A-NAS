package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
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
