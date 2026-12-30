package transfers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filebroker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/filesystem"
	"github.com/zhongwater123/A-NAS/internal/tusupload"
)

// The browser leaves, or the save outlasts what a request may wait: the file
// is saved all the same.
func TestASaveOutlivesTheRequestThatStartedIt(t *testing.T) {
	if saveAnswerWithin >= tusupload.NetworkTimeout {
		t.Errorf("a request waits %s for a save, but tusd ends it after %s", saveAnswerWithin, tusupload.NetworkTimeout)
	}
	for name, test := range map[string]struct{ stays, answered time.Duration }{
		"the browser left": {time.Second, time.Second},
		"the save is slow": {time.Hour, saveAnswerWithin},
	} {
		inBubble(t, name, func(t *testing.T, f *fixture) {
			release := make(chan struct{})
			f.disk.rename = func(ctx context.Context, rename func() error) error {
				<-release
				// The File Broker client gives up once its context ended.
				if err := ctx.Err(); err != nil {
					return err
				}
				return rename()
			}
			upload := f.receive(t, "movie.mkv", "every byte", files.ConflictAsk)
			begun := time.Now()
			ctx, leave := context.WithTimeout(t.Context(), test.stays)
			defer leave()
			wantError(t, "FinishUpload() during the save", errorOf(f.service.FinishUpload(ctx, f.alice, upload.ID)), ErrUploadReceiptPending)
			if waited := time.Since(begun); waited != test.answered {
				t.Fatalf("the request waited %s, want %s", waited, test.answered)
			}
			wantError(t, "UploadStatus() during the save", errorOf(f.service.UploadStatus(t.Context(), f.alice, upload.ID)), ErrUploadReceiptPending)
			// It is too late to cancel: the file may have its name already.
			wantError(t, "Cancel() during the save", errorOf(f.service.Cancel(t.Context(), f.alice, upload.ID)), ErrUploadReceiptPending)
			// Nor may a pause take away the mark that a crash now needs.
			wantError(t, "Pause() during the save", errorOf(f.service.Pause(t.Context(), f.alice, upload.ID)), ErrState)
			time.Sleep(2 * interruptedAfter)
			f.wantListed(t, upload.ID, StateRunning, "")
			close(release)
			f.service.saves.Wait()
			upload.State, upload.EntryID = StateCompleted, f.onlyEntry(t).ID
			f.wantStored(t, upload)
			f.wantFolder(t, 0, map[string]string{"movie.mkv": "every byte"})
		})
	}
}

// A save that fails for a reason that passes keeps the bytes, however often it
// failed. The service saves the file by itself, as its owner and once.
func TestAReceivedUploadIsSavedOnceThatIsPossible(t *testing.T) {
	for name, test := range map[string]struct {
		rename func(context.Context, func() error) error
		answer error
		// code is what the list says keeps the file from being saved.
		code string
	}{
		"volume offline": {refusing(files.ErrVolumeUnavailable), files.ErrVolumeUnavailable, "volume_unavailable"},
		"volume full":    {refusing(files.ErrInsufficientSpace), files.ErrInsufficientSpace, "insufficient_storage"},
		"no File Broker": {refusing(fmt.Errorf("%w: connection refused", filebroker.ErrUnavailable)), ErrUploadReceiptPending, ""},
		"no session":     {refusing(fmt.Errorf("%w: %w", files.ErrForbidden, filesystem.ErrUnauthenticated)), ErrUploadReceiptPending, ""},
		"answer lost":    {answerLost, ErrUploadReceiptPending, ""},
		"no answer": {func(ctx context.Context, _ func() error) error {
			<-ctx.Done()
			return ctx.Err()
		}, ErrUploadReceiptPending, ""},
	} {
		inBubble(t, name, func(t *testing.T, f *fixture) {
			f.put(t, "", "movie.mkv", "original")
			attempts := 0
			f.disk.rename = func(ctx context.Context, rename func() error) error {
				if attempts++; attempts > 1 && accounts.SessionToken(ctx) != "alice's" {
					t.Errorf("attempt %d came with the session %q", attempts, accounts.SessionToken(ctx))
				}
				return test.rename(ctx, rename)
			}
			upload := f.receive(t, "movie.mkv", "every byte", files.ConflictReplace)
			wantError(t, "FinishUpload()", f.finish(t, upload.ID), test.answer)
			begun := time.Now()
			f.service.saves.Wait()
			if waited := time.Since(begun); waited > commitWithin {
				t.Fatalf("the attempt took %s", waited)
			}
			// Reporting its length would tell the browser that it is saved.
			wantError(t, "UploadStatus()", errorOf(f.service.UploadStatus(t.Context(), f.alice, upload.ID)), ErrUploadReceiptPending)

			others := accounts.Session{User: f.bob, Token: "bob's"}
			own := accounts.Session{User: f.alice, Token: "alice's"}
			f.sessions = []accounts.Session{others, own}
			f.run(t, saveRetryAfter-flushEvery)
			f.sessions = []accounts.Session{others}
			f.run(t, 2*saveRetryAfter)
			if attempts != 1 {
				t.Fatalf("tried %d times, too soon or without a session of the owner", attempts)
			}
			f.wantListed(t, upload.ID, StateRunning, test.code)

			f.sessions = []accounts.Session{others, own}
			f.run(t, time.Hour)
			f.disk.rename = nil
			f.run(t, saveRetryAfter)
			upload.State, upload.EntryID, upload.Replaced = StateCompleted, f.onlyEntry(t).ID, true
			f.wantStored(t, upload)
			f.wantFolder(t, 0, map[string]string{"movie.mkv": "every byte"})
			if len(f.changed) != 1 {
				t.Fatalf("the space changed %d times, want once", len(f.changed))
			}
		})
	}
}

// The request with the last bytes may end before it has the file saved.
func TestAReceivedUploadThatNobodyFinishesIsSaved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		upload := f.receive(t, "movie.mkv", "every byte", files.ConflictAsk)
		f.sessions = []accounts.Session{{User: f.alice, Token: "alice's"}}
		f.run(t, saveRetryAfter)
		f.wantListed(t, upload.ID, StateCompleted, "")
		f.wantFolder(t, 0, map[string]string{"movie.mkv": "every byte"})
	})
}

// An upload that is given up says why, and that nobody knows whether it is
// saved when that is so, for then a browser must not send it again. The file
// it was to replace is in the recycle bin, which it says too.
func TestAnUploadThatIsGivenUpSaysWhatBecameOfIt(t *testing.T) {
	cancel := func(t *testing.T, f *fixture, id string) {
		if got, err := f.service.Cancel(t.Context(), f.alice, id); err != nil || !got.Replaced {
			t.Fatalf("Cancel() = %+v, %v", got, err)
		}
	}
	aDay := func(t *testing.T, f *fixture, _ string) {
		time.Sleep(abandonedAfter)
		f.run(t, flushEvery)
	}
	restart := func(t *testing.T, f *fixture, id string) {
		// Another browser may record a pause meanwhile.
		must(t, errorOf(f.service.Pause(t.Context(), f.alice, id)))
		f.run(t, flushEvery)
		f.reopen(t)
	}
	retry := func(t *testing.T, f *fixture, attempts int) {
		f.sessions = []accounts.Session{{User: f.alice, Token: "alice's"}}
		f.run(t, time.Duration(attempts)*saveRetryAfter)
	}
	for _, test := range []struct {
		name, content string
		rename        func(context.Context, func() error) error
		then          func(t *testing.T, f *fixture, id string)
		// code is why it failed, or empty when it was canceled.
		code string
		// saved says that the file is in its folder.
		saved       bool
		temporaries int
	}{
		{"not allowed", "new", refusing(files.ErrForbidden), nil, "forbidden", false, 0},
		// The browser cannot ask for an empty file's upload, and would send
		// another beside one that waits.
		{"empty", "", refusing(files.ErrVolumeUnavailable), nil, "volume_unavailable", false, 0},
		{"unexplained", "new", refusing(errors.New("the catalog is damaged")), func(t *testing.T, f *fixture, id string) {
			retry(t, f, maxUnexplainedSaves-2)
			f.wantListed(t, id, StateRunning, "")
			retry(t, f, 1)
		}, "upload_result_unknown", false, 0},
		{"canceled", "new", refusing(files.ErrVolumeUnavailable), cancel, "", false, 0},
		{"canceled, saved", "new", answerLost, cancel, "", true, 0},
		{"a day", "new", refusing(files.ErrVolumeUnavailable), aDay, "volume_unavailable", false, 0},
		{"a day, saved", "new", answerLost, aDay, "upload_result_unknown", true, 0},
		{"restart", "new", refusing(files.ErrVolumeUnavailable), restart, "service_restarted", false, 1},
		{"restart, saved", "new", answerLost, restart, "upload_result_unknown", true, 0},
		{"saved and moved away", "new", answerLost, func(t *testing.T, f *fixture, _ string) {
			must(t, os.Rename(filepath.Join(f.root, "report.docx"), filepath.Join(t.TempDir(), "report.docx")))
			retry(t, f, 1)
		}, "upload_result_unknown", false, 0},
	} {
		inBubble(t, test.name, func(t *testing.T, f *fixture) {
			f.put(t, "", "report.docx", "original")
			f.disk.rename = test.rename
			upload := f.receive(t, "report.docx", test.content, files.ConflictReplace)
			if err := f.finish(t, upload.ID); err == nil {
				t.Fatal("FinishUpload() reported the file saved")
			}
			if test.then != nil {
				test.then(t, f, upload.ID)
			}
			upload.State, upload.Replaced = StateCanceled, true
			if test.code != "" {
				upload.State, upload.Error = StateFailed, &Failure{Code: test.code}
			}
			f.wantStored(t, upload)
			if got, err := f.service.UploadStatus(t.Context(), f.alice, upload.ID); err != nil || got.State != upload.State {
				t.Fatalf("UploadStatus() = %+v, %v", got, err)
			}
			want := map[string]string{}
			if test.saved {
				want["report.docx"] = test.content
			}
			f.wantFolder(t, test.temporaries, want)
			if trash, err := f.files.ListTrash(t.Context(), f.alice); err != nil || len(trash) != 1 || trash[0].Name != "report.docx" {
				t.Fatalf("ListTrash() = %v, %v; want the original", trash, err)
			}
		})
	}
}

// A crash between saving a file and recording that must find a mark, so
// without one the file is not saved.
func TestAFileIsNotSavedBeforeThatIsMarked(t *testing.T) {
	f := newFixture(t)
	upload := f.receive(t, "movie.mkv", "every byte", files.ConflictAsk)
	accept := f.refuse(t, "NEW.error_code = 'upload_receipt_pending'")
	wantError(t, "FinishUpload() without a mark", f.finish(t, upload.ID), ErrUploadReceiptPending)
	f.wantFolder(t, 1, map[string]string{})
	accept()
	must(t, f.finish(t, upload.ID))
	f.wantFolder(t, 0, map[string]string{"movie.mkv": "every byte"})
}

// How an upload ended is told once that is stored. Until then nothing else
// happens to it, and what happened is not done again.
func TestTheEndOfAnUploadIsToldOnceItIsStored(t *testing.T) {
	for _, test := range []struct {
		by     string
		state  State
		folder map[string]string
		// stopping stores it as the service stops, rather than as it runs.
		stopping bool
	}{
		{"finish", StateCompleted, map[string]string{"movie.mkv": "every byte"}, false},
		{"cancel", StateCanceled, map[string]string{}, true},
	} {
		inBubble(t, test.by, func(t *testing.T, f *fixture) {
			upload := f.receive(t, "movie.mkv", "every byte", files.ConflictAsk)
			accept := f.refuse(t, "NEW.state = '"+string(test.state)+"'")
			requests := map[string]func() error{
				"finish": func() error { return f.finish(t, upload.ID) },
				"cancel": func() error { return errorOf(f.service.Cancel(t.Context(), f.alice, upload.ID)) },
				"get":    func() error { return errorOf(f.service.Get(t.Context(), f.alice, upload.ID)) },
				"status": func() error { return errorOf(f.service.UploadStatus(t.Context(), f.alice, upload.ID)) },
				"write": func() error {
					return errorOf(f.service.WriteUpload(t.Context(), f.alice, upload.ID, 0, nil))
				},
			}
			ended := time.Now()
			wantError(t, test.by, requests[test.by](), ErrUploadReceiptPending)
			time.Sleep(time.Minute)
			for name, request := range requests {
				wantError(t, name+" a minute later", request(), ErrUploadReceiptPending)
			}
			f.wantListed(t, upload.ID, StateRunning, "")

			accept()
			stop := f.start(t)
			if test.stopping {
				stop()
			} else {
				defer stop()
				time.Sleep(flushEvery)
				synctest.Wait()
			}
			upload.State, upload.UpdatedAt, upload.FinishedAt = test.state, ended, &ended
			if test.state == StateCompleted {
				upload.EntryID = f.onlyEntry(t).ID
			}
			f.wantStored(t, upload)
			f.wantFolder(t, 0, test.folder)
			if len(f.changed) != len(test.folder) {
				t.Fatalf("the space changed %d times", len(f.changed))
			}
		})
	}
}

// A service that stops waits a moment for a save under way. What then is not
// recorded may be saved or not, which the next start says.
func TestAServiceThatStopsDuringASave(t *testing.T) {
	for _, test := range []struct {
		name    string
		takes   time.Duration
		refused string
		state   State
		code    string
	}{
		{"it ends in time", closeSavesWithin - time.Second, "0", StateCompleted, ""},
		{"it takes too long", closeSavesWithin + time.Second, "0", StateFailed, "upload_result_unknown"},
		{"it is not recorded", 0, "NEW.state = 'completed'", StateFailed, "upload_result_unknown"},
	} {
		inBubble(t, test.name, func(t *testing.T, f *fixture) {
			f.disk.rename = func(_ context.Context, rename func() error) error {
				time.Sleep(test.takes)
				return rename()
			}
			upload := f.receive(t, "movie.mkv", "every byte", files.ConflictAsk)
			f.refuse(t, test.refused)
			ctx, leave := context.WithCancel(t.Context())
			leave()
			wantError(t, "FinishUpload()", errorOf(f.service.FinishUpload(ctx, f.alice, upload.ID)), ErrUploadReceiptPending)
			f.reopen(t)
			time.Sleep(test.takes)
			f.wantListed(t, upload.ID, test.state, test.code)
			f.wantFolder(t, 0, map[string]string{"movie.mkv": "every byte"})
		})
	}
}
