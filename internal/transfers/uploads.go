package transfers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// maxBatchBytes and maxRelativePathBytes bound what a browser may attach to
// an upload.
const (
	maxBatchBytes        = 64
	maxRelativePathBytes = 4096
)

// UploadRequest starts an upload of one file.
type UploadRequest struct {
	files.UploadRequest
	Batch        string
	RelativePath string
	LastModified int64
}

// BeginUpload checks and opens an upload. Nothing is recorded when it
// fails: the browser that asked shows why.
func (s *Service) BeginUpload(ctx context.Context, owner accounts.User, request UploadRequest) (Transfer, error) {
	if len(request.Batch) > maxBatchBytes || len(request.RelativePath) > maxRelativePathBytes || request.LastModified < 0 {
		return Transfer{}, ErrInvalid
	}
	s.mu.Lock()
	open := 0
	for _, live := range s.live {
		if live.owner.ID == owner.ID && live.transfer.Direction == Upload {
			open++
		}
	}
	s.mu.Unlock()
	if open >= maxLiveUploads {
		return Transfer{}, ErrTooManyUploads
	}
	request.ModTime = modTime(request.LastModified)
	pending, err := s.files.BeginUpload(ctx, owner, request.UploadRequest)
	if err != nil {
		return Transfer{}, err
	}
	location, err := s.location(ctx, owner, pending.SpaceID, pending.ParentID)
	if err != nil {
		_ = s.files.AbortUpload(ctx, owner, pending)
		return Transfer{}, err
	}
	now := s.now()
	t := Transfer{
		ID: s.newID(Upload), Direction: Upload, Kind: KindFile, Name: request.Name, Location: location,
		TotalBytes: request.Size, State: StateRunning, Batch: request.Batch, RelativePath: request.RelativePath,
		LastModified: request.LastModified, CreatedAt: now, UpdatedAt: now,
	}
	if err := s.store.save(ctx, owner.ID, t); err != nil {
		_ = s.files.AbortUpload(ctx, owner, pending)
		return Transfer{}, err
	}
	s.track(owner, t, pending)
	t.decorate()
	return t, nil
}

// modTime is a file's modification time from the milliseconds its browser
// reports: none for 0, which browsers give for an unknown one, or for a time
// that Unix nanoseconds cannot hold.
func modTime(milliseconds int64) time.Time {
	if milliseconds <= 0 || milliseconds > math.MaxInt64/int64(time.Millisecond) {
		return time.Time{}
	}
	return time.UnixMilli(milliseconds)
}

// UploadStatus reports an upload for resuming it: how far a live one is,
// or its durable outcome. A client that missed the final response must
// distinguish an unavailable receipt or a known terminal failure from an
// upload the service no longer knows.
func (s *Service) UploadStatus(ctx context.Context, owner accounts.User, id string) (Transfer, error) {
	if live := s.liveUpload(owner, id); live != nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		if live.uploadEnding != uploadNotEnding {
			return Transfer{}, ErrUploadReceiptPending
		}
		if live.upload == nil {
			return Transfer{}, ErrNotFound
		}
		t := live.snapshot(s.now())
		t.TransferredBytes = live.upload.Offset()
		return t, nil
	}
	t, err := s.store.get(ctx, owner.ID, id)
	if err != nil {
		return Transfer{}, err
	}
	if t.Direction != Upload || !t.State.finished() {
		return Transfer{}, ErrNotFound
	}
	return t, nil
}

// WriteUpload writes a part of an upload starting at offset and returns the
// bytes written. A failure keeps what was written, so the browser can resume
// once, for example, space was freed.
func (s *Service) WriteUpload(ctx context.Context, owner accounts.User, id string, offset int64, part io.Reader) (int64, error) {
	live := s.liveUpload(owner, id)
	if live == nil {
		return 0, ErrNotFound
	}
	live.op.Lock()
	defer s.unlockUpload(ctx, live)
	s.mu.Lock()
	upload, ending := live.upload, live.uploadEnding
	s.mu.Unlock()
	if ending != uploadNotEnding {
		return 0, ErrUploadReceiptPending
	}
	if upload == nil || !s.begin(live) {
		return 0, ErrCanceled
	}
	counted := &countingReader{reader: part, counted: offset, report: func(bytes int64) { s.progress(live, bytes) }}
	written, err := s.files.WriteUpload(ctx, upload, offset, counted)
	s.progress(live, upload.Offset())
	if s.end(live) {
		s.abort(context.WithoutCancel(ctx), live)
		return written, ErrCanceled
	}
	if err != nil && (counted.failed != nil && errors.Is(err, counted.failed) || ctx.Err() != nil) {
		return written, fmt.Errorf("%w: %v", ErrInterrupted, err)
	}
	return written, err
}

// FinishUpload saves a complete upload in its folder. When that fails the
// bytes are discarded and the transfer fails with the reason.
func (s *Service) FinishUpload(ctx context.Context, owner accounts.User, id string) (Transfer, error) {
	live := s.liveUpload(owner, id)
	if live == nil {
		t, err := s.store.get(ctx, owner.ID, id)
		if err != nil {
			return Transfer{}, err
		}
		if t.Direction != Upload || t.State != StateCompleted {
			return Transfer{}, ErrNotFound
		}
		t.decorate()
		return t, nil
	}
	live.op.Lock()
	defer s.unlockUpload(ctx, live)
	s.mu.Lock()
	if live.uploadEnding != uploadNotEnding {
		s.mu.Unlock()
		t, err := s.persistUploadReceipt(context.WithoutCancel(ctx), live)
		if err == nil && t.State != StateCompleted {
			return t, ErrCanceled
		}
		return t, err
	}
	if s.live[id] != live || live.canceled || live.upload == nil {
		s.mu.Unlock()
		return Transfer{}, ErrCanceled
	}
	live.uploadEnding = uploadFinalizing
	upload := live.upload
	s.mu.Unlock()

	var committed files.CommittedUpload
	commitErr := s.store.markFinalizing(ctx, owner.ID, id)
	if commitErr == nil {
		committed, commitErr = s.files.CommitUpload(ctx, owner, upload)
	}
	if commitErr != nil {
		s.abort(context.WithoutCancel(ctx), live)
		s.mu.Lock()
		s.captureUploadReceipt(live, live.snapshot(s.now()), StateFailed, FailureOf(commitErr))
		s.mu.Unlock()
	} else {
		s.mu.Lock()
		live.upload = nil
		t := live.snapshot(s.now())
		t.TransferredBytes = t.TotalBytes
		t.EntryID = committed.Entry.ID
		t.Replaced = committed.Replaced
		if committed.Entry.Name != t.Name {
			t.SavedName = committed.Entry.Name
		}
		s.captureUploadReceipt(live, t, StateCompleted, nil)
		s.mu.Unlock()
	}
	t, err := s.persistUploadReceipt(context.WithoutCancel(ctx), live)
	if commitErr == nil && s.changed != nil {
		s.changed(ctx, owner, committed.Entry.SpaceID)
	}
	if err != nil {
		return Transfer{}, err
	}
	return t, commitErr
}

func (s *Service) liveUpload(owner accounts.User, id string) *liveTransfer {
	s.mu.Lock()
	defer s.mu.Unlock()
	live, ok := s.live[id]
	if !ok || live.owner.ID != owner.ID || live.transfer.Direction != Upload {
		return nil
	}
	return live
}

// countingReader reports the position an upload has reached while a part
// is still being read, so progress moves within one large part.
type countingReader struct {
	reader  io.Reader
	counted int64
	report  func(int64)
	// failed is the read error that ended the part early, if any.
	failed error
}

func (c *countingReader) Read(buffer []byte) (int, error) {
	count, err := c.reader.Read(buffer)
	if count > 0 {
		c.counted += int64(count)
		c.report(c.counted)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		c.failed = err
	}
	return count, err
}
