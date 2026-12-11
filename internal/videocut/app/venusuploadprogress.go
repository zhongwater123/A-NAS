package app

import (
	"context"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// Upload progress is local to the service. A restart gives existing work a
// new observation window, without changing the persistent attempt number.
type venusUploadProgress struct {
	attempt     int64
	sent        int64
	progressed  time.Time
	stalledAt   time.Time
	stalledSent int64
}

type venusUploadProgressBook struct {
	mu       sync.Mutex
	projects map[string]venusUploadProgress
}

// noteUploadProgress is called in the database transaction that accepted a
// heartbeat or a new asset. A nil offset counts as activity for old clients.
func (s *Store) noteUploadProgress(row db.VenusProjectRow, sent *int64, now time.Time) {
	book := &s.uploadProgress
	book.mu.Lock()
	defer book.mu.Unlock()
	if book.projects == nil {
		book.projects = make(map[string]venusUploadProgress)
	}
	progress, known := book.projects[row.ID]
	if !known || progress.attempt != row.UploadAttempt {
		started := row.Reported
		if started.Before(s.opened) {
			started = s.opened
		}
		progress = venusUploadProgress{attempt: row.UploadAttempt, progressed: started}
	}
	if sent == nil || *sent > progress.sent {
		progress.progressed = now
		if sent != nil {
			progress.sent = *sent
		}
	}
	book.projects[row.ID] = progress
}

func (s *Store) uploadResumeWaiting(row db.VenusProjectRow, sent *int64) bool {
	book := &s.uploadProgress
	book.mu.Lock()
	defer book.mu.Unlock()
	progress := book.projects[row.ID]
	return progress.attempt == row.UploadAttempt && !progress.stalledAt.IsZero() &&
		(sent == nil || *sent <= progress.stalledSent)
}

func (s *Store) forgetUploadProgress(id string) {
	book := &s.uploadProgress
	book.mu.Lock()
	defer book.mu.Unlock()
	delete(book.projects, id)
}

// reapVenusUploads releases both kinds of expired slots in the same write
// transaction as a new claim. The database fences each stalled candidate
// by attempt, so a progress entry cannot interrupt a newer upload.
func (s *Store) reapVenusUploads(ctx context.Context, tx *db.Tx, now time.Time) (expired, stalled []string, err error) {
	expired, err = tx.ExpireVenusUploads(ctx, now.Add(-VenusUploadTimeout))
	if err != nil {
		return nil, nil, err
	}
	book := &s.uploadProgress
	book.mu.Lock()
	defer book.mu.Unlock()
	candidates := make(map[string]int64)
	for id, progress := range book.projects {
		if !progress.progressed.After(now.Add(-VenusUploadStall)) {
			candidates[id] = progress.attempt
		}
	}
	stalled, err = tx.StallVenusUploads(ctx, candidates)
	if err != nil {
		return nil, nil, err
	}
	for _, id := range stalled {
		progress := book.projects[id]
		progress.stalledAt, progress.stalledSent = now, progress.sent
		book.projects[id] = progress
	}
	return expired, stalled, nil
}
