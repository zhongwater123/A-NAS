package transfers

import (
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestAnUploadIsFollowedUntilItIsSaved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		modified := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
		upload, err := f.service.BeginUpload(t.Context(), f.alice, UploadRequest{
			SpaceID: f.shared.ID, Name: "家庭视频.mp4", Size: 10, Conflict: files.ConflictAsk,
			Batch: "batch", RelativePath: "照片", LastModified: modified.UnixMilli(),
		})
		if err != nil {
			t.Fatal(err)
		}
		want := Transfer{
			ID: upload.ID, Direction: Upload, Kind: KindFile, Name: "家庭视频.mp4",
			Location:   Location{SpaceID: f.shared.ID, SpaceKind: accounts.SpaceKindShared, Folders: []files.Folder{}},
			TotalBytes: 10, State: StateRunning, Batch: "batch", RelativePath: "照片", LastModified: modified.UnixMilli(),
			CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		wantSame(t, upload, want)
		f.wantStored(t, want)

		// The connection drops within a part: what arrived is kept.
		time.Sleep(time.Second)
		dropped := io.MultiReader(strings.NewReader("01234"), iotest.ErrReader(errors.New("connection reset")))
		if count, err := f.service.WriteUpload(t.Context(), f.alice, upload.ID, 0, dropped); count != 5 || !errors.Is(err, ErrInterrupted) {
			t.Fatalf("a part that was cut short = %d, %v", count, err)
		}
		for _, step := range []struct {
			wait  time.Duration
			state State
			speed int64
		}{{0, StateRunning, 5}, {interruptedAfter, StateRunning, 0}, {1, StateInterrupted, 0}} {
			time.Sleep(step.wait)
			if got := f.listed(t, upload.ID); got.State != step.state || got.BytesPerSecond != step.speed || got.TransferredBytes != 5 {
				t.Fatalf("after another %s: %+v, want %s at %d B/s", step.wait, got, step.state, step.speed)
			}
		}
		must(t, errorOf(f.service.Pause(t.Context(), f.alice, upload.ID)))
		want.State, want.TransferredBytes, want.UpdatedAt = StatePaused, 5, time.Now()
		f.wantStored(t, want)

		// It resumes where it stopped, and only there.
		count, err := f.service.WriteUpload(t.Context(), f.alice, upload.ID, 0, strings.NewReader("01"))
		if count != 0 || !errors.Is(err, files.ErrUploadOffset) {
			t.Fatalf("a part sent again = %d, %v", count, err)
		}
		if got, err := f.service.UploadStatus(t.Context(), f.alice, upload.ID); err != nil || got.TransferredBytes != 5 {
			t.Fatalf("UploadStatus() = %+v, %v; want 5 bytes", got, err)
		}
		f.write(t, upload.ID, 5, "567")
		stop := f.start(t)
		time.Sleep(flushEvery)
		synctest.Wait()
		want.State, want.TransferredBytes, want.UpdatedAt = StateRunning, 8, time.Now()
		f.wantStored(t, want)
		stop()

		f.write(t, upload.ID, 8, "89")
		done, err := f.service.FinishUpload(t.Context(), f.alice, upload.ID)
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		want.State, want.TransferredBytes, want.EntryID = StateCompleted, 10, f.onlyEntry(t).ID
		want.UpdatedAt, want.FinishedAt = now, &now
		wantSame(t, done, want)
		f.wantStored(t, want)
		f.wantFolder(t, 0, map[string]string{"家庭视频.mp4": "0123456789"})
		if info, err := os.Stat(filepath.Join(f.root, "家庭视频.mp4")); err != nil || !info.ModTime().Equal(modified) {
			t.Fatalf("saved file = %v, %v; want its date kept", info, err)
		}
		// A browser that missed the answer asks again.
		time.Sleep(time.Second)
		again, err := f.service.FinishUpload(t.Context(), f.alice, upload.ID)
		if err != nil {
			t.Fatal(err)
		}
		wantSame(t, again, done)
		if want := []string{"alice " + f.shared.ID}; !slices.Equal(f.changed, want) {
			t.Fatalf("told that the files of %v changed, want %v", f.changed, want)
		}
	})
}

func TestAnUploadThatCannotBeginLeavesNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.put(t, "", "taken.txt", "x")
		largest := UploadRequest{
			SpaceID: f.shared.ID, Name: "a.txt", Size: 1, Conflict: files.ConflictAsk,
			Batch: strings.Repeat("b", maxBatchBytes), RelativePath: strings.Repeat("p", maxRelativePathBytes),
		}
		for name, test := range map[string]struct {
			change func(*UploadRequest)
			err    error
		}{
			"batch too long": {func(r *UploadRequest) { r.Batch += "b" }, ErrInvalid},
			"path too long":  {func(r *UploadRequest) { r.RelativePath += "p" }, ErrInvalid},
			"negative date":  {func(r *UploadRequest) { r.LastModified = -1 }, ErrInvalid},
			"name taken":     {func(r *UploadRequest) { r.Name = "taken.txt" }, files.ErrConflict},
		} {
			request := largest
			test.change(&request)
			wantError(t, name, errorOf(f.service.BeginUpload(t.Context(), f.alice, request)), test.err)
		}
		f.wantList(t, f.alice)
		f.wantFolder(t, 0, map[string]string{"taken.txt": "x"})

		var last Transfer
		for number := range maxLiveUploads {
			var err error
			if last, err = f.service.BeginUpload(t.Context(), f.alice, largest); err != nil {
				t.Fatalf("upload %d = %v", number+1, err)
			}
		}
		wantError(t, "one upload too many", errorOf(f.service.BeginUpload(t.Context(), f.alice, largest)), ErrTooManyUploads)
		wantError(t, "another member's upload", errorOf(f.service.BeginUpload(t.Context(), f.bob, largest)), nil)
		must(t, errorOf(f.service.Cancel(t.Context(), f.alice, last.ID)))
		f.begin(t, "a.txt", 1, files.ConflictAsk)
	})
}

// Nobody reaches a transfer of another member, and a transfer refuses what
// its state does not allow. Neither changes anything.
func TestATransferRefusesWhatIsNotAllowed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		ctx := t.Context()
		running := f.begin(t, "running.txt", 1, files.ConflictAsk)
		time.Sleep(time.Second)
		saved := f.receive(t, "saved.txt", "x", files.ConflictAsk)
		must(t, f.finish(t, saved.ID))
		time.Sleep(time.Second)
		canceled := f.begin(t, "canceled.txt", 1, files.ConflictAsk)
		must(t, errorOf(f.service.Cancel(ctx, f.alice, canceled.ID)))
		time.Sleep(time.Second)
		pending := f.download(t, f.put(t, "", "film.mkv", "x").ID)
		serve := func(method string) func(accounts.User, string) error {
			return func(user accounts.User, id string) error {
				w := httptest.NewRecorder()
				started, err := f.service.ServeDownload(w, httptest.NewRequest(method, "/", nil), user, id)
				if started || w.Body.Len() != 0 {
					t.Errorf("%s of %s sent something", method, id)
				}
				return err
			}
		}
		actions := map[string]func(accounts.User, string) error{
			"get":    func(user accounts.User, id string) error { return errorOf(f.service.Get(ctx, user, id)) },
			"status": func(user accounts.User, id string) error { return errorOf(f.service.UploadStatus(ctx, user, id)) },
			"write": func(user accounts.User, id string) error {
				return errorOf(f.service.WriteUpload(ctx, user, id, 0, strings.NewReader("y")))
			},
			"finish": func(user accounts.User, id string) error { return errorOf(f.service.FinishUpload(ctx, user, id)) },
			"pause":  func(user accounts.User, id string) error { return errorOf(f.service.Pause(ctx, user, id)) },
			"cancel": func(user accounts.User, id string) error { return errorOf(f.service.Cancel(ctx, user, id)) },
			"remove": func(user accounts.User, id string) error { return f.service.Remove(ctx, user, id) },
			"fetch":  serve(http.MethodGet),
		}
		all := []string{pending.ID, canceled.ID, saved.ID, running.ID}
		before := f.wantList(t, f.alice, all...)

		for name, act := range actions {
			for _, id := range all {
				wantError(t, name+" "+id+" of another member", act(f.bob, id), ErrNotFound)
			}
		}
		must(t, f.service.ClearFinished(ctx, f.bob))
		for _, refused := range []struct {
			action, id string
			err        error
		}{
			{"pause", pending.ID, ErrState},
			{"pause", saved.ID, ErrState},
			{"remove", running.ID, ErrState},
			{"remove", pending.ID, ErrState},
			{"write", saved.ID, ErrNotFound},
			{"finish", canceled.ID, ErrNotFound},
			{"finish", pending.ID, ErrNotFound},
			{"status", pending.ID, ErrNotFound},
			{"fetch", running.ID, ErrNotFound},
		} {
			wantError(t, refused.action+" "+refused.id, actions[refused.action](f.alice, refused.id), refused.err)
		}
		wantError(t, "HEAD of a download", serve(http.MethodHead)(f.alice, pending.ID), ErrInvalid)
		// Too late to cancel: the answer says that the file is saved.
		ended, err := f.service.Cancel(ctx, f.alice, saved.ID)
		must(t, err)
		wantSame(t, ended, f.listed(t, saved.ID))
		if after := f.wantList(t, f.alice, all...); after != before {
			t.Fatalf("refused actions changed\n%s\nto\n%s", before, after)
		}
		f.wantList(t, f.bob)

		must(t, f.service.Remove(ctx, f.alice, saved.ID))
		f.wantList(t, f.alice, pending.ID, canceled.ID, running.ID)
		must(t, f.service.ClearFinished(ctx, f.alice))
		f.wantList(t, f.alice, pending.ID, running.ID)
	})
}

func TestAnAbandonedUploadEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		abandoned := f.begin(t, "abandoned.bin", 4, files.ConflictAsk)
		f.write(t, abandoned.ID, 0, "ab")
		time.Sleep(abandonedAfter - flushEvery)
		f.run(t, flushEvery)
		f.wantListed(t, abandoned.ID, StateInterrupted, "")
		f.run(t, flushEvery)
		abandoned.State, abandoned.TransferredBytes, abandoned.Error = StateFailed, 2, &Failure{Code: "expired"}
		f.wantStored(t, abandoned)
		f.wantFolder(t, 0, map[string]string{})
	})
}

func TestCancelDoesNotWaitForTheBody(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		upload := f.begin(t, "blocked.txt", 6, files.ConflictAsk)
		body, browser := io.Pipe()
		written := make(chan error, 1)
		go func() {
			_, err := f.service.WriteUpload(t.Context(), f.alice, upload.ID, 0, body)
			written <- err
		}()
		must(t, errorOf(browser.Write([]byte("ab"))))
		time.Sleep(2 * interruptedAfter)
		if got := f.listed(t, upload.ID); got.State != StateRunning || got.TransferredBytes != 2 {
			t.Fatalf("within a slow part = %+v, want it running with 2 bytes", got)
		}
		canceled, err := f.service.Cancel(t.Context(), f.alice, upload.ID)
		if err != nil {
			t.Fatal(err)
		}
		_ = browser.Close()
		wantError(t, "the part of a canceled upload", <-written, ErrCanceled)
		upload.State, upload.TransferredBytes = StateCanceled, 2
		upload.FinishedAt, upload.UpdatedAt = canceled.FinishedAt, canceled.UpdatedAt
		wantSame(t, canceled, upload)
		f.wantStored(t, upload)
		f.wantFolder(t, 0, map[string]string{})
	})
}

// The transfer says under which name its file was saved, and whether another
// file made place for it. A name taken while the bytes arrived keeps both.
func TestAnUploadSaysHowItWasSaved(t *testing.T) {
	f := newFixture(t)
	wantSaved := func(upload Transfer, savedName string, replaced bool) {
		t.Helper()
		must(t, f.finish(t, upload.ID))
		if got := f.listed(t, upload.ID); got.SavedName != savedName || got.Replaced != replaced {
			t.Fatalf("saved upload = %+v, want the name %q, replaced %t", got, savedName, replaced)
		}
	}
	first, second := f.receive(t, "a.txt", "first", files.ConflictAsk), f.receive(t, "a.txt", "second", files.ConflictAsk)
	wantSaved(first, "", false)
	wantSaved(second, "a (1).txt", false)
	wantSaved(f.receive(t, "a.txt", "third", files.ConflictReplace), "", true)
	f.wantFolder(t, 0, map[string]string{"a.txt": "third", "a (1).txt": "second"})
}

func TestADateNoFileCanHaveIsNotKept(t *testing.T) {
	latest := time.Duration(math.MaxInt64).Milliseconds()
	for milliseconds, want := range map[int64]time.Time{
		0: {}, 1: time.UnixMilli(1), latest: time.UnixMilli(latest), latest + 1: {},
	} {
		if got := modTime(milliseconds); !got.Equal(want) {
			t.Errorf("modTime(%d) = %s, want %s", milliseconds, got, want)
		}
	}
	f := newFixture(t)
	must(t, f.finish(t, f.receive(t, "undated.txt", "x", files.ConflictAsk).ID))
	if age := time.Since(f.onlyEntry(t).ModifiedAt).Abs(); age > time.Minute {
		t.Errorf("a file without a date is %s off the time it arrived", age)
	}
}

// Browsers and the HTTP statuses go by these codes.
func TestFailuresHaveStableCodes(t *testing.T) {
	for _, test := range []struct {
		err  error
		code string
	}{
		{fmt.Errorf("%w: %w", files.ErrUploadUnsettled, files.ErrVolumeUnavailable), "upload_result_unknown"},
		{files.ErrForbidden, "forbidden"},
		{files.ErrNotFound, "not_found"},
		{ErrNotFound, "not_found"},
		{files.ErrConflict, "name_conflict"},
		{files.ErrFolderBlocked, "folder_blocked"},
		{files.ErrNameTooLong, "name_too_long"},
		{syscall.ENAMETOOLONG, "name_too_long"},
		{files.ErrNameNotPortable, "name_not_portable"},
		{files.ErrInvalidName, "validation_failed"},
		{files.ErrInvalidUpload, "validation_failed"},
		{files.ErrInvalidSelection, "validation_failed"},
		{files.ErrUnsupportedType, "validation_failed"},
		{ErrInvalid, "validation_failed"},
		{files.ErrVolumeUnavailable, "volume_unavailable"},
		{files.ErrInsufficientSpace, "insufficient_storage"},
		{ErrTooManyUploads, "too_many_uploads"},
		{ErrState, "transfer_state"},
		{files.ErrUploadOffset, "transfer_state"},
		{files.ErrUploadIncomplete, "transfer_state"},
		{ErrCanceled, "canceled"},
		{ErrUploadReceiptPending, "upload_receipt_pending"},
		{errArchiveChanged, "archive_changed"},
		{ErrInterrupted, "interrupted"},
		{errors.New("open /srv/a-nas/data/spaces/shared/x: input/output error"), "internal_error"},
	} {
		if got := FailureOf(fmt.Errorf("begin: %w", test.err)); got.Code != test.code || got.Message == "" || strings.Contains(got.Message, "/srv") {
			t.Errorf("FailureOf(%v) = %+v, want %s", test.err, got, test.code)
		}
	}
}
