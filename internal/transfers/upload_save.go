package transfers

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filebroker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/filesystem"
)

const (
	// saveAnswerWithin is how long the request with an upload's last bytes
	// waits for the file to be saved. Writing a large file out to hard disks
	// can take longer; the request then answers that the receipt is not
	// available yet, and the browser asks again. It must stay below
	// tusupload.NetworkTimeout, which ends a request that waits.
	saveAnswerWithin = 30 * time.Second
	// saveRetryAfter is how long a received upload waits to be saved again.
	saveRetryAfter = 30 * time.Second
	// maxUnexplainedSaves is how many attempts in a row may fail for a reason
	// that is not known to pass, about five minutes of them. The upload then
	// fails with that reason instead of waiting for a day.
	maxUnexplainedSaves = 10
	// commitWithin bounds one attempt to put a received upload in its folder,
	// which no request ends: a File Broker that does not answer, as on a
	// failing disk, would keep the upload from being canceled and the space
	// from being scanned. An attempt that runs out counts as one without an
	// answer. Writing out a large file may take minutes; the next attempt
	// finds it written.
	commitWithin = 5 * time.Minute
	// abortWithin bounds removing the temporary of an upload that is given up,
	// for which the user's cancellation waits; reconciliation removes one that
	// is left.
	abortWithin = 10 * time.Second
	// closeSavesWithin bounds how long Close waits for uploads being saved,
	// within what the system unit leaves after serve's shutdownGrace.
	closeSavesWithin = 3 * time.Second
)

// uploadSave is one attempt to save a received upload in its folder.
type uploadSave struct {
	done     chan struct{}
	transfer Transfer
	err      error
}

// FinishUpload saves a received upload in its folder. The save belongs to
// the service, not to the request: it goes on when the browser leaves or the
// request ends first, which answers ErrUploadReceiptPending. A failure that
// may pass, such as an offline volume, keeps the bytes and Run saves them
// again; any other discards them, and the transfer fails with the reason.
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
	save := s.startSave(ctx, live)
	timer := time.NewTimer(s.saveAnswerWithin)
	defer timer.Stop()
	select {
	case <-save.done:
		return save.transfer, save.err
	case <-timer.C:
	case <-ctx.Done():
	}
	return Transfer{}, ErrUploadReceiptPending
}

// startSave starts saving an upload, or joins the attempt under way.
func (s *Service) startSave(ctx context.Context, live *liveTransfer) *uploadSave {
	s.mu.Lock()
	defer s.mu.Unlock()
	if live.saving != nil {
		return live.saving
	}
	save := &uploadSave{done: make(chan struct{})}
	if s.closed {
		save.err = ErrUploadReceiptPending
		close(save.done)
		return save
	}
	live.saving = save
	ctx = context.WithoutCancel(ctx)
	s.saves.Go(func() {
		save.transfer, save.err = s.saveUpload(ctx, live)
		s.mu.Lock()
		live.saving, live.triedAt = nil, s.now()
		s.mu.Unlock()
		close(save.done)
	})
	return save
}

func (s *Service) saveUpload(ctx context.Context, live *liveTransfer) (Transfer, error) {
	live.op.Lock()
	defer s.unlockUpload(ctx, live)
	owner, id := live.owner, live.transfer.ID
	s.mu.Lock()
	if live.uploadEnding != uploadNotEnding {
		s.mu.Unlock()
		t, err := s.persistUploadReceipt(ctx, live)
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
		commitCtx, cancel := context.WithTimeout(ctx, s.commitWithin)
		committed, commitErr = s.files.CommitUpload(commitCtx, owner, upload)
		cancel()
	}
	if errors.Is(commitErr, files.ErrUploadUnlisted) {
		s.logger.WarnContext(ctx, "uploaded file waits for its folder to be listed", "transfer_id", id, "error", commitErr)
		commitErr = nil
	}
	// The browser does not know an empty file's upload until it is saved, and
	// would send it again beside one that is kept.
	if commitErr != nil && upload.Size > 0 && upload.Retryable(commitErr) && s.keepUpload(live, commitErr) {
		s.logger.WarnContext(ctx, "uploaded file could not be saved yet", "transfer_id", id, "error", commitErr)
		if blocked := volumeFailure(commitErr); blocked != nil {
			return Transfer{}, commitErr
		}
		return Transfer{}, ErrUploadReceiptPending
	}
	if commitErr != nil && upload.MayBeSaved() {
		commitErr = fmt.Errorf("%w: %w", files.ErrUploadUnsettled, commitErr)
	}
	if commitErr != nil {
		s.abort(ctx, live)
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
	t, err := s.persistUploadReceipt(ctx, live)
	if commitErr == nil && s.changed != nil {
		s.changed(ctx, owner, committed.Entry.SpaceID)
	}
	if err != nil {
		return Transfer{}, err
	}
	return t, commitErr
}

// keepUpload returns an upload that could not be saved to the ones that
// wait: it can be saved again or canceled, and a restart loses it like any
// other, unless the file may be in its folder already. It reports false when
// nothing follows the upload any more, or when saving it failed too often.
func (s *Service) keepUpload(live *liveTransfer, err error) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.live[live.transfer.ID] != live {
		return false
	}
	if mayPass(err) {
		live.unexplained = 0
	} else if live.unexplained++; live.unexplained >= maxUnexplainedSaves {
		return false
	}
	live.uploadEnding = uploadNotEnding
	live.saveError = err
	live.mayBeSaved = live.upload.MayBeSaved()
	live.transfer.Replaced = live.upload.Replaced()
	// Saving the progress again replaces the mark of a save under way.
	live.dirty = true
	return true
}

// saveReceived saves again the uploads that have every byte and that no
// request is saving, as their owners.
func (s *Service) saveReceived(ctx context.Context) {
	s.mu.Lock()
	ready := s.now().Add(-saveRetryAfter)
	var received []*liveTransfer
	for _, live := range s.live {
		if live.received() && live.uploadEnding == uploadNotEnding && live.active == 0 && live.saving == nil &&
			!live.lastActivity.After(ready) && !live.triedAt.After(ready) {
			received = append(received, live)
		}
	}
	s.mu.Unlock()
	if len(received) == 0 {
		return
	}
	sessions := s.sessions(ctx)
	for _, live := range received {
		// Without a session the File Broker lets nobody act as the owner.
		if userCtx, ok := asOwner(ctx, sessions, live.owner.ID); ok {
			s.startSave(userCtx, live)
		}
	}
}

// received reports an upload whose bytes have all arrived, and that waits to
// be saved. The caller holds Service.mu.
func (l *liveTransfer) received() bool {
	return l.upload != nil && l.upload.Offset() == l.upload.Size
}

// mayPass reports whether what kept an upload from being saved is known to end
// by itself or by what its owner does: the volume, their session, or a File
// Broker that went away.
func mayPass(err error) bool {
	return volumeFailure(err) != nil || errors.Is(err, filesystem.ErrUnauthenticated) ||
		errors.Is(err, filebroker.ErrUnavailable) || errors.Is(err, context.DeadlineExceeded)
}

// volumeFailure is the failure of a save when the volume is what keeps the
// file from being saved, which its owner can do something about.
func volumeFailure(err error) *Failure {
	if err == nil {
		return nil
	}
	if failure := FailureOf(err); failure.Code == "volume_unavailable" || failure.Code == "insufficient_storage" {
		return failure
	}
	return nil
}

// asOwner attaches one of the owner's sessions, if there is any, so that the
// File Broker acts as them.
func asOwner(ctx context.Context, sessions []accounts.Session, ownerID string) (context.Context, bool) {
	for _, session := range sessions {
		if session.User.ID == ownerID {
			return accounts.WithSessionToken(ctx, session.Token), true
		}
	}
	return ctx, false
}

// finishSaves waits for the uploads being saved before the database closes;
// what is still being saved then may or may not end up in its folder, and
// the next start says so (store.recover).
func (s *Service) finishSaves() {
	finished := make(chan struct{})
	go func() {
		s.saves.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(closeSavesWithin):
		s.logger.Warn("stopped while uploads were still being saved")
	}
}
