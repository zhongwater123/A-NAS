package transfers

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

type gatedUploadReader struct {
	entered chan struct{}
	release chan struct{}
}

func (r gatedUploadReader) Read([]byte) (int, error) {
	close(r.entered)
	<-r.release
	return 0, io.EOF
}

func TestUploadCancelDoesNotWaitForBlockedBody(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "blocked.txt", 6)
	s := f.service
	reader := gatedUploadReader{entered: make(chan struct{}), release: make(chan struct{})}
	defer func() {
		select {
		case <-reader.release:
		default:
			close(reader.release)
		}
	}()
	written := make(chan error, 1)
	go func() {
		_, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, reader)
		written <- err
	}()
	select {
	case <-reader.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not enter the simulated body read")
	}
	type result struct {
		item Transfer
		err  error
	}
	canceled := make(chan result, 1)
	go func() {
		got, err := s.Cancel(f.ctx, f.alice, item.ID)
		canceled <- result{item: got, err: err}
	}()
	select {
	case got := <-canceled:
		if got.err != nil || got.item.State != StateCanceled {
			t.Fatalf("Cancel while body is blocked = %#v, %v", got.item, got.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Cancel waited for the body reader")
	}

	close(reader.release)
	select {
	case err := <-written:
		if !errors.Is(err, ErrCanceled) {
			t.Fatalf("WriteUpload after cancellation = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("writer did not release canceled upload")
	}
	if temps, err := filepath.Glob(filepath.Join(f.root, ".a-nas-upload-*")); err != nil || len(temps) != 0 {
		t.Fatalf("canceled upload temporaries = %v, %v", temps, err)
	}
	if _, err := s.FinishUpload(f.ctx, f.alice, item.ID); err == nil {
		t.Fatal("a canceled upload reported successful finish")
	}
}

func TestUploadCompletedReceiptRetriesOnlyItsSave(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "receipt.txt", 5)
	s := f.service
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, `
CREATE TRIGGER reject_completed_receipt BEFORE UPDATE ON transfers WHEN NEW.state = 'completed'
BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`); err != nil {
		t.Fatal(err)
	}
	stoppedAt := f.clock()
	if got, err := s.FinishUpload(f.ctx, f.alice, item.ID); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("failed receipt save returned %#v, %v", got, err)
	}
	if body, err := os.ReadFile(filepath.Join(f.root, "receipt.txt")); err != nil || string(body) != "hello" {
		t.Fatalf("saved file = %q, %v", body, err)
	}
	if _, err := s.UploadStatus(f.ctx, f.alice, item.ID); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("status of unavailable receipt = %v", err)
	}
	if got, err := s.Cancel(f.ctx, f.alice, item.ID); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("a losing cancel while the save fails returned %#v, %v", got, err)
	}
	if got := f.state(t, f.alice, item.ID); got.State.finished() {
		t.Fatalf("list reported an undurable receipt: %#v", got)
	}
	if _, err := s.store.db.ExecContext(f.ctx, "DROP TRIGGER reject_completed_receipt"); err != nil {
		t.Fatal(err)
	}
	f.advance(time.Minute)
	s.flushUploadReceipts(f.ctx, uploadReceiptTimeout)
	got, err := s.UploadStatus(f.ctx, f.alice, item.ID)
	if err != nil || got.State != StateCompleted || got.EntryID == "" || got.FinishedAt == nil ||
		!got.FinishedAt.Equal(stoppedAt) {
		t.Fatalf("recovered terminal receipt = %#v, %v", got, err)
	}
	if count := len(f.changed); count != 1 {
		t.Fatalf("one actual commit notification, got %d", count)
	}
	again, err := s.Cancel(f.ctx, f.alice, item.ID)
	if err != nil || again.EntryID != got.EntryID || again.State != StateCompleted {
		t.Fatalf("later cancel changed completed receipt = %#v, %v", again, err)
	}
}

type gatedUploadRename struct {
	files.FileSystem
	entered chan struct{}
	release chan struct{}
}

func (g gatedUploadRename) Rename(ctx context.Context, from, to string) error {
	if filepath.Base(to) == "deciding.txt" {
		close(g.entered)
		<-g.release
	}
	return g.FileSystem.Rename(ctx, from, to)
}

func TestUploadCancelCannotOverwriteClaimedFinalization(t *testing.T) {
	gate := gatedUploadRename{entered: make(chan struct{}), release: make(chan struct{})}
	defer func() {
		select {
		case <-gate.release:
		default:
			close(gate.release)
		}
	}()
	f := newFixtureWithFileSystem(t, func(volume string) files.FileSystem {
		gate.FileSystem = files.NewRootFileSystem(volume, true)
		return gate
	})
	item := f.beginUpload(t, f.alice, "deciding.txt", 5)
	s := f.service
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() {
		_, err := s.FinishUpload(f.ctx, f.alice, item.ID)
		finished <- err
	}()
	select {
	case <-gate.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("finish did not reach the simulated rename")
	}
	canceled := make(chan error, 1)
	go func() {
		_, err := s.Cancel(f.ctx, f.alice, item.ID)
		canceled <- err
	}()
	select {
	case err := <-canceled:
		if err == nil || FailureOf(err).Code != "upload_receipt_pending" {
			t.Fatalf("Cancel while rename is blocked = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Cancel waited for the final file rename")
	}
	if got, err := s.store.get(f.ctx, f.alice.ID, item.ID); err != nil || got.State.finished() {
		t.Fatalf("a competing cancellation wrote a terminal receipt: %#v, %v", got, err)
	}
	close(gate.release)
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("finish did not return after releasing the rename")
	}
	got, err := s.Cancel(f.ctx, f.alice, item.ID)
	if err != nil || got.State != StateCompleted || got.EntryID == "" {
		t.Fatalf("later Cancel returned %#v, %v", got, err)
	}
}

func TestCanceledUploadReceiptRetriesWithoutResumingBytes(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "discard.txt", 5)
	s := f.service
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("he")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, `
CREATE TRIGGER reject_canceled_receipt BEFORE UPDATE ON transfers WHEN NEW.state = 'canceled'
BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`); err != nil {
		t.Fatal(err)
	}
	stoppedAt := f.clock()
	if got, err := s.Cancel(f.ctx, f.alice, item.ID); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("failed receipt save returned %#v, %v", got, err)
	}
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 2, strings.NewReader("llo")); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("write while cancellation is pending = %v", err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, "DROP TRIGGER reject_canceled_receipt"); err != nil {
		t.Fatal(err)
	}
	f.advance(time.Minute)
	s.flushUploadReceipts(f.ctx, uploadReceiptTimeout)
	got, err := s.Get(f.ctx, f.alice, item.ID)
	if err != nil || got.State != StateCanceled || got.FinishedAt == nil || !got.FinishedAt.Equal(stoppedAt) {
		t.Fatalf("recovered cancellation = %#v, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(f.root, "discard.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled upload left a final file: %v", err)
	}
}

func TestPendingUploadReceiptCannotRecreateRemovedAccountHistory(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "owner-removed.txt", 5)
	s := f.service
	live := s.liveUpload(f.alice, item.ID)
	if live == nil {
		t.Fatal("new upload is not tracked")
	}
	if _, err := s.store.db.ExecContext(f.ctx, `
CREATE TRIGGER reject_canceled_receipt BEFORE UPDATE ON transfers WHEN NEW.state = 'canceled'
BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Cancel(f.ctx, f.alice, item.ID); err == nil || FailureOf(err).Code != "upload_receipt_pending" {
		t.Fatalf("failed receipt save returned %#v, %v", got, err)
	}
	if err := s.RemoveAccount(f.ctx, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, "DROP TRIGGER reject_canceled_receipt"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.persistUploadReceipt(f.ctx, live); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale receipt retry after removal = %v", err)
	}
	if _, err := s.Get(f.ctx, f.alice, item.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale retry recreated removed account history: %v", err)
	}
}

func TestPendingUploadReceiptQueueContinuesAfterLastAttempt(t *testing.T) {
	s := &Service{
		receiptCursor: "middle",
		live: map[string]*liveTransfer{
			"first":     {transfer: Transfer{ID: "first"}, uploadResult: &uploadReceipt{}},
			"middle":    {transfer: Transfer{ID: "middle"}, uploadResult: &uploadReceipt{}},
			"last":      {transfer: Transfer{ID: "last"}, uploadResult: &uploadReceipt{}},
			"zzz":       {transfer: Transfer{ID: "zzz"}, uploadResult: &uploadReceipt{}},
			"receiving": {transfer: Transfer{ID: "receiving"}},
		},
	}
	var got []string
	for _, live := range s.pendingUploadReceipts() {
		got = append(got, live.transfer.ID)
	}
	if want := []string{"zzz", "first", "last", "middle"}; !slices.Equal(got, want) {
		t.Fatalf("queue after stalled attempt = %v; want %v", got, want)
	}
}

func TestRestartAfterCommitWithoutReceiptMustNotReplayUpload(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "saved.txt", 5)
	s := f.service
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, `
CREATE TRIGGER reject_completed_receipt BEFORE UPDATE ON transfers WHEN NEW.state = 'completed'
BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	f.open(t)
	got := f.state(t, f.alice, item.ID)
	if got.State != StateFailed || got.Error == nil || got.Error.Code != "upload_result_unknown" {
		t.Fatalf("after restart committed file must not look like lost progress: %+v", got.Error)
	}
	if body, err := os.ReadFile(filepath.Join(f.root, "saved.txt")); err != nil || string(body) != "hello" {
		t.Fatalf("saved file = %q, %v", body, err)
	}
}

func TestUploadMarkerFailureDoesNotCommit(t *testing.T) {
	f := newFixture(t)
	item := f.beginUpload(t, f.alice, "blocked.txt", 5)
	s := f.service
	if _, err := s.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.db.ExecContext(f.ctx, `
CREATE TRIGGER reject_marker BEFORE UPDATE ON transfers WHEN NEW.error_code = 'upload_receipt_pending'
BEGIN SELECT RAISE(ABORT, 'simulated marker failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
		t.Fatalf("finish without a marker = %v, want ErrUploadReceiptPending", err)
	}
	if _, err := os.Stat(filepath.Join(f.root, "blocked.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected destination after marker failure: %v", err)
	}
	if got := f.state(t, f.alice, item.ID); got.State != StateRunning {
		t.Fatalf("state = %v, want the upload kept", got.State)
	}
	if _, err := s.store.db.ExecContext(f.ctx, "DROP TRIGGER reject_marker"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.FinishUpload(f.ctx, f.alice, item.ID); err != nil || got.State != StateCompleted {
		t.Fatalf("finish once the marker can be saved = %#v, %v", got, err)
	}
	f.wantContent(t, "blocked.txt", "hello")
}
