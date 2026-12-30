package transfers

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

func openTestStore(t *testing.T) *store {
	t.Helper()
	db, err := openStore(filepath.Join(t.TempDir(), "transfers.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.close() })
	return db
}

func TestDatabaseStepsHaveWorkingDowns(t *testing.T) {
	sqlitedbtest.CheckReversible(t, databaseSchema, func(path string) (*sql.DB, error) {
		return sqlitedb.Open(path, sqlitedb.Options{})
	})
}

// Devices hold rows like this one, which every build must read, and write so
// that the build before it reads them.
func TestTheStoredFormOfATransfer(t *testing.T) {
	db := openTestStore(t)
	if _, err := db.db.ExecContext(t.Context(), `
INSERT INTO transfers(id, owner_id, direction, kind, name, location, entries, total_bytes, transferred_bytes, state,
    error_code, error_message, batch, relative_path, last_modified, entry_id, saved_name, replaced, skipped,
    created_at, updated_at, finished_at)
VALUES('id', 'owner', 'download', 'archive', '照片.zip',
    '{"spaceId":"space","spaceKind":"shared","folders":[{"id":"folder","name":"照片"}]}', '["first","last"]', 30, 12, 'failed',
    'interrupted', 'dropped', 'batch', 'a/b', 1760000000000, 'entry', '照片 (1).zip', 1, 2,
    '2026-12-09T12:00:00.000000000Z', '2026-12-09T12:00:01.500000000Z', '2026-12-09T12:00:02.000000001Z')`); err != nil {
		t.Fatal(err)
	}
	row := func() string {
		t.Helper()
		columns := make([]any, 22)
		into := make([]any, len(columns))
		for index := range columns {
			into[index] = &columns[index]
		}
		must(t, db.db.QueryRowContext(t.Context(), "SELECT * FROM transfers").Scan(into...))
		return fmt.Sprint(columns)
	}
	stored := row()
	created := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
	want := Transfer{
		ID: "id", Direction: Download, Kind: KindArchive, Name: "照片.zip",
		Location:   Location{SpaceID: "space", SpaceKind: accounts.SpaceKindShared, Folders: []files.Folder{{ID: "folder", Name: "照片"}}},
		TotalBytes: 30, TransferredBytes: 12, State: StateFailed, Error: &Failure{Code: "interrupted", Message: "dropped"},
		Batch: "batch", RelativePath: "a/b", LastModified: 1760000000000, EntryID: "entry", SavedName: "照片 (1).zip", Replaced: true, Skipped: 2,
		CreatedAt: created, UpdatedAt: created.Add(1500 * time.Millisecond), FinishedAt: new(created.Add(2*time.Second + 1)),
		entries: []string{"first", "last"},
	}
	if got, err := db.get(t.Context(), "owner", "id"); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("read %+v, %v\nwant %+v", got, err, want)
	}
	// The list leaves out what an archive was chosen from.
	listed := want
	listed.entries = nil
	if got, err := db.list(t.Context(), "owner", 1); err != nil || !reflect.DeepEqual(got, []Transfer{listed}) {
		t.Fatalf("listed %+v, %v\nwant %+v", got, err, listed)
	}
	must(t, db.delete(t.Context(), "owner", "id"))
	must(t, db.save(t.Context(), "owner", want))
	if got := row(); got != stored {
		t.Fatalf("wrote %s\nwant  %s", got, stored)
	}
}

// What a restart finds unfinished has ended, except a download that no
// browser has asked for yet.
func TestARestartEndsWhatWasMoving(t *testing.T) {
	db := openTestStore(t)
	at := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		direction   Direction
		state, want State
		code        string
	}{
		{Upload, StateRunning, StateFailed, "service_restarted"},
		{Upload, StateCompleted, StateCompleted, ""},
		{Download, StatePending, StatePending, ""},
		{Download, StateRunning, StateFailed, "interrupted"},
		{Download, StateInterrupted, StateFailed, "interrupted"},
		{Download, StateCompleted, StateCompleted, ""},
	} {
		transfer := Transfer{ID: "id", Direction: test.direction, Kind: KindFile, State: test.state, CreatedAt: at, UpdatedAt: at}
		if test.state.finished() {
			transfer.FinishedAt = &at
		}
		must(t, db.save(t.Context(), "owner", transfer))
		later := at.Add(time.Hour)
		must(t, db.recover(t.Context(), later))
		if test.want != test.state {
			transfer.State, transfer.Error, transfer.UpdatedAt, transfer.FinishedAt = test.want, &Failure{Code: test.code}, later, &later
		}
		got, err := db.get(t.Context(), "owner", "id")
		if err != nil {
			t.Fatal(err)
		}
		if got, want := described(t, got), described(t, transfer); got != want {
			t.Errorf("%s %s became %s\nwant %s", test.state, test.direction, got, want)
		}
		must(t, errorOf(db.db.ExecContext(t.Context(), "DELETE FROM transfers")))
	}
}

// The history keeps each owner's newest finished transfers for a month, and
// never drops one that is unfinished.
func TestTheHistoryIsPruned(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		finished := func(owner accounts.User, id string) {
			t.Helper()
			now := time.Now()
			if err := f.service.store.save(t.Context(), owner.ID, Transfer{
				ID: id, Direction: Upload, Kind: KindFile, State: StateCompleted, CreatedAt: now, UpdatedAt: now, FinishedAt: &now,
			}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Second)
		}
		// Bob's is the oldest of all: a limit across owners would drop it.
		finished(f.bob, "bob's")
		open := f.begin(t, "open.txt", 1, files.ConflictAsk)
		kept := []string{open.ID, "bob's"}
		for number := range maxFinished + 1 {
			id := fmt.Sprint(number)
			finished(f.alice, id)
			if number > 0 {
				kept = append([]string{id}, kept...)
			}
		}
		f.run(t, time.Hour+2*flushEvery)
		f.wantRows(t, kept...)

		finished(f.alice, "later")
		latest, err := f.service.store.list(t.Context(), f.alice.ID, 1)
		if err != nil || len(latest) != 2 || latest[0].ID != "later" || latest[1].ID != open.ID {
			t.Fatalf("the latest one and the open one = %+v, %v", latest, err)
		}
		time.Sleep(keepFinished - time.Second)
		f.reopen(t)
		f.wantRows(t, "later", open.ID)
		time.Sleep(time.Second)
		f.reopen(t)
		f.wantRows(t, open.ID)
	})
}
