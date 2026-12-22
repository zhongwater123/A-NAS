package photos

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
)

// Resumable uploads (docs/specs/photo-library.md#断点续传). The browser
// sends an original in parts over tus (photosapi); its bytes collect in
// uploads/<id>.part, outside staging/, so that Reconcile and a restart
// leave an upload that is waiting for the network alone. The last part
// moves the file into staging/, and the import runs in the background with
// the checks a single-request upload has (Upload); the browser then asks
// by the upload's ID which asset it became.

const uploadsDir = "uploads"

const (
	// uploadIdleRetention is how long an upload no part arrived for is kept.
	uploadIdleRetention = 24 * time.Hour
	// uploadResultRetention is how long a finished upload's result is kept.
	uploadResultRetention       = 7 * 24 * time.Hour
	venusUploadReceiptRetention = 30 * 24 * time.Hour
	// MaxAssetMatches bounds one MatchAssets call.
	MaxAssetMatches = 200
	// maxReceivingUploads is how many uploads one member may have receiving
	// parts at once, as the transfer center allows for files.
	maxReceivingUploads = 64
	// importSlots is how many received uploads import at once. The others
	// wait in line (importQueue).
	importSlots = 2
)

var (
	// ErrUploadState is a part or a cancellation for an upload that is no
	// longer receiving.
	ErrUploadState = errors.New("the upload is no longer receiving parts")
	// ErrUploadOffset is a part that does not start where the upload ends.
	ErrUploadOffset = errors.New("the part does not start at the upload's offset")
	// ErrTooManyUploads keeps one member from holding more than
	// maxReceivingUploads uploads open.
	ErrTooManyUploads = errors.New("too many unfinished uploads")
	// ErrTooManyMatches asks about more files than MaxAssetMatches.
	ErrTooManyMatches = fmt.Errorf("ask about at most %d files at a time", MaxAssetMatches)
)

// UploadRequest opens a resumable upload of one original.
type UploadRequest struct {
	LibraryID string
	// DirectoryID is the target virtual directory; empty means the library root.
	DirectoryID string
	Name        string
	Size        int64
	// ModifiedMS is the original file's modification time in Unix
	// milliseconds; 0 when unknown.
	ModifiedMS int64
	// Reuse returns a photo or video already in the library with the same
	// bytes instead of adding another (the montage center's uploads). Without
	// it an identical original becomes a duplicate, as any upload does.
	Reuse bool
	// VenusProjectID ties a resumable upload receipt to a single work.
	VenusProjectID string
}

// Upload states: parts arrive while receiving; the import runs while
// importing; done and failed keep the result.
const (
	UploadReceiving = "receiving"
	UploadImporting = "importing"
	UploadDone      = "done"
	UploadFailed    = "failed"
)

// UploadFailure says why an upload's import failed, in the codes the photo
// API answers a single-request upload with.
type UploadFailure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// UploadStatus is where a resumable upload stands and, once done, what it
// became.
type UploadStatus struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	// AssetID is the photo or video the upload became, or the one with the
	// same bytes it reused. A Live Photo's MOV that completed stills has none.
	AssetID string `json:"assetId,omitempty"`
	Reused  bool   `json:"reused"`
	// Asset is AssetID's photo while the caller still sees it.
	Asset *Asset `json:"asset,omitempty"`
	// Completed are the Live Photos a MOV completed that the caller still sees.
	Completed []Asset        `json:"completed,omitempty"`
	Error     *UploadFailure `json:"error,omitempty"`
}

type uploadRow struct {
	id, userID, libraryID, directoryID, name, state string
	size, modifiedMS                                int64
	venusProjectID                                  string
	reuse, reused                                   bool
	assetID, completed, errorCode, errorMessage     string
}

func uploadPath(id string) string { return filepath.Join(uploadsDir, id+".part") }

// BeginUpload checks that p may add the original to the library and that it
// fits, and opens an upload of it. It returns the upload's ID.
func (s *Service) BeginUpload(ctx context.Context, p Principal, request UploadRequest) (string, error) {
	if p.Assistant || p.Grant {
		return "", ErrForbidden
	}
	name, lib, err := s.importTarget(ctx, p, ImportRequest{LibraryID: request.LibraryID, DirectoryID: request.DirectoryID, Name: request.Name})
	if err != nil {
		return "", err
	}
	if request.Size < 0 || request.Size > max(s.maxImportBytes, s.maxVideoBytes) {
		return "", ErrTooLarge
	}
	if err := s.ensureCapacity(request.Size); err != nil {
		return "", err
	}
	project := request.VenusProjectID
	if len(project) > 128 || !strings.HasPrefix(project, "project:") {
		project = ""
	}
	id := s.randomHex()
	now := formatTime(s.now())
	// The row comes first: ExpireUploads removes a part file without one.
	// One statement counts and inserts, so concurrent requests cannot both
	// pass the limit.
	result, err := s.db.ExecContext(ctx, `INSERT INTO uploads(id, user_id, library_id, directory_id, name, size_bytes, modified_ms, reuse, state, created_at, updated_at, venus_project_id)
SELECT ?, ?, ?, NULLIF(?, ''), ?, ?, NULLIF(?, 0), ?, 'receiving', ?, ?, ?
WHERE (SELECT COUNT(*) FROM uploads WHERE user_id = ? AND state = 'receiving') < ?`,
		id, p.UserID, lib.id, request.DirectoryID, name, request.Size, max(request.ModifiedMS, 0), request.Reuse, now, now, project,
		p.UserID, maxReceivingUploads)
	if err != nil {
		return "", err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return "", err
	}
	if inserted == 0 {
		return "", ErrTooManyUploads
	}
	file, err := s.root.OpenFile(uploadPath(id), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_, _ = s.db.ExecContext(ctx, "DELETE FROM uploads WHERE id = ?", id)
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	return id, nil
}

// uploadOf returns p's upload. Another member's, and every upload to an
// assistant, is not found.
func (s *Service) uploadOf(ctx context.Context, p Principal, id string) (uploadRow, error) {
	if !p.valid() || p.Assistant || p.Grant {
		return uploadRow{}, ErrNotFound
	}
	var row uploadRow
	var directoryID, assetID, completed, errorCode, errorMessage sql.NullString
	var modified sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT id, user_id, library_id, directory_id, name, size_bytes, modified_ms, reuse, state,
asset_id, reused, completed, error_code, error_message, venus_project_id FROM uploads WHERE id = ? AND user_id = ?`, id, p.UserID).Scan(
		&row.id, &row.userID, &row.libraryID, &directoryID, &row.name, &row.size, &modified, &row.reuse, &row.state,
		&assetID, &row.reused, &completed, &errorCode, &errorMessage, &row.venusProjectID)
	if errors.Is(err, sql.ErrNoRows) {
		return uploadRow{}, ErrNotFound
	}
	if err != nil {
		return uploadRow{}, err
	}
	row.directoryID, row.modifiedMS = directoryID.String, modified.Int64
	row.assetID, row.completed = assetID.String, completed.String
	row.errorCode, row.errorMessage = errorCode.String, errorMessage.String
	return row, nil
}

// received is how many bytes of a receiving upload arrived. A part file
// that is gone, as after the store was repaired, is an upload not found.
func (s *Service) received(id string) (int64, error) {
	info, err := s.root.Stat(uploadPath(id))
	if errors.Is(err, fs.ErrNotExist) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// UploadStatus reports p's upload.
func (s *Service) UploadStatus(ctx context.Context, p Principal, id string) (UploadStatus, error) {
	row, err := s.uploadOf(ctx, p, id)
	if err != nil {
		return UploadStatus{}, err
	}
	status := UploadStatus{ID: row.id, State: row.state, Offset: row.size, Size: row.size, AssetID: row.assetID, Reused: row.reused}
	switch row.state {
	case UploadReceiving:
		if status.Offset, err = s.received(row.id); err != nil {
			return UploadStatus{}, err
		}
		// Every byte arrived, but the import did not start, as when the
		// service stopped right after the last part. tusd does not finish an
		// upload whose offset is its size again, so asking about it does.
		if status.Offset == row.size {
			if err := s.FinishUpload(ctx, p, row.id); err != nil {
				return UploadStatus{}, err
			}
			status.State = UploadImporting
		}
	case UploadFailed:
		status.Error = &UploadFailure{Code: row.errorCode, Message: row.errorMessage}
	case UploadDone:
		if row.assetID != "" {
			if asset, err := s.Get(ctx, p, row.assetID); err == nil {
				status.Asset = &asset
			} else if !errors.Is(err, ErrNotFound) {
				return UploadStatus{}, err
			}
		}
		var completed []string
		if row.completed != "" {
			if err := json.Unmarshal([]byte(row.completed), &completed); err != nil {
				return UploadStatus{}, err
			}
		}
		for _, assetID := range completed {
			asset, err := s.Get(ctx, p, assetID)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return UploadStatus{}, err
			}
			status.Completed = append(status.Completed, asset)
		}
	}
	return status, nil
}

// WriteUpload appends a part that starts at offset and returns how many of
// its bytes were written.
func (s *Service) WriteUpload(ctx context.Context, p Principal, id string, offset int64, part io.Reader) (int64, error) {
	s.markWriting(id, 1)
	defer s.markWriting(id, -1)
	row, err := s.uploadOf(ctx, p, id)
	if err != nil {
		return 0, err
	}
	if row.state != UploadReceiving {
		return 0, ErrUploadState
	}
	file, err := s.root.OpenFile(uploadPath(id), os.O_WRONLY, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return 0, err
	}
	if info.Size() != offset {
		return 0, ErrUploadOffset
	}
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return 0, err
	}
	written, err := s.receive(file, io.LimitReader(part, row.size-offset))
	// Bytes that arrived keep the upload alive even when the request was cut
	// off and its context ended with it.
	if written > 0 {
		if _, touchErr := s.db.ExecContext(context.WithoutCancel(ctx), "UPDATE uploads SET updated_at = ? WHERE id = ?",
			formatTime(s.now()), id); err == nil {
			err = touchErr
		}
	}
	return written, err
}

// markWriting counts a part of upload id starting (1) or ending (-1).
func (s *Service) markWriting(id string, delta int) {
	s.writingMu.Lock()
	defer s.writingMu.Unlock()
	if s.writing == nil {
		s.writing = map[string]int{}
	}
	if s.writing[id] += delta; s.writing[id] <= 0 {
		delete(s.writing, id)
	}
}

// receive writes a part, keeping to the capacity reserve as it goes.
func (s *Service) receive(file io.Writer, part io.Reader) (int64, error) {
	buffer := make([]byte, 1<<20)
	var written int64
	for {
		n, readErr := part.Read(buffer)
		if n > 0 {
			if err := s.ensureCapacity(int64(n)); err != nil {
				return written, err
			}
			wrote, err := file.Write(buffer[:n])
			written += int64(wrote)
			if err != nil {
				return written, err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return written, nil
		}
		if readErr != nil {
			return written, readErr
		}
	}
}

// FinishUpload lines up an upload whose bytes all arrived for its import.
// Asking again, as a browser that missed the answer does, changes nothing.
func (s *Service) FinishUpload(ctx context.Context, p Principal, id string) error {
	row, err := s.uploadOf(ctx, p, id)
	if err != nil {
		return err
	}
	if row.state != UploadReceiving {
		return nil
	}
	size, err := s.received(id)
	if err != nil {
		return err
	}
	if size != row.size {
		return ErrUploadOffset
	}
	s.queueImport(p, id)
	s.reclaimAbandoned(ctx, p, row)
	return nil
}

// abandonedAfter is how long no part arrived for an upload before another
// upload of the same file takes it as left behind: tus closes a connection
// silent for a minute, so by then no request is sending it.
const abandonedAfter = 2 * time.Minute

// reclaimAbandoned discards what earlier uploads of the file row's upload
// sent whole left behind, as a page reloaded midway leaves its uploads: the
// browser cannot find them again, and each would keep its part, up to the
// video limit, and one of its member's maxReceivingUploads for a day (#719
// review). It takes only the same member's uploads of the same file (name,
// size and modification time) to the same place (library, directory and
// VideoCut work) that are still receiving parts and no part reached for
// abandonedAfter (reclaimUpload decides again); one with all its bytes waits
// to import and stays. An upload paused that long looks the same as one left
// behind, so sending the same file to the same place again resends the paused
// one from the start; one paused for another directory or work keeps its
// bytes (#1341 review). A failure is logged: the upload sent whole is fine
// either way.
func (s *Service) reclaimAbandoned(ctx context.Context, p Principal, row uploadRow) {
	if row.modifiedMS <= 0 {
		return
	}
	// Read whole before any is discarded: the Catalog has one connection.
	cutoff := formatTime(s.now().Add(-abandonedAfter))
	ids, err := s.strings(ctx, `SELECT id FROM uploads WHERE user_id = ? AND library_id = ?
AND COALESCE(directory_id, '') = ? AND venus_project_id = ? AND name = ? AND size_bytes = ? AND modified_ms = ?
AND state = 'receiving' AND id <> ? AND updated_at < ?`,
		p.UserID, row.libraryID, row.directoryID, row.venusProjectID, row.name, row.size, row.modifiedMS, row.id, cutoff)
	if err != nil {
		s.logUploadError(row.id, err)
		return
	}
	for _, id := range ids {
		if afterReclaimQuery != nil {
			afterReclaimQuery(id)
		}
		if received, err := s.received(id); err == nil && received == row.size {
			continue
		}
		if err := s.reclaimUpload(ctx, id, cutoff); err != nil {
			s.logUploadError(id, err)
		}
	}
}

// reclaimUpload discards upload id unless a part is being written or one
// arrived since cutoff (it touched updated_at), as the member may have
// resumed it since the query. writingMu keeps a part from starting until the
// row is gone; one that starts after finds no upload, so the part file is
// no one's by then.
func (s *Service) reclaimUpload(ctx context.Context, id, cutoff string) error {
	if gone, err := s.deleteIfLeft(ctx, id, cutoff); err != nil || !gone {
		return err
	}
	if err := s.root.Remove(uploadPath(id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func (s *Service) deleteIfLeft(ctx context.Context, id, cutoff string) (bool, error) {
	s.writingMu.Lock()
	defer s.writingMu.Unlock()
	if s.writing[id] > 0 {
		return false, nil
	}
	deleted, err := s.db.ExecContext(ctx, "DELETE FROM uploads WHERE id = ? AND state = 'receiving' AND updated_at < ?", id, cutoff)
	if err != nil {
		return false, err
	}
	count, err := deleted.RowsAffected()
	return count == 1, err
}

// afterReclaimQuery, when set, runs before reclaimAbandoned decides on each
// upload it found. Tests set it.
var afterReclaimQuery func(uploadID string)

// importQueue lines up received uploads for importSlots, since each import
// reads its whole original once more. An upload waiting in line stays
// receiving in the Catalog, so it still counts toward its member's
// maxReceivingUploads: the line, and the part files it keeps, are as bounded
// as the uploads receiving parts. Waiting holds no goroutine, only the entry
// here. A stop forgets the line; asking about such an upload after a restart
// lines it up again (UploadStatus).
type importQueue struct {
	mu      sync.Mutex
	waiting []queuedImport
	queued  map[string]bool
	running int
	stopped bool
}

type queuedImport struct {
	p  Principal
	id string
}

// queueImport lines an upload up once and starts what the free slots allow.
func (s *Service) queueImport(p Principal, id string) {
	q := &s.imports
	q.mu.Lock()
	if !q.queued[id] && !q.stopped {
		if q.queued == nil {
			q.queued = make(map[string]bool)
		}
		q.queued[id] = true
		q.waiting = append(q.waiting, queuedImport{p: p, id: id})
	}
	q.mu.Unlock()
	s.startImports()
}

// startImports starts the uploads first in line while slots are free. The
// slot count and the line change under one lock, so a slot freed while an
// upload joins the line is never missed.
func (s *Service) startImports() {
	q := &s.imports
	q.mu.Lock()
	defer q.mu.Unlock()
	for !q.stopped && q.running < importSlots && len(q.waiting) > 0 {
		next := q.waiting[0]
		q.waiting = q.waiting[1:]
		delete(q.queued, next.id)
		q.running++
		s.uploadWork.Go(func() {
			defer s.importDone()
			s.runImport(next.p, next.id)
		})
	}
	if len(q.waiting) == 0 {
		q.waiting = nil
	}
}

// importDone frees an import's slot for the next upload in line.
func (s *Service) importDone() {
	s.imports.mu.Lock()
	s.imports.running--
	s.imports.mu.Unlock()
	s.startImports()
}

// stopImports starts no more imports, so Close can wait for those running.
func (s *Service) stopImports() {
	s.imports.mu.Lock()
	defer s.imports.mu.Unlock()
	s.imports.stopped = true
	s.imports.waiting, s.imports.queued = nil, nil
}

// runImport imports an upload whose turn came. One canceled or expired while
// it waited is gone; one left to a stop stays receiving.
func (s *Service) runImport(p Principal, id string) {
	if s.closed.Err() != nil {
		return
	}
	ctx := context.WithoutCancel(s.closed)
	row, err := s.uploadOf(ctx, p, id)
	if err != nil {
		if !errors.Is(err, ErrNotFound) {
			s.logUploadError(id, err)
		}
		return
	}
	if row.state != UploadReceiving {
		return
	}
	result, err := s.db.ExecContext(ctx, "UPDATE uploads SET state = 'importing', updated_at = ? WHERE id = ? AND state = 'receiving'",
		formatTime(s.now()), id)
	if err != nil {
		s.logUploadError(id, err)
		return
	}
	if changed, err := result.RowsAffected(); err != nil || changed == 0 {
		return
	}
	s.importUpload(p, row)
}

// importUpload imports a received upload as Upload imports one sent in a
// single request, and records the result. A new asset, and the stills a
// Live Photo's MOV completed, record the upload done in the transaction that
// makes them (importReceived), so an import that changed the library never
// reads as failed or interrupted, even when what comes after it fails or the
// service stops. Only a reused asset, which changes nothing, is recorded
// here.
func (s *Service) importUpload(p Principal, row uploadRow) {
	result, err := s.importReceived(s.closed, p, row)
	if afterUploadImport != nil {
		afterUploadImport(row.id)
	}
	// The result is recorded even while closing.
	ctx := context.WithoutCancel(s.closed)
	now := formatTime(s.now())
	if err != nil {
		if s.closed.Err() != nil {
			// Closing; Open marks the upload interrupted unless it is done.
			return
		}
		failure := importFailure(err)
		if failure.Code == "internal_error" {
			slog.Error("importing a photo upload failed", "upload", row.id, "error", err)
		}
		if _, err := s.db.ExecContext(ctx, "UPDATE uploads SET state = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND state = 'importing'",
			failure.Code, failure.Message, now, row.id); err != nil {
			s.logUploadError(row.id, err)
		}
		s.pruneUploadResults(ctx, row.userID)
		return
	}
	if result.Reused && result.Asset != nil {
		if err := s.withTx(ctx, func(tx *sql.Tx) error {
			return recordUploadReceipt(ctx, tx, row, result.Asset.ID, true, now)
		}); err != nil {
			s.logUploadError(row.id, err)
		}
	}
	s.pruneUploadResults(ctx, row.userID)
}

// The completed upload and its work receipt are committed together. The
// scope uses the original basename's digest so receipt retention does not
// retain another copy of the local filename.
func recordUploadReceipt(ctx context.Context, tx *sql.Tx, row uploadRow, assetID string, reused bool, now string) error {
	done, err := tx.ExecContext(ctx, "UPDATE uploads SET state = 'done', asset_id = ?, reused = ?, updated_at = ? WHERE id = ? AND state = 'importing'",
		assetID, reused, now, row.id)
	if err != nil || row.venusProjectID == "" {
		return err
	}
	count, err := done.RowsAffected()
	if err != nil || count == 0 {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO venus_upload_receipts(id, user_id, project_id, asset_id, filename_sha256,
        size_bytes, modified_ms, completed_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM montage_grants
            WHERE owner_user_id = ? AND project_id = ? AND revoked_at IS NOT NULL)`,
		row.id, row.userID, row.venusProjectID, assetID, receiptFilename(row.name), row.size, row.modifiedMS, now, row.userID, row.venusProjectID)
	return err
}

func receiptFilename(name string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(name))) }

// afterUploadImport, when set, runs once an import returns and before its
// result is recorded, as a stop there would cut it. Tests set it.
var afterUploadImport func(uploadID string)

// pruneUploadResults keeps a member's newest maxUploadResults finished
// results.
func (s *Service) pruneUploadResults(ctx context.Context, userID string) {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM uploads WHERE user_id = ? AND state IN ('done', 'failed') AND id NOT IN (
SELECT id FROM uploads WHERE user_id = ? AND state IN ('done', 'failed') ORDER BY updated_at DESC, id LIMIT ?)`,
		userID, userID, maxUploadResults); err != nil {
		s.logUploadError(userID, err)
	}
}

func (s *Service) importReceived(ctx context.Context, p Principal, row uploadRow) (UploadResult, error) {
	request := ImportRequest{LibraryID: row.libraryID, DirectoryID: row.directoryID, Name: row.name, ModifiedMS: row.modifiedMS, reuse: row.reuse,
		recorded: func(ctx context.Context, tx *sql.Tx, assetID string) error {
			return recordUploadReceipt(ctx, tx, row, assetID, false, formatTime(s.now()))
		},
		paired: func(ctx context.Context, tx *sql.Tx, stillIDs []string) error {
			completed, err := json.Marshal(stillIDs)
			if err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, "UPDATE uploads SET state = 'done', asset_id = NULL, reused = 0, completed = ?, updated_at = ? WHERE id = ?",
				string(completed), formatTime(s.now()), row.id)
			return err
		}}
	// The library or directory may have changed while the bytes arrived;
	// then nothing will import them.
	name, lib, err := s.importTarget(ctx, p, request)
	if err != nil {
		if removeErr := s.root.Remove(uploadPath(row.id)); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
			return UploadResult{}, errors.Join(err, removeErr)
		}
		return UploadResult{}, err
	}
	staging := filepath.Join(stagingDir, s.randomHex()+".part")
	s.stagingMu.Lock()
	s.staging[staging] = struct{}{}
	s.stagingMu.Unlock()
	// The parts were written without syncing; the original must be on disk
	// before the object that links to it is.
	if err := s.syncUpload(row.id); err != nil {
		s.forgetStaging(staging)
		return UploadResult{}, err
	}
	if err := s.root.Rename(uploadPath(row.id), staging); err != nil {
		s.forgetStaging(staging)
		return UploadResult{}, err
	}
	staged, err := s.stageReceived(staging)
	if err != nil {
		return UploadResult{}, err
	}
	defer s.discardStaging(staged.name)
	if isVideoType(staged.mediaType) {
		if err := s.readVideo(ctx, &staged); err != nil {
			return UploadResult{}, err
		}
	}
	return s.uploadStaged(ctx, p, lib, name, request, staged)
}

func (s *Service) syncUpload(id string) error {
	file, err := s.root.OpenFile(uploadPath(id), os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	return errors.Join(file.Sync(), file.Close())
}

// importFailure says why an import failed, in the codes and messages the
// photo API answers a single-request upload with.
func importFailure(err error) UploadFailure {
	switch {
	case errors.Is(err, ErrNotFound):
		return UploadFailure{"not_found", "photo library item was not found"}
	case errors.Is(err, ErrForbidden):
		return UploadFailure{"forbidden", "this photo library item cannot be changed by you"}
	case errors.Is(err, ErrInvalidName):
		return UploadFailure{"validation_failed", err.Error()}
	case errors.Is(err, ErrInvalidMotion):
		return UploadFailure{"invalid_motion_photo", err.Error()}
	case errors.Is(err, ErrUnsupportedType):
		return UploadFailure{"unsupported_media_type", "支持 JPEG、PNG、HEIC 照片与 MP4、MOV 等常见视频；Live Photo 请同时选择照片与同名 MOV"}
	case errors.Is(err, ErrTooLarge):
		return UploadFailure{"too_large", err.Error()}
	case errors.Is(err, ErrInsufficientSpace):
		return UploadFailure{"insufficient_storage", err.Error()}
	case errors.Is(err, ffmpegworker.ErrUnavailable):
		return UploadFailure{"media_unavailable", "媒体解码服务暂不可用，请稍后重试"}
	case errors.Is(err, ffmpegworker.ErrUnreadable):
		return UploadFailure{"unreadable_media", "视频无法读取，请选择未修改的原件"}
	default:
		return UploadFailure{"internal_error", "the upload could not be imported"}
	}
}

func (s *Service) logUploadError(id string, err error) {
	if s.closed.Err() == nil {
		slog.Error("recording a photo upload failed", "upload", id, "error", err)
	}
}

// CancelUpload discards an upload that is still receiving, or forgets the
// result of a finished one. One being imported cannot be canceled.
func (s *Service) CancelUpload(ctx context.Context, p Principal, id string) error {
	row, err := s.uploadOf(ctx, p, id)
	if err != nil {
		return err
	}
	if row.state == UploadImporting {
		return ErrUploadState
	}
	deleted, err := s.db.ExecContext(ctx, "DELETE FROM uploads WHERE id = ? AND state = ?", id, row.state)
	if err != nil {
		return err
	}
	count, err := deleted.RowsAffected()
	if err != nil {
		return err
	}
	if count == 0 {
		// The importer can claim the row after uploadOf. Its part must
		// stay available until it moves it into staging.
		return ErrUploadState
	}
	if row.state == UploadReceiving {
		if err := s.root.Remove(uploadPath(id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

// ExpireUploads drops uploads no part arrived for in a day and finished
// results older than a week, and removes part files no upload owns. An
// importing upload owns its part file until the import moves it to staging.
func (s *Service) ExpireUploads(ctx context.Context) (int, error) {
	now := s.now()
	if _, err := s.db.ExecContext(ctx, "DELETE FROM venus_upload_receipts WHERE completed_at < ?",
		formatTime(now.Add(-venusUploadReceiptRetention))); err != nil {
		return 0, err
	}
	result, err := s.db.ExecContext(ctx, `DELETE FROM uploads WHERE (state = 'receiving' AND updated_at < ?)
OR (state IN ('done', 'failed') AND updated_at < ?)`, formatTime(now.Add(-uploadIdleRetention)), formatTime(now.Add(-uploadResultRetention)))
	if err != nil {
		return 0, err
	}
	expired, err := result.RowsAffected()
	if err != nil {
		return 0, err
	}
	entries, err := fs.ReadDir(s.root.FS(), uploadsDir)
	if err != nil {
		return int(expired), err
	}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".part")
		var owned bool
		if ok {
			if err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM uploads WHERE id = ? AND state IN ('receiving', 'importing'))", id).Scan(&owned); err != nil {
				return int(expired), err
			}
		}
		if !owned {
			if err := s.root.RemoveAll(filepath.Join(uploadsDir, entry.Name())); err != nil {
				return int(expired), err
			}
		}
	}
	return int(expired), nil
}

// interruptUploads fails the imports a stop cut short: their staging files
// are gone once the store is reconciled.
func (s *Service) interruptUploads(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `UPDATE uploads SET state = 'failed', error_code = 'interrupted',
error_message = 'the photo service stopped while importing; upload the file again', updated_at = ? WHERE state = 'importing'`, formatTime(s.now()))
	return err
}

// maxUploadResults is how many finished results one member keeps; older
// ones go first. Tests lower it.
var maxUploadResults = 1000

// FileKey names an original by what a browser knows of a file before
// reading it.
type FileKey struct {
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	ModifiedMS int64  `json:"lastModified"`
}

// MatchAssets finds, for each file, a photo or video p sees in the library
// that was uploaded with the same name, size and modification time; "" where
// there is none. Only resumable uploads record the modification time.
func (s *Service) MatchAssets(ctx context.Context, p Principal, libraryID string, files []FileKey) ([]string, error) {
	if len(files) > MaxAssetMatches {
		return nil, ErrTooManyMatches
	}
	lib, err := s.visibleLibrary(ctx, s.db, p, libraryID)
	if err != nil {
		return nil, err
	}
	matches := make([]string, len(files))
	if len(files) == 0 {
		return matches, nil
	}
	// Below five files, building the batch costs more than individual lookups.
	if len(files) >= 5 {
		if err := s.matchAssetBatch(ctx, p, lib, files, matches); err != nil {
			return nil, err
		}
		return matches, nil
	}

	statement, err := s.db.PrepareContext(ctx, matchAssetSQL(p, "a.name = ? AND a.modified_ms = ? AND o.size_bytes = ?"))
	if err != nil {
		return nil, err
	}
	defer func() { _ = statement.Close() }()
	for i, file := range files {
		key, ok := matchFileKey(file)
		if !ok {
			continue
		}
		err := statement.QueryRowContext(ctx, lib.id, key.Name, key.ModifiedMS, key.Size).Scan(&matches[i])
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	return matches, nil
}

func matchFileKey(file FileKey) (FileKey, bool) {
	name, ok := cleanName(file.Name)
	file.Name = name
	return file, ok && file.ModifiedMS > 0 && file.Size >= 0
}

// matchAssetSQL finds the first visible asset for a file key. Both lookup
// paths use the same eligibility and tie-break; keyCondition is fixed SQL.
func matchAssetSQL(p Principal, keyCondition string) string {
	return `SELECT a.id FROM assets a JOIN objects o ON o.id = a.object_id
WHERE a.library_id = ? AND ` + keyCondition + " AND " + listedAssets(p, "a") + `
ORDER BY a.imported_at, a.id LIMIT 1`
}

// matchAssetBatch feeds the same indexed lookup using one SQLite statement.
// json_each's integer key supplies the input position, including skipped keys.
func (s *Service) matchAssetBatch(ctx context.Context, p Principal, lib library, files []FileKey, matches []string) error {
	keys := make([]FileKey, len(files))
	hasValid := false
	for i, file := range files {
		if key, ok := matchFileKey(file); ok {
			keys[i] = key
			hasValid = true
		}
	}
	if !hasValid {
		return nil
	}
	data, err := json.Marshal(keys)
	if err != nil {
		return err
	}
	lookup := matchAssetSQL(p, `a.name = json_extract(input.value, '$.name')
AND a.modified_ms = json_extract(input.value, '$.lastModified') AND o.size_bytes = json_extract(input.value, '$.size')`)
	rows, err := s.db.QueryContext(ctx, `SELECT input.key, (`+lookup+`)
FROM json_each(?) AS input WHERE json_extract(input.value, '$.lastModified') > 0`, lib.id, string(data))
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var i int
		var id sql.NullString
		if err := rows.Scan(&i, &id); err != nil {
			return err
		}
		matches[i] = id.String
	}
	return rows.Err()
}

// sameContent finds a photo or video p sees in lib with the bytes of
// objectID, the first imported.
func (s *Service) sameContent(ctx context.Context, p Principal, lib library, objectID string) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT a.id FROM assets a WHERE a.library_id = ? AND a.object_id = ? AND `+listedAssets(p, "a")+`
ORDER BY a.imported_at, a.id LIMIT 1`, lib.id, objectID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}
