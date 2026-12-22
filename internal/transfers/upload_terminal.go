package transfers

import (
	"context"
	"slices"
	"strings"
	"time"
)

type uploadEnding uint8

const (
	uploadNotEnding uploadEnding = iota
	uploadFinalizing
	uploadCanceling
	uploadExpiring
)

const (
	uploadReceiptTimeout   = 5 * time.Second
	shutdownReceiptTimeout = time.Second
)

// uploadReceipt stores the one result elected under Service.mu. Its transfer
// is immutable; a later attempt can only save this same value.
type uploadReceipt struct {
	transfer Transfer
	durable  bool
}

// captureUploadReceipt requires Service.mu and the winning terminal claim.
// An interrupted save must not change the receipt's terminal timestamp or
// turn a completed file back into one eligible to resume.
func (s *Service) captureUploadReceipt(live *liveTransfer, transfer Transfer, state State, failure *Failure) {
	live.uploadResult = &uploadReceipt{transfer: s.finish(transfer, state, failure)}
	live.dirty = false
}

// cancelUploadLocked is called with Service.mu held and releases it. It
// elects cancellation without waiting for a possibly blocked request body.
func (s *Service) cancelUploadLocked(ctx context.Context, live *liveTransfer) (Transfer, error) {
	won := live.uploadEnding == uploadNotEnding
	if won {
		live.uploadEnding = uploadCanceling
		live.canceled = true
		s.captureUploadReceipt(live, live.snapshot(s.now()), StateCanceled, nil)
	}
	s.mu.Unlock()

	t, err := s.persistUploadReceipt(context.WithoutCancel(ctx), live)
	if won && live.op.TryLock() {
		s.abort(context.WithoutCancel(ctx), live)
		live.op.Unlock()
	}
	return t, err
}

// unlockUpload handles a cancellation that found an upload operation holding
// op after that operation's last cancellation check. Either this function
// or the canceling caller owns op for cleanup; abort takes the temporary
// pointer only once. No operation can start reading bytes after the claim.
func (s *Service) unlockUpload(ctx context.Context, live *liveTransfer) {
	live.op.Unlock()
	s.mu.Lock()
	cleanup := live.uploadEnding == uploadCanceling && live.upload != nil
	s.mu.Unlock()
	if cleanup && live.op.TryLock() {
		s.abort(context.WithoutCancel(ctx), live)
		live.op.Unlock()
	}
}

// persistUploadReceipt serializes with ordinary writes using the store's
// single connection. The membership check comes after reserving that
// connection, so account removal either invalidates this save or deletes
// its row after the connection is returned. A read-only request never calls
// this method.
func (s *Service) persistUploadReceipt(ctx context.Context, live *liveTransfer) (Transfer, error) {
	s.mu.Lock()
	result := live.uploadResult
	if result == nil {
		s.mu.Unlock()
		return Transfer{}, ErrUploadReceiptPending
	}
	t := result.transfer
	durable := result.durable
	s.mu.Unlock()
	if durable {
		t.decorate()
		return t, nil
	}

	ctx, cancel := context.WithTimeout(ctx, uploadReceiptTimeout)
	defer cancel()
	conn, err := s.store.db.Conn(ctx)
	if err != nil {
		s.logger.ErrorContext(ctx, "reserve upload receipt connection", "transfer_id", t.ID, "error", err)
		return Transfer{}, ErrUploadReceiptPending
	}
	defer func() { _ = conn.Close() }()

	s.mu.Lock()
	if result.durable {
		s.mu.Unlock()
		t.decorate()
		return t, nil
	}
	if s.live[t.ID] != live {
		s.mu.Unlock()
		return Transfer{}, ErrNotFound
	}
	s.mu.Unlock()
	if err := saveTransfer(ctx, conn, live.owner.ID, t); err != nil {
		s.logger.ErrorContext(ctx, "save upload receipt", "transfer_id", t.ID, "error", err)
		return Transfer{}, ErrUploadReceiptPending
	}
	s.mu.Lock()
	if s.live[t.ID] == live {
		result.durable = true
		delete(s.live, t.ID)
	}
	durable = result.durable
	s.mu.Unlock()
	if !durable {
		return Transfer{}, ErrNotFound
	}
	t.decorate()
	return t, nil
}

// pendingUploadReceipts starts just after the last attempted ID, wrapping
// once. Advancing the cursor even on a timeout lets the next maintenance
// pass start with a different upload rather than always retrying a stuck one.
func (s *Service) pendingUploadReceipts() []*liveTransfer {
	s.mu.Lock()
	cursor := s.receiptCursor
	var pending []*liveTransfer
	for _, live := range s.live {
		if live.uploadResult != nil {
			pending = append(pending, live)
		}
	}
	s.mu.Unlock()
	slices.SortFunc(pending, func(left, right *liveTransfer) int {
		return strings.Compare(left.transfer.ID, right.transfer.ID)
	})
	for i, live := range pending {
		if live.transfer.ID > cursor {
			return append(pending[i:], pending[:i]...)
		}
	}
	return pending
}

// flushUploadReceipts follows ordinary progress and expiry in Run. The
// budget covers the entire pass (one second for the final shutdown attempt).
// No file processing or request replay is performed here.
func (s *Service) flushUploadReceipts(ctx context.Context, budget time.Duration) {
	pending := s.pendingUploadReceipts()
	if len(pending) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	for _, live := range pending {
		if ctx.Err() != nil {
			break
		}
		s.mu.Lock()
		s.receiptCursor = live.transfer.ID
		s.mu.Unlock()
		_, _ = s.persistUploadReceipt(ctx, live)
	}
}
