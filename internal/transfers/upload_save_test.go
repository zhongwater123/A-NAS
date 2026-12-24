package transfers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filebroker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/filesystem"
	"github.com/zhongwater123/A-NAS/internal/tusupload"
)

// savingFiles answers the renames that give uploads their names; rename is
// asked first and may rename itself.
type savingFiles struct {
	files.FileSystem
	rename func(ctx context.Context, from, to string, rename func() error) error
}

func (s *savingFiles) Rename(ctx context.Context, from, to string) error {
	rename := func() error { return s.FileSystem.Rename(ctx, from, to) }
	if s.rename == nil || !strings.Contains(from, ".a-nas-upload-") {
		return rename()
	}
	return s.rename(ctx, from, to, rename)
}

func newSavingFixture(t *testing.T) (*fixture, *savingFiles) {
	t.Helper()
	fsys := &savingFiles{}
	f := newFixtureWithFileSystem(t, func(volume string) files.FileSystem {
		fsys.FileSystem = files.NewRootFileSystem(volume, true)
		return fsys
	})
	return f, fsys
}

// receive sends an upload in full, without saving it.
func (f *fixture) receive(t *testing.T, name, content string) Transfer {
	t.Helper()
	item := f.beginUpload(t, f.alice, name, int64(len(content)))
	if _, err := f.service.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	return item
}

// signIn gives the service a session to act as alice with.
func (f *fixture) signIn() {
	f.service.sessions = func(context.Context) []accounts.Session {
		return []accounts.Session{{User: f.alice, Token: "alice"}}
	}
}

func (f *fixture) wantFinished(t *testing.T, id string) Transfer {
	t.Helper()
	f.service.saves.Wait()
	got := f.state(t, f.alice, id)
	if !got.State.finished() {
		t.Fatalf("transfer after its save = %#v", got)
	}
	return got
}

func (f *fixture) restart(t *testing.T) {
	t.Helper()
	if err := f.service.Close(); err != nil {
		t.Fatal(err)
	}
	f.open(t)
}

func (f *fixture) wantContent(t *testing.T, name, want string) {
	t.Helper()
	if body, err := os.ReadFile(filepath.Join(f.root, name)); err != nil || string(body) != want {
		t.Fatalf("%s = %q, %v; want %q", name, body, err, want)
	}
}

func (f *fixture) wantNoTemporaries(t *testing.T) {
	t.Helper()
	if left, err := filepath.Glob(filepath.Join(f.root, ".a-nas-upload-*")); err != nil || len(left) != 0 {
		t.Fatalf("temporaries = %v, %v", left, err)
	}
}

// The browser leaves, or the save outlasts what a request may wait, while
// the last step of a large file is under way: the file is saved all the same.
func TestASaveOutlivesTheRequestThatStartedIt(t *testing.T) {
	if saveAnswerWithin >= tusupload.NetworkTimeout {
		t.Errorf("a request waits %s for a save, but tusd ends it after %s", saveAnswerWithin, tusupload.NetworkTimeout)
	}
	for _, end := range []struct {
		name string
		wait time.Duration
		left bool
	}{{"the browser left", time.Minute, true}, {"the save is slow", time.Millisecond, false}} {
		t.Run(end.name, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			f.service.saveAnswerWithin = end.wait
			saving, release := make(chan struct{}), make(chan struct{})
			fsys.rename = func(ctx context.Context, _, _ string, rename func() error) error {
				close(saving)
				<-release
				// The File Broker client gives up once its context ended.
				if err := ctx.Err(); err != nil {
					return err
				}
				return rename()
			}
			item := f.receive(t, "movie.mkv", "every byte")
			ctx, leave := context.WithCancel(f.ctx)
			defer leave()
			answered := make(chan error, 1)
			go func() {
				_, err := f.service.FinishUpload(ctx, f.alice, item.ID)
				answered <- err
			}()
			<-saving
			if end.left {
				leave()
			}
			if err := <-answered; !errors.Is(err, ErrUploadReceiptPending) {
				t.Fatalf("FinishUpload() during the save = %v, want ErrUploadReceiptPending", err)
			}
			if _, err := f.service.UploadStatus(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
				t.Fatalf("UploadStatus() during the save = %v, want ErrUploadReceiptPending", err)
			}
			f.advance(10 * time.Minute)
			if got := f.state(t, f.alice, item.ID); got.State != StateRunning {
				t.Fatalf("other browsers see the upload as %s while it is saved", got.State)
			}
			close(release)
			if got := f.wantFinished(t, item.ID); got.State != StateCompleted || got.EntryID == "" {
				t.Fatalf("transfer = %#v", got)
			}
			f.wantContent(t, "movie.mkv", "every byte")
			// The browser comes back and asks again.
			if got, err := f.service.UploadStatus(f.ctx, f.alice, item.ID); err != nil || got.State != StateCompleted {
				t.Fatalf("UploadStatus() after the save = %#v, %v", got, err)
			}
		})
	}
}

// A save that fails for a reason that passes keeps the bytes, and the service
// saves the file by itself once it can.
func TestAFailedSaveKeepsTheBytesAndIsRetried(t *testing.T) {
	broker := errors.New("the file broker went away")
	for _, failure := range []struct {
		err, answer error
	}{
		{files.ErrVolumeUnavailable, files.ErrVolumeUnavailable},
		{files.ErrInsufficientSpace, files.ErrInsufficientSpace},
		{broker, ErrUploadReceiptPending},
	} {
		t.Run(failure.err.Error(), func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			fsys.rename = func(context.Context, string, string, func() error) error { return failure.err }
			item := f.receive(t, "movie.mkv", "every byte")
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, failure.answer) {
				t.Fatalf("FinishUpload() = %v, want %v", err, failure.answer)
			}
			// Reporting its length would tell the browser that it is saved.
			if got, err := f.service.UploadStatus(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
				t.Fatalf("UploadStatus() = %#v, %v; want ErrUploadReceiptPending", got, err)
			}
			// The list says when the volume is what keeps it from being saved.
			items, err := f.service.List(f.ctx, f.alice)
			if err != nil || len(items) != 1 {
				t.Fatalf("List() = %v, %v", items, err)
			}
			if want := volumeFailure(failure.err); (items[0].Error == nil) != (want == nil) || want != nil && *items[0].Error != *want {
				t.Fatalf("the waiting upload's error = %v, want %v", items[0].Error, want)
			}
			fsys.rename = nil
			f.signIn()
			f.service.saveReceived(f.ctx)
			f.service.saves.Wait()
			if got := f.state(t, f.alice, item.ID); got.State != StateRunning {
				t.Fatalf("saved again at once: %#v", got)
			}
			f.advance(saveRetryAfter)
			f.service.saveReceived(f.ctx)
			if got := f.wantFinished(t, item.ID); got.State != StateCompleted || got.EntryID == "" || got.Error != nil {
				t.Fatalf("transfer = %#v", got)
			}
			f.wantContent(t, "movie.mkv", "every byte")
			f.wantNoTemporaries(t)
			if len(f.changed) != 1 {
				t.Fatalf("the space changed %d times, want once", len(f.changed))
			}
		})
	}
}

// A File Broker that never answers, as on a failing disk, holds an attempt
// only for so long. The upload can then be canceled, or is saved once the
// broker answers again.
func TestASaveWithoutAnAnswerEnds(t *testing.T) {
	for _, next := range []string{"saved again", "canceled"} {
		t.Run(next, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			f.service.commitWithin = 50 * time.Millisecond
			fsys.rename = func(ctx context.Context, _, _ string, _ func() error) error {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(10 * time.Second):
					return errors.New("the save waits without end")
				}
			}
			item := f.receive(t, "movie.mkv", "every byte")
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
				t.Fatalf("FinishUpload() = %v, want ErrUploadReceiptPending", err)
			}
			f.service.mu.Lock()
			saveError := f.service.live[item.ID].saveError
			f.service.mu.Unlock()
			if !errors.Is(saveError, context.DeadlineExceeded) {
				t.Fatalf("the attempt ended with %v, want its time to run out", saveError)
			}
			fsys.rename = nil
			if next == "canceled" {
				if got, err := f.service.Cancel(f.ctx, f.alice, item.ID); err != nil || got.State != StateCanceled {
					t.Fatalf("Cancel() = %#v, %v", got, err)
				}
				f.wantNoTemporaries(t)
				return
			}
			f.signIn()
			f.advance(saveRetryAfter)
			f.service.saveReceived(f.ctx)
			if got := f.wantFinished(t, item.ID); got.State != StateCompleted {
				t.Fatalf("transfer = %#v", got)
			}
			f.wantContent(t, "movie.mkv", "every byte")
		})
	}
}

// A File Broker that went away may have renamed the file before its answer
// was lost: the file is neither saved twice nor emptied as a leftover.
func TestARenameWhoseAnswerWasLostIsFoundAgain(t *testing.T) {
	for _, next := range []string{"saved again", "canceled"} {
		t.Run(next, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			fsys.rename = func(_ context.Context, _, _ string, rename func() error) error {
				if err := rename(); err != nil {
					return err
				}
				return errors.New("the file broker went away")
			}
			item := f.receive(t, "movie.mkv", "every byte")
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
				t.Fatalf("FinishUpload() = %v, want ErrUploadReceiptPending", err)
			}
			// The folder is listed meanwhile, which catalogs the file.
			entries, err := f.files.List(f.ctx, f.alice, f.shared.ID, "")
			if err != nil || len(entries) != 1 {
				t.Fatalf("List() = %v, %v", entries, err)
			}
			if next == "canceled" {
				if _, err := f.service.Cancel(f.ctx, f.alice, item.ID); err != nil {
					t.Fatal(err)
				}
				f.wantContent(t, "movie.mkv", "every byte")
				return
			}
			f.signIn()
			f.advance(saveRetryAfter)
			f.service.saveReceived(f.ctx)
			if got := f.wantFinished(t, item.ID); got.State != StateCompleted || got.EntryID != entries[0].ID || got.SavedName != "" {
				t.Fatalf("transfer = %#v, want the listed %s completed", got, entries[0].ID)
			}
			f.wantContent(t, "movie.mkv", "every byte")
			if entries, err := f.files.List(f.ctx, f.alice, f.shared.ID, ""); err != nil || len(entries) != 1 {
				t.Fatalf("List() after the save = %v, %v", entries, err)
			}
		})
	}
}

// While nobody knows whether a file got its name, nothing may tell the browser
// to send it again: not a restart, a day without an answer, or a later attempt
// that finds neither the temporary nor the file, because it was moved away.
func TestAnUploadThatMayBeSavedIsNeverSentAgain(t *testing.T) {
	for _, test := range []struct {
		name  string
		lost  bool
		event func(f *fixture, t *testing.T)
		code  string
	}{
		{"restart", true, (*fixture).restart, "upload_result_unknown"},
		{"restart, never renamed", false, (*fixture).restart, "service_restarted"},
		{"a day", true, func(f *fixture, _ *testing.T) {
			f.advance(abandonedAfter + time.Minute)
			f.service.endAbandoned(f.ctx)
			f.service.flushUploadReceipts(f.ctx, uploadReceiptTimeout)
		}, "upload_result_unknown"},
		{"moved away", true, func(f *fixture, t *testing.T) {
			if err := os.Rename(filepath.Join(f.root, "movie.mkv"), filepath.Join(t.TempDir(), "movie.mkv")); err != nil {
				t.Fatal(err)
			}
			f.signIn()
			f.advance(saveRetryAfter)
			f.service.saveReceived(f.ctx)
			f.service.saves.Wait()
		}, "upload_result_unknown"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			fsys.rename = func(_ context.Context, _, _ string, rename func() error) error {
				if !test.lost {
					return files.ErrVolumeUnavailable
				}
				if err := rename(); err != nil {
					return err
				}
				return errors.New("the file broker went away")
			}
			item := f.receive(t, "movie.mkv", "every byte")
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); err == nil {
				t.Fatal("FinishUpload() reported the file saved")
			}
			// Another browser may record a pause meanwhile.
			f.service.flush(f.ctx)
			if _, err := f.service.Pause(f.ctx, f.alice, item.ID); err != nil {
				t.Fatal(err)
			}
			test.event(f, t)
			if got := f.state(t, f.alice, item.ID); got.State != StateFailed || got.Error == nil || got.Error.Code != test.code {
				t.Fatalf("transfer = %#v, want failed with %s", got, test.code)
			}
		})
	}
}

// A reason nobody knows to pass, such as a catalog that answers every attempt
// with the same error, ends the upload after some minutes. One that is known
// to pass is waited out for a day, however often it came.
func TestASaveThatKeepsFailingIsGivenUp(t *testing.T) {
	for _, test := range []struct {
		name string
		err  error
		code string
	}{
		{"unexplained", errors.New("the catalog is damaged"), "upload_result_unknown"},
		{"offline volume", files.ErrVolumeUnavailable, ""},
		{"no File Broker", fmt.Errorf("%w: connection refused", filebroker.ErrUnavailable), ""},
		{"no session", filesystem.ErrUnauthenticated, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			fsys.rename = func(context.Context, string, string, func() error) error { return test.err }
			f.signIn()
			item := f.receive(t, "movie.mkv", "every byte")
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); err == nil {
				t.Fatal("FinishUpload() reported the file saved")
			}
			for range maxUnexplainedSaves + 2 {
				f.advance(saveRetryAfter)
				f.service.saveReceived(f.ctx)
				f.service.saves.Wait()
			}
			got := f.state(t, f.alice, item.ID)
			if test.code == "" {
				if got.State != StateRunning {
					t.Fatalf("transfer = %#v, want it to wait", got)
				}
				return
			}
			if got.State != StateFailed || got.Error == nil || got.Error.Code != test.code {
				t.Fatalf("transfer = %#v, want failed with %s", got, test.code)
			}
			f.wantNoTemporaries(t)
		})
	}
}

// An original that a replacing upload moved to the recycle bin still counts
// as replaced when the rename after it only succeeds later.
func TestARetriedReplacementRemembersTheOriginal(t *testing.T) {
	f, fsys := newSavingFixture(t)
	item := f.replace(t)
	fsys.rename = func(context.Context, string, string, func() error) error { return files.ErrVolumeUnavailable }
	if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, files.ErrVolumeUnavailable) {
		t.Fatalf("FinishUpload() = %v", err)
	}
	fsys.rename = nil
	f.signIn()
	f.advance(saveRetryAfter)
	f.service.saveReceived(f.ctx)
	if got := f.wantFinished(t, item.ID); got.State != StateCompleted || !got.Replaced || got.SavedName != "" {
		t.Fatalf("transfer = %#v, want completed and replaced", got)
	}
	f.wantContent(t, "report.docx", "new")
}

// replace sends "new" as report.docx in full, to take the place of the file
// of that name.
func (f *fixture) replace(t *testing.T) Transfer {
	t.Helper()
	if _, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, "", "report.docx", strings.NewReader("original")); err != nil {
		t.Fatal(err)
	}
	item, err := f.service.BeginUpload(f.ctx, f.alice, UploadRequest{
		SpaceID: f.shared.ID, Name: "report.docx", Size: 3, Conflict: files.ConflictReplace,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("new")); err != nil {
		t.Fatal(err)
	}
	return item
}

// A replacing upload that is given up after its original went to the recycle
// bin leaves neither file in the folder, so its record says where that is.
func TestAReplacementThatIsGivenUpSaysWhereTheOriginalIs(t *testing.T) {
	for _, test := range []struct {
		name  string
		err   error
		event func(f *fixture, t *testing.T, id string)
		state State
	}{
		{"canceled", files.ErrVolumeUnavailable, func(f *fixture, t *testing.T, id string) {
			if got, err := f.service.Cancel(f.ctx, f.alice, id); err != nil || !got.Replaced {
				t.Fatalf("Cancel() = %#v, %v; want replaced", got, err)
			}
		}, StateCanceled},
		{"expired", files.ErrVolumeUnavailable, func(f *fixture, _ *testing.T, _ string) {
			f.advance(abandonedAfter + time.Minute)
			f.service.endAbandoned(f.ctx)
			f.service.flushUploadReceipts(f.ctx, uploadReceiptTimeout)
		}, StateFailed},
		{"restarted", files.ErrVolumeUnavailable, func(f *fixture, t *testing.T, _ string) {
			f.service.flush(f.ctx)
			f.restart(t)
		}, StateFailed},
		{"refused", files.ErrForbidden, func(*fixture, *testing.T, string) {}, StateFailed},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			item := f.replace(t)
			fsys.rename = func(context.Context, string, string, func() error) error { return test.err }
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, test.err) {
				t.Fatalf("FinishUpload() = %v, want %v", err, test.err)
			}
			test.event(f, t, item.ID)
			if got := f.state(t, f.alice, item.ID); got.State != test.state || !got.Replaced {
				t.Fatalf("transfer = %#v, want %s and replaced", got, test.state)
			}
			if items, err := f.files.ListTrash(f.ctx, f.alice); err != nil || len(items) != 1 || items[0].Name != "report.docx" {
				t.Fatalf("ListTrash() = %v, %v; want the original", items, err)
			}
		})
	}
}

// A reason that stays discards the bytes at once, and so does an empty file,
// whose upload the browser cannot ask for: it would send another beside it.
func TestASaveThatCannotSucceedFails(t *testing.T) {
	for _, test := range []struct {
		name, content, code string
		err                 error
	}{
		{"no permission", "bytes", "forbidden", files.ErrForbidden},
		{"empty file", "", "volume_unavailable", files.ErrVolumeUnavailable},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, fsys := newSavingFixture(t)
			fsys.rename = func(context.Context, string, string, func() error) error { return test.err }
			item := f.receive(t, "movie.mkv", test.content)
			if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, test.err) {
				t.Fatalf("FinishUpload() = %v, want %v", err, test.err)
			}
			if got := f.wantFinished(t, item.ID); got.State != StateFailed || got.Error == nil || got.Error.Code != test.code {
				t.Fatalf("transfer = %#v, want failed with %s", got, test.code)
			}
			if entries, err := f.files.List(f.ctx, f.alice, f.shared.ID, ""); err != nil || len(entries) != 0 {
				t.Fatalf("List() = %v, %v; want nothing saved", entries, err)
			}
		})
	}
}

// A received upload that waits to be saved can still be canceled, and gives
// up after a day with what kept it from being saved.
func TestAReceivedUploadCanBeCanceledAndExpires(t *testing.T) {
	f, fsys := newSavingFixture(t)
	fsys.rename = func(context.Context, string, string, func() error) error { return files.ErrVolumeUnavailable }
	unwanted, expired := f.receive(t, "unwanted.mkv", "bytes"), f.receive(t, "expired.mkv", "bytes")
	for _, item := range []Transfer{unwanted, expired} {
		if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); !errors.Is(err, files.ErrVolumeUnavailable) {
			t.Fatalf("FinishUpload() = %v", err)
		}
	}
	if got, err := f.service.Cancel(f.ctx, f.alice, unwanted.ID); err != nil || got.State != StateCanceled {
		t.Fatalf("Cancel() = %#v, %v", got, err)
	}
	f.advance(abandonedAfter + time.Minute)
	f.service.endAbandoned(f.ctx)
	f.service.flushUploadReceipts(f.ctx, uploadReceiptTimeout)
	if got := f.wantFinished(t, expired.ID); got.State != StateFailed || got.Error == nil || got.Error.Code != "volume_unavailable" {
		t.Fatalf("expired upload = %#v", got)
	}
	f.wantNoTemporaries(t)
}

// Closing waits for a save under way, so its receipt is not left unknown.
func TestCloseWaitsForASaveUnderWay(t *testing.T) {
	f, fsys := newSavingFixture(t)
	saving := make(chan struct{})
	fsys.rename = func(_ context.Context, _, _ string, rename func() error) error {
		close(saving)
		time.Sleep(50 * time.Millisecond)
		return rename()
	}
	item := f.receive(t, "movie.mkv", "every byte")
	ctx, leave := context.WithCancel(f.ctx)
	leave()
	if _, err := f.service.FinishUpload(ctx, f.alice, item.ID); !errors.Is(err, ErrUploadReceiptPending) {
		t.Fatalf("FinishUpload() = %v", err)
	}
	<-saving
	f.restart(t)
	if got := f.state(t, f.alice, item.ID); got.State != StateCompleted {
		t.Fatalf("after a restart = %#v", got)
	}
}

func TestAnUploadKeepsItsModificationTime(t *testing.T) {
	f := newFixture(t)
	taken := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		name         string
		milliseconds int64
		want         time.Time
	}{{"dated.jpg", taken.UnixMilli(), taken}, {"unknown.jpg", 0, time.Time{}}, {"absurd.jpg", 1 << 62, time.Time{}}} {
		item, err := f.service.BeginUpload(f.ctx, f.alice, UploadRequest{
			SpaceID: f.shared.ID, Name: test.name, Size: 1, Conflict: files.ConflictAsk, LastModified: test.milliseconds,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("x")); err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(filepath.Join(f.root, test.name))
		if err != nil {
			t.Fatal(err)
		}
		if test.want.IsZero() {
			if age := time.Since(info.ModTime()); age < -time.Minute || age > time.Minute {
				t.Errorf("%s was modified %s ago, want when it arrived", test.name, age)
			}
		} else if !info.ModTime().Equal(test.want) {
			t.Errorf("%s was modified at %s, want %s", test.name, info.ModTime().UTC(), test.want)
		}
	}
}
