package transfers

import (
	"strings"
	"testing"
	"testing/synctest"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// A deleted account's transfers go (docs/specs/account-enable-and-delete.md),
// and what was still under way brings none back. Everyone else's stay.
func TestRemovingADeletedAccountForgetsItsTransfers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		others, err := f.service.BeginUpload(t.Context(), f.bob, UploadRequest{
			SpaceID: f.shared.ID, Name: "bob.bin", Size: 1, Conflict: files.ConflictAsk,
		})
		if err != nil {
			t.Fatal(err)
		}
		open := f.service.live[f.begin(t, "open.bin", 1, files.ConflictAsk).ID]
		ended := f.service.live[f.begin(t, "ended.bin", 1, files.ConflictAsk).ID]
		accept := f.refuse(t, "NEW.state = 'canceled'")
		wantError(t, "Cancel() that could not be stored", errorOf(f.service.Cancel(t.Context(), f.alice, ended.transfer.ID)), ErrUploadReceiptPending)
		accept()
		sending := f.fetching(connect(4), f.download(t, f.put(t, "", "film.mkv", "0123456789").ID).ID)

		for range 2 {
			must(t, f.service.RemoveAccount(t.Context(), f.alice.ID))
		}
		wantError(t, "the download being sent", <-sending, ErrCanceled)
		f.service.progress(open, 1)
		must(t, f.service.flushProgress(t.Context(), open))
		wantError(t, "a receipt that comes late", errorOf(f.service.persistUploadReceipt(t.Context(), ended)), ErrNotFound)
		f.wantRows(t, others.ID)
		wantError(t, "Bob's upload", errorOf(f.service.WriteUpload(t.Context(), f.bob, others.ID, 0, strings.NewReader("x"))), nil)
	})
}
