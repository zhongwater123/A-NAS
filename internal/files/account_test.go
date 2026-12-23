package files_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// A deleted account's personal space leaves the catalog
// (docs/specs/account-enable-and-delete.md): its snapshots are deleted while
// the snapshot backend still knows the space, and its saved schedule goes.
// Other spaces keep theirs.
func TestRemovingADeletedAccountDeletesItsSnapshotsAndSchedule(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	ctx := context.Background()
	f.upload(f.member, f.memberPrivate, "", "notes.txt", "alice")
	f.upload(f.admin, f.private, "", "keep.txt", "owner")
	f.setSchedule(f.member, f.memberPrivate, files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 7})
	if _, err := f.files.CreateSnapshot(ctx, f.member, f.memberPrivate.ID, "她的"); err != nil {
		t.Fatalf("CreateSnapshot(member) error = %v", err)
	}
	if _, err := f.files.CreateSnapshot(ctx, f.admin, f.private.ID, "管理员的"); err != nil {
		t.Fatalf("CreateSnapshot(admin) error = %v", err)
	}

	if err := f.files.RemoveAccount(ctx, f.member.ID, f.memberPrivate.ID); err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	if snapshots, err := f.files.ListSnapshots(ctx, f.member, f.memberPrivate.ID); err != nil || len(snapshots) != 0 {
		t.Fatalf("the removed space's snapshots = %+v, %v", snapshots, err)
	}
	// Its saved schedule is gone; what is shown now is the default a space
	// without one gets. RunDueSnapshots records that default only for active
	// accounts, and a deleted account is disabled.
	if schedule := f.schedule(f.member, f.memberPrivate); schedule.Keep == 7 {
		t.Fatalf("the removed space keeps its schedule: %+v", schedule)
	}
	if kept := f.snapshots(f.private); len(kept) != 1 {
		t.Fatalf("the administrator's snapshots = %+v, want theirs kept", kept)
	}
	if err := f.files.RemoveAccount(ctx, f.member.ID, f.memberPrivate.ID); err != nil {
		t.Fatalf("RemoveAccount() again error = %v", err)
	}
	if err := f.files.RemoveAccount(ctx, f.member.ID, f.shared.ID); err == nil {
		t.Fatal("the Shared space was removed with an account")
	}
}

// Files a deleted account moved to the trash of the Shared space go with
// its trash records: nothing could list, restore or empty them afterwards.
// What others moved to the trash stays.
func TestRemovingAnAccountForgetsWhatItTrashedInTheSharedSpace(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	ctx := context.Background()
	folder, err := f.files.CreateDirectory(ctx, f.member, f.shared.ID, "", "她的旧照片")
	if err != nil {
		t.Fatal(err)
	}
	f.upload(f.member, f.shared, folder.ID, "一.jpg", "one")
	f.upload(f.member, f.shared, folder.ID, "二.jpg", "two")
	if _, err := f.files.Delete(ctx, f.member, f.shared.ID, folder.ID); err != nil {
		t.Fatal(err)
	}
	kept := f.upload(f.admin, f.shared, "", "管理员的.txt", "owner")
	if _, err := f.files.Delete(ctx, f.admin, f.shared.ID, kept.ID); err != nil {
		t.Fatal(err)
	}

	if err := f.files.RemoveAccount(ctx, f.member.ID, f.memberPrivate.ID); err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	catalog := catalogDB(t, f.catalogPath)
	var orphans int
	if err := catalog.QueryRowContext(ctx, `
SELECT count(*) FROM entries WHERE trash_id IS NOT NULL AND trash_id NOT IN (SELECT id FROM trash)`).Scan(&orphans); err != nil {
		t.Fatal(err)
	}
	if orphans != 0 {
		t.Fatalf("%d catalog entries kept a trash record that is gone", orphans)
	}
	trash, err := f.files.ListTrash(ctx, f.admin)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, item := range trash {
		names = append(names, item.Name)
	}
	if len(names) != 1 || names[0] != "管理员的.txt" {
		t.Fatalf("the administrator's trash = %q, want only their own file", names)
	}
	var keptEntries int
	if err := catalog.QueryRowContext(ctx, "SELECT count(*) FROM entries WHERE id = ?", kept.ID).Scan(&keptEntries); err != nil {
		t.Fatal(err)
	}
	if keptEntries != 1 {
		t.Fatal("the administrator's trashed file left the catalog")
	}
}

// removingLookup answers the scheduler's question about a space after doing
// something first: here, removing the space's account.
type removingLookup struct {
	files.SpaceLookup
	before func(spaceID string)
}

func (l removingLookup) Space(ctx context.Context, spaceID string) (accounts.Space, error) {
	l.before(spaceID)
	return l.SpaceLookup.Space(ctx, spaceID)
}

// The scheduler reads the schedules, then takes the due snapshots one space
// after another. An account removed in between has no schedule any more: no
// snapshot is taken of its space, which nothing would ever delete again.
func TestAScheduleRemovedWithItsAccountTakesNoSnapshot(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	ctx := context.Background()
	f.upload(f.member, f.memberPrivate, "", "notes.txt", "alice")
	f.setSchedule(f.member, f.memberPrivate, files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyHourly, Time: "00:15", Keep: 2})
	f.clock.Set(at(0, 11, 16))

	removed := false
	lookup := removingLookup{SpaceLookup: f.accounts, before: func(spaceID string) {
		if spaceID != f.memberPrivate.ID || removed {
			return
		}
		removed = true
		if err := f.files.RemoveAccount(ctx, f.member.ID, f.memberPrivate.ID); err != nil {
			t.Errorf("RemoveAccount() error = %v", err)
		}
	}}
	if err := f.files.RunDueSnapshots(ctx, lookup, slog.New(slog.NewTextHandler(io.Discard, nil))); err != nil {
		t.Fatalf("RunDueSnapshots() error = %v", err)
	}
	if !removed {
		t.Fatal("the member's schedule was not due")
	}
	if snapshots, err := f.files.ListSnapshots(ctx, f.member, f.memberPrivate.ID); err != nil || len(snapshots) != 0 {
		t.Fatalf("snapshots of the removed space = %+v, %v; want none", snapshots, err)
	}
}
