package photos

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/decodepanic"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
)

// Derived data is rebuilt from originals and may be deleted at any time. A
// derivation names one capability at one version; derivations that depend
// only on the original's bytes are keyed by content object, so copies and
// duplicates share them and a repeated job converges on one current result.

// ThumbnailState reports whether an asset's thumbnail can be served yet.
type ThumbnailState string

const (
	ThumbnailReady   ThumbnailState = "ready"
	ThumbnailPending ThumbnailState = "pending"
	ThumbnailFailed  ThumbnailState = "failed"
)

const (
	thumbnailDerivation = "thumbnail/v1"
	derivedDir          = "derived"

	jobLease       = 5 * time.Minute
	jobMaxAttempts = 3
	jobRetryDelay  = time.Minute
)

// Stable job error classes; they never include original content.
const (
	jobErrorUndecodable     = "undecodable"
	jobErrorMissingOriginal = "missing_original"
	// jobErrorIO marks storage faults and a FFmpeg Worker that ran out of
	// time. RecoverJobs gives these jobs their attempts again.
	jobErrorIO = "io"
	// jobErrorInterrupted marks a job whose lease ran out on every attempt,
	// as when decoding the original keeps killing the service, or whose
	// FFmpeg Worker stopped while decoding it every time.
	jobErrorInterrupted = "interrupted"
)

// jobWaiting is not a failure and is never stored: the FFmpeg Worker is not
// there or the service is stopping, so the job goes back without spending
// its attempt.
const jobWaiting = "waiting"

// decodeFailure classifies an error from decoding through the FFmpeg Worker,
// following the AI Worker's rule (docs/architecture/photo-ai.md#协议): a
// worker that never took the input costs nothing, one that stopped or ran
// out of time while decoding it spends the attempt, and one that could not
// read it fails the job.
func decodeFailure(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return jobWaiting
	case errors.Is(err, ffmpegworker.ErrInterrupted):
		return jobErrorInterrupted
	case errors.Is(err, ffmpegworker.ErrUnavailable):
		return jobWaiting
	case errors.Is(err, ffmpegworker.ErrFailed), errors.Is(err, context.DeadlineExceeded):
		return jobErrorIO
	}
	return jobErrorUndecodable
}

var ErrThumbnailUnavailable = errors.New("photo thumbnail is not available yet")

func derivedPath(derivation, objectID string) string {
	return filepath.Join(derivedDir, strings.ReplaceAll(derivation, "/", "-"), objectID[0:2], objectID+".jpg")
}

// Thumbnail opens an asset's grid thumbnail. Callers fall back to the
// original while the thumbnail is pending or failed. An assistant gets none.
func (s *Service) Thumbnail(ctx context.Context, p Principal, assetID string) (Content, error) {
	if p.Assistant {
		return Content{}, ErrForbidden
	}
	record, err := s.visibleAsset(ctx, s.db, p, assetID)
	if err != nil {
		return Content{}, err
	}
	if record.Thumbnail != ThumbnailReady {
		return Content{}, ErrThumbnailUnavailable
	}
	file, err := s.root.Open(derivedPath(thumbnailDerivation, record.objectID))
	if errors.Is(err, fs.ErrNotExist) {
		return Content{}, ErrThumbnailUnavailable
	}
	if err != nil {
		return Content{}, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return Content{}, err
	}
	return Content{
		Name: record.Name, MediaType: "image/jpeg", SizeBytes: info.Size(),
		ETag: `"` + record.objectID + "." + thumbnailDerivation + `"`, Reader: file,
	}, nil
}

// enqueueDerivations schedules the media work for a newly referenced object
// unless its results already exist.
func (s *Service) enqueueDerivations(ctx context.Context, tx *sql.Tx, objectID string) error {
	now := formatTime(s.now())
	_, err := tx.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT ?, ?, 'pending', ?, ?
WHERE NOT EXISTS (SELECT 1 FROM derived_files WHERE object_id = ? AND derivation = ?)
ON CONFLICT(object_id, derivation) DO NOTHING`,
		objectID, thumbnailDerivation, now, now, objectID, thumbnailDerivation)
	return err
}

func (s *Service) wakeMedia() {
	select {
	case s.mediaWake <- struct{}{}:
	default:
	}
}

// RunMedia processes media jobs until ctx ends. It runs as the photo service
// and needs no user session; an empty queue is rechecked every idle interval
// or as soon as an import adds work.
func (s *Service) RunMedia(ctx context.Context, idle time.Duration, logError func(error)) {
	next := func(localOnly bool) mediaJobResult {
		result, err := s.processMediaJob(ctx, localOnly)
		if err != nil {
			if ctx.Err() == nil && logError != nil {
				logError(err)
			}
			return mediaIdle
		}
		return result
	}
	// spendOnLocal gives a wait for the Worker to the jobs that do without
	// it, and reports whether the wait ended before they ran out.
	spendOnLocal := func(recheck <-chan time.Time) bool {
		for {
			select {
			case <-ctx.Done():
				return true
			case <-s.mediaWake:
				return true
			case <-recheck:
				return true
			default:
			}
			if next(true) != mediaProcessed {
				return false
			}
		}
	}
	for ctx.Err() == nil {
		result := next(false)
		if result == mediaProcessed {
			continue
		}
		recheck := time.After(idle)
		if result == mediaWaitingForWorker && spendOnLocal(recheck) {
			continue
		}
		select {
		case <-ctx.Done():
		case <-s.mediaWake:
		case <-recheck:
		}
	}
}

type claimedJob struct {
	objectID    string
	derivation  string
	attempts    int
	orientation int
	// video is set for a video original, with how long it plays.
	video    bool
	duration float64
}

// ProcessMediaJob runs one ready media job and reports whether it finished
// one. A job whose original cannot be processed is retried with a delay and
// then marked failed; one that waits for the FFmpeg Worker goes back without
// spending its attempt and reports false. The background loop can use that
// wait for local work rather than trying every job against an absent worker.
// An error is returned only for Catalog or storage faults.
func (s *Service) ProcessMediaJob(ctx context.Context) (bool, error) {
	result, err := s.processMediaJob(ctx, false)
	return result == mediaProcessed, err
}

type mediaJobResult uint8

const (
	mediaIdle mediaJobResult = iota
	mediaProcessed
	mediaWaitingForWorker
)

func (s *Service) processMediaJob(ctx context.Context, localOnly bool) (mediaJobResult, error) {
	ready := "TRUE"
	if localOnly {
		// These still-image types are recorded from the immutable original's
		// bytes at import and use only the built-in JPEG and PNG decoders. A
		// type renderPhoto learns to decode without the Worker belongs here.
		ready = "o.media_type IN ('image/jpeg', 'image/png') AND v.object_id IS NULL"
	}
	job, err := s.claimJobWhere(ctx, thumbnailDerivation, "", jobReadyOrder, ready)
	if errors.Is(err, sql.ErrNoRows) {
		return mediaIdle, nil
	}
	if err != nil {
		return mediaIdle, err
	}
	thumbnail, width, height, class := s.renderJob(ctx, job)
	switch {
	case ctx.Err() != nil:
		// Stopping: the job keeps its place and its attempt.
		return mediaIdle, s.returnJob(context.WithoutCancel(ctx), job)
	case class == jobWaiting:
		return mediaWaitingForWorker, s.releaseJob(ctx, job)
	case class != "":
		return mediaProcessed, s.failJob(ctx, job, class)
	}
	return mediaProcessed, s.completeJob(ctx, job, thumbnail, width, height)
}

// claimJob leases the next ready job of one derivation; thumbnails and AI
// work run in separate loops with different rules.
func (s *Service) claimJob(ctx context.Context, derivation string) (claimedJob, error) {
	return s.claimObjectJob(ctx, derivation, "")
}

const jobReadyOrder = "j.not_before, j.object_id"

// claimObjectJob leases the ready job of one derivation for objectID, or the
// next one of any object when objectID is empty.
func (s *Service) claimObjectJob(ctx context.Context, derivation, objectID string) (claimedJob, error) {
	return s.claimJobIn(ctx, derivation, objectID, jobReadyOrder)
}

// claimJobIn leases a ready job as claimObjectJob does, the first in order,
// an SQL ORDER BY over the job j.
func (s *Service) claimJobIn(ctx context.Context, derivation, objectID, order string) (claimedJob, error) {
	return s.claimJobWhere(ctx, derivation, objectID, order, "TRUE")
}

func (s *Service) claimJobWhere(ctx context.Context, derivation, objectID, order, ready string) (claimedJob, error) {
	// Every claim counts as an attempt, so a job that never finishes stops
	// being reclaimed once its attempts are used up.
	if _, err := s.db.ExecContext(ctx, `
UPDATE jobs SET state = 'failed', lease_until = NULL, error_class = ?
WHERE derivation = ? AND state = 'running' AND lease_until <= ? AND attempts >= ?`,
		jobErrorInterrupted, derivation, formatTime(s.now()), jobMaxAttempts); err != nil {
		return claimedJob{}, err
	}
	var job claimedJob
	err := s.withTx(ctx, func(tx *sql.Tx) error {
		args := []any{derivation, formatTime(s.now())}
		if objectID != "" {
			args = append(args, objectID)
		}
		if err := tx.QueryRowContext(ctx, claimQuery(objectID != "", order, ready), args...).Scan(&job.objectID, &job.derivation, &job.attempts, &job.orientation, &job.video, &job.duration); err != nil {
			return err
		}
		job.attempts++
		_, err := tx.ExecContext(ctx,
			"UPDATE jobs SET state = 'running', attempts = ?, lease_until = ? WHERE object_id = ? AND derivation = ?",
			job.attempts, formatTime(s.now().Add(jobLease)), job.objectID, job.derivation)
		return err
	})
	return job, err
}

// claimQuery selects the first job of derivation ?1 that is due at ?2, of the
// original ?3 when ofObject.
func claimQuery(ofObject bool, order, ready string) string {
	first := func(due string) string {
		if ofObject {
			// A companion scan for this original can use the jobs primary key.
			due += " AND j.object_id = ?3"
		}
		return `
SELECT j.object_id, j.derivation, j.attempts, o.orientation, v.object_id IS NOT NULL AS video, IFNULL(v.duration, 0) AS duration, j.not_before
FROM jobs j JOIN objects o ON o.id = j.object_id LEFT JOIN videos v ON v.object_id = j.object_id
WHERE j.derivation = ?1 AND ` + due + ` AND (` + ready + `)
ORDER BY ` + order + ` LIMIT 1`
	}
	const pending, expired = "j.state = 'pending' AND j.not_before <= ?2", "j.state = 'running' AND j.lease_until <= ?2"
	jobs := first("((" + pending + ") OR (" + expired + "))")
	if order == jobReadyOrder {
		// Each state alone walks jobs_ready from the job due first and stops at
		// the first one it may take. With both in one OR, SQLite reads and sorts
		// the whole queue to return one row, for every photo of an import.
		jobs = "SELECT * FROM (" + first(pending) + ") UNION ALL SELECT * FROM (" + first(expired) + ") ORDER BY not_before, object_id LIMIT 1"
	}
	return "SELECT object_id, derivation, attempts, orientation, video, duration FROM (" + jobs + ")"
}

// JobRecovery counts the jobs RecoverJobs put back in the queue.
type JobRecovery struct {
	// Resumed counts jobs a crash left running.
	Resumed int `json:"resumed"`
	// Requeued counts failed jobs that get their attempts again.
	Requeued int `json:"requeued"`
}

// RecoverJobs readies the queue before any job loop runs. A stopping service
// gives its jobs back, so a job still running was cut off by a crash or a
// power loss: it runs again now instead of after its lease, and keeps the
// attempt it spent, so that an original that keeps killing the service still
// fails as interrupted. Jobs that failed on storage or on a FFmpeg Worker that
// ran out of time (io) start over, as the disk that was full or the device
// that was too busy may be fine now; so do those a worker that was not there
// failed before such failures stopped counting (issue #168). Text readings
// that failed do not: they fail where the reader fails on that photo, which a
// restart does not change, and each try takes minutes; a new reader tries
// them again (requeueStaleTexts).
func (s *Service) RecoverJobs(ctx context.Context) (JobRecovery, error) {
	var recovery JobRecovery
	err := s.withTx(ctx, func(tx *sql.Tx) error {
		now := formatTime(s.now())
		if _, err := tx.ExecContext(ctx, `
UPDATE jobs SET state = 'failed', lease_until = NULL, error_class = ?
WHERE state = 'running' AND attempts >= ?`, jobErrorInterrupted, jobMaxAttempts); err != nil {
			return err
		}
		resumed, err := tx.ExecContext(ctx, "UPDATE jobs SET state = 'pending', lease_until = NULL WHERE state = 'running'")
		if err != nil {
			return err
		}
		requeued, err := tx.ExecContext(ctx, `
UPDATE jobs SET state = 'pending', attempts = 0, lease_until = NULL, not_before = ?, error_class = ''
WHERE state = 'failed' AND error_class = ? AND derivation NOT IN (?, ?)`, now, jobErrorIO, textDerivation, describeDerivation)
		if err != nil {
			return err
		}
		count, err := resumed.RowsAffected()
		recovery.Resumed = int(count)
		if err != nil {
			return err
		}
		count, err = requeued.RowsAffected()
		recovery.Requeued = int(count)
		return err
	})
	return recovery, err
}

// renderJob treats a decoder panic like an undecodable original: the same
// bytes would panic again, and the service must keep serving. Thumbnails are
// background work: when the FFmpeg Worker is busy they wait their turn.
func (s *Service) renderJob(ctx context.Context, job claimedJob) (thumbnail []byte, width, height int, class string) {
	defer func() {
		if recovered := recover(); recovered != nil {
			decodepanic.Log("photo thumbnail", recovered)
			thumbnail, width, height, class = nil, 0, 0, jobErrorUndecodable
		}
	}()
	original, err := s.openObject(job.objectID)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, 0, 0, jobErrorMissingOriginal
	}
	if err != nil {
		return nil, 0, 0, jobErrorIO
	}
	defer func() { _ = original.Close() }()
	ctx = ffmpegworker.WithPriority(ctx, ffmpegworker.Background)
	if job.video {
		thumbnail, width, height, err = s.renderVideoFrame(ctx, original, job.duration, thumbnailEdge, thumbnailQuality)
	} else {
		thumbnail, width, height, err = s.renderPhoto(ctx, original, job.orientation, thumbnailEdge, thumbnailQuality)
	}
	if err != nil {
		return nil, 0, 0, decodeFailure(err)
	}
	return thumbnail, width, height, ""
}

// completeJob stores the result and retires the job under commitMu, so that
// Reconcile never sees a result file without its row and a purge of the
// object either precedes the write (and the job is gone) or removes both.
func (s *Service) completeJob(ctx context.Context, job claimedJob, thumbnail []byte, width, height int) error {
	s.commitMu.Lock()
	defer s.commitMu.Unlock()
	var exists bool
	if err := s.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM jobs WHERE object_id = ? AND derivation = ?)",
		job.objectID, job.derivation).Scan(&exists); err != nil || !exists {
		// Purged while rendering.
		return err
	}
	target := derivedPath(job.derivation, job.objectID)
	if err := s.writeDerived(target, thumbnail); err != nil {
		return errors.Join(err, s.failJob(ctx, job, jobErrorIO))
	}
	if err := s.withTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
INSERT INTO derived_files(object_id, derivation, media_type, width, height, size_bytes, created_at)
VALUES(?, ?, 'image/jpeg', ?, ?, ?, ?)
ON CONFLICT(object_id, derivation) DO UPDATE SET width = excluded.width, height = excluded.height,
    size_bytes = excluded.size_bytes, created_at = excluded.created_at`,
			job.objectID, job.derivation, width, height, len(thumbnail), formatTime(s.now())); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM jobs WHERE object_id = ? AND derivation = ?", job.objectID, job.derivation); err != nil {
			return err
		}
		// The thumbnail is the vector's input and proves the original
		// decodes for the detector and the face models. A video's queues
		// none of them.
		if err := s.enqueueEmbedding(ctx, tx, job.objectID); err != nil {
			return err
		}
		if err := s.enqueueDetection(ctx, tx, job.objectID); err != nil {
			return err
		}
		return s.enqueueFaces(ctx, tx, job.objectID)
	}); err != nil {
		return err
	}
	s.ai.wakeUp()
	return nil
}

func (s *Service) failJob(ctx context.Context, job claimedJob, class string) error {
	permanent := class == jobErrorUndecodable || class == jobErrorMissingOriginal || class == jobErrorInvalidResult || class == jobErrorTooLong
	if permanent || job.attempts >= jobMaxAttempts {
		_, err := s.db.ExecContext(ctx,
			"UPDATE jobs SET state = 'failed', lease_until = NULL, error_class = ? WHERE object_id = ? AND derivation = ?",
			class, job.objectID, job.derivation)
		return err
	}
	retryAt := s.now().Add(jobRetryDelay << (job.attempts - 1))
	_, err := s.db.ExecContext(ctx,
		"UPDATE jobs SET state = 'pending', lease_until = NULL, not_before = ?, error_class = ? WHERE object_id = ? AND derivation = ?",
		formatTime(retryAt), class, job.objectID, job.derivation)
	return err
}

// writeDerived replaces a derived file atomically through staging.
func (s *Service) writeDerived(target string, content []byte) error {
	if err := s.root.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	temporary := filepath.Join(stagingDir, s.randomHex()+".derived")
	file, err := s.root.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(content)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		_ = s.root.Remove(temporary)
		return err
	}
	if err := s.root.Rename(temporary, target); err != nil {
		_ = s.root.Remove(temporary)
		return fmt.Errorf("publish derived file: %w", err)
	}
	return nil
}

// removeDerived deletes every derived file of an object whose rows are gone.
func (s *Service) removeDerived(objectID string) error {
	var removeErr error
	for _, derivation := range slices.Concat(knownDerivations, sheetDerivations) {
		err := s.root.Remove(derivedPath(derivation, objectID))
		if !errors.Is(err, fs.ErrNotExist) {
			removeErr = errors.Join(removeErr, err)
		}
	}
	return removeErr
}
