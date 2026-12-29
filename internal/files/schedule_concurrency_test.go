package files_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// What people do, and a stop of the service, while the scheduler is at work.

// A plan saved while its snapshot is being taken decides at once what is
// kept, and the snapshot is recorded on it. See
// docs/investigations/2026-10-28-snapshot-retention-policy-race.md.
func TestScheduledSnapshotHonorsRetentionChangedDuringCapture(t *testing.T) {
	before, during := scheduledAt(at(0, 11, 15)), scheduledAt(at(0, 12, 15))
	for _, tc := range []struct {
		name  string
		edit  func(*files.SnapshotScheduleSettings)
		fails error
		names []string
		next  time.Time
	}{
		{"keeps more", func(plan *files.SnapshotScheduleSettings) { plan.Keep = 3 }, nil, []string{during, before}, at(0, 13, 15)},
		{"turned off", func(plan *files.SnapshotScheduleSettings) { plan.Enabled = false }, nil, []string{during, before}, time.Time{}},
		{"moved", func(plan *files.SnapshotScheduleSettings) { plan.Time = "00:30" }, nil, []string{during}, at(0, 12, 30)},
		{"moved, and the snapshot fails", func(plan *files.SnapshotScheduleSettings) { plan.Time = "00:30" }, errSnapshotCut,
			[]string{before}, at(0, 12, 30)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			settings := snapshotPlan(files.FrequencyHourly, "00:15", 0, 1)
			f.setSchedule(f.admin, f.private, settings)
			f.runAt(at(0, 11, 15))
			backend.listing = func() error {
				tc.edit(&settings)
				f.clock.Set(at(0, 12, 20))
				f.setSchedule(f.admin, f.private, settings)
				f.clock.Set(at(0, 12, 22))
				return tc.fails
			}
			f.runAt(at(0, 12, 15))
			f.expectSnapshots(f.private, tc.names...)
			run := files.ScheduleRun{At: at(0, 12, 22), Status: files.ScheduleRunSucceeded, SnapshotID: f.snapshots(f.private)[0].ID}
			if tc.fails != nil {
				run = files.ScheduleRun{At: at(0, 12, 22), Status: files.ScheduleRunFailed, Error: "snapshot_failed"}
			}
			f.expectRun(f.private, run, tc.next)
		})
	}
}

// The scheduler reads every plan and then takes one snapshot after another.
// A plan whose times changed while it waited is not run by its old ones: no
// snapshot is asked for, and neither one nor a failure is recorded for them.
func TestAPlanEditedWhileItsSnapshotWaitsFollowsTheNewOne(t *testing.T) {
	daily := snapshotPlan(files.FrequencyDaily, "03:00", 0, 9)
	hourly := snapshotPlan(files.FrequencyHourly, "00:00", 0, 9)
	weekly := snapshotPlan(files.FrequencyWeekly, "03:00", 3, 9)
	type settings = files.SnapshotScheduleSettings
	for _, tc := range []struct {
		name    string
		plan    settings
		edit    func(*settings)
		offline bool
		taken   bool
		next    time.Time // looking on Wednesday at 03:06
	}{
		{"to a later hour", daily, func(plan *settings) { plan.Time = "05:00" }, false, false, at(2, 5, 0)},
		{"to a minute that is past already", daily, func(plan *settings) { plan.Time = "03:04" }, false, false, at(2, 3, 6)},
		{"to every hour", daily, func(plan *settings) { plan.Frequency = files.FrequencyHourly }, false, false, at(2, 4, 0)},
		{"to another minute of the hour", hourly, func(plan *settings) { plan.Time = "00:20" }, false, false, at(2, 3, 20)},
		{"to another day of the week", weekly, func(plan *settings) { plan.Weekday = 4 }, false, false, at(3, 3, 0)},
		{"turned off", daily, func(plan *settings) { plan.Enabled = false }, false, false, time.Time{}},
		{"turned off and on again", daily, nil, false, false, at(3, 3, 0)},
		{"to a later hour, offline", daily, func(plan *settings) { plan.Time = "05:00" }, true, false, at(2, 5, 0)},

		{"to keep more", daily, func(plan *settings) { plan.Keep = 10 }, false, true, at(3, 3, 0)},
		{"to a weekday that daily plans do not use", daily, func(plan *settings) { plan.Weekday = 5 }, false, true, at(3, 3, 0)},
		{"to an hour that hourly plans do not use", hourly, func(plan *settings) { plan.Time = "07:00" }, false, true, at(2, 4, 0)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			f.clock.Set(at(-5, 2, 0))
			f.setSchedule(f.admin, f.shared, tc.plan)
			f.runAt(at(-5, 3, 0))
			run := *f.schedule(f.admin, f.shared).LastRun
			taken := false
			f.onLookup = func(spaceID string) error {
				backend.onCreated = nil
				if spaceID != f.shared.ID {
					return nil
				}
				backend.onCreated = func() error { taken = true; return nil }
				f.clock.Set(at(2, 3, 2))
				plan := tc.plan
				if tc.edit == nil {
					plan.Enabled = false
					f.setSchedule(f.admin, f.shared, plan)
					plan.Enabled = true
				} else {
					tc.edit(&plan)
				}
				f.setSchedule(f.admin, f.shared, plan)
				f.clock.Set(at(2, 3, 6))
				f.volume.offline.Store(tc.offline)
				return nil
			}
			f.runAt(at(2, 3, 1))
			f.volume.offline.Store(false)
			if taken != tc.taken {
				t.Fatalf("a snapshot was asked for: %v, want %v", taken, tc.taken)
			}
			if tc.taken {
				run = files.ScheduleRun{At: at(2, 3, 6), Status: files.ScheduleRunSucceeded, SnapshotID: f.snapshots(f.shared)[0].ID}
			}
			f.expectRun(f.shared, run, tc.next)
		})
	}
}

// While a snapshot is being deleted, saving the plan and keeping a snapshot
// of its space wait, and then go before the next deletion.
func TestRetentionOrdersChangesAndKeepingBehindADeletion(t *testing.T) {
	for _, tc := range []struct {
		name  string
		start func(ctx context.Context, f *snapshotFixture, snapshotID string) error
		left  []string
	}{
		{"by the plan", func(ctx context.Context, f *snapshotFixture, _ string) error {
			return f.files.RunDueSnapshots(ctx, f.accounts, snapshotLog)
		}, []string{scheduledAt(at(0, 14, 15)), scheduledAt(at(0, 12, 15)), scheduledAt(at(0, 11, 15))}},
		{"by hand", func(ctx context.Context, f *snapshotFixture, snapshotID string) error {
			return f.files.DeleteSnapshot(ctx, f.admin, snapshotID)
		}, []string{scheduledAt(at(0, 12, 15)), scheduledAt(at(0, 11, 15))}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, backend := newMemorySnapshotFixture(t)
				settings := snapshotPlan(files.FrequencyHourly, "00:15", 0, 10)
				f.setSchedule(f.admin, f.private, settings)
				f.runAt(at(0, 11, 15), at(0, 12, 15), at(0, 13, 15))
				settings.Keep = 1
				f.setSchedule(f.admin, f.private, settings)
				f.clock.Set(at(0, 14, 15))
				newest := f.snapshots(f.private)[0].ID // the first that goes
				held := make(chan struct{})
				release := sync.OnceFunc(func() { close(held) })
				defer release()
				backend.deleting = func(string) error { <-held; return nil }
				start := func(run func() error) chan error {
					done := make(chan error, 1)
					go func() { done <- run() }()
					synctest.Wait()
					return done
				}
				deleted := start(func() error { return tc.start(t.Context(), f, newest) })

				f.setSchedule(f.admin, f.shared, settings) // another space does not wait
				impatient, cancel := context.WithTimeout(t.Context(), time.Second)
				defer cancel()
				settings.Keep = 5
				if _, err := f.files.UpdateSnapshotSchedule(impatient, f.admin, f.private.ID, settings); !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("UpdateSnapshotSchedule() during a deletion error = %v", err)
				}
				if keep := f.schedule(f.admin, f.private).Keep; keep != 1 {
					t.Fatalf("a request that gave up saved keep = %d", keep)
				}
				kept := start(func() error { _, err := f.files.KeepSnapshot(t.Context(), f.admin, newest); return err })
				settings.Enabled = false
				saved := start(func() error {
					_, err := f.files.UpdateSnapshotSchedule(t.Context(), f.admin, f.private.ID, settings)
					return err
				})
				if len(kept)+len(saved) != 0 {
					t.Fatal("a request overtook the deletion")
				}
				release()
				if err := <-kept; !errors.Is(err, files.ErrNotFound) {
					t.Errorf("KeepSnapshot() of a deleted snapshot error = %v, want ErrNotFound", err)
				}
				if err := errors.Join(<-saved, <-deleted); err != nil {
					t.Error(err)
				}
				f.expectSnapshots(f.private, tc.left...)
			})
		})
	}
}

// A stop during the capture leaves nothing of it, and the slot is taken
// after the restart. One right after it, when the catalog has the snapshot,
// still records the run: the slot is not taken twice, and nothing expires
// before the next success.
func TestAStopOfTheServiceNeitherLosesNorRepeatsAScheduledSnapshot(t *testing.T) {
	first, second, third, later := scheduledAt(at(0, 11, 15)), scheduledAt(at(0, 12, 15)), scheduledAt(at(0, 13, 16)), scheduledAt(at(0, 13, 40))
	for _, tc := range []struct {
		name                    string
		during                  bool
		stopped, restarted, end []string
	}{
		{"during the capture", true, []string{second, first}, []string{later, second}, []string{scheduledAt(at(0, 14, 15)), later}},
		{"right after it", false, []string{third, second, first}, []string{third, second, first}, []string{scheduledAt(at(0, 14, 15)), third}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			f.setSchedule(f.admin, f.private, snapshotPlan(files.FrequencyHourly, "00:15", 0, 2))
			f.runAt(at(0, 11, 15), at(0, 12, 15))
			run := *f.schedule(f.admin, f.private).LastRun
			next := at(0, 13, 16) // still due
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			backend.listing = func() error {
				if tc.during {
					stop()
				} else {
					f.onClock = stop // read next for the activity log, once the snapshot is recorded
				}
				return nil
			}
			f.clock.Set(at(0, 13, 16))
			if err := f.files.RunDueSnapshots(ctx, f.accounts, snapshotLog); err != nil && !errors.Is(err, context.Canceled) {
				t.Fatalf("RunDueSnapshots() error = %v", err)
			}
			f.onClock, backend.listing = nil, nil
			f.expectSnapshots(f.private, tc.stopped...)
			if !tc.during {
				next = at(0, 14, 15)
				run = files.ScheduleRun{At: at(0, 13, 16), Status: files.ScheduleRunSucceeded, SnapshotID: f.snapshots(f.private)[0].ID}
			}
			f.expectRun(f.private, run, next)
			if left := backend.ids(); len(left) != len(tc.stopped) {
				t.Fatalf("snapshots on the volume = %v, want those of %q", left, tc.stopped)
			}

			f.open()
			f.expectSweep(files.SnapshotSweep{})
			f.runAt(at(0, 13, 40))
			f.expectSnapshots(f.private, tc.restarted...)
			f.runAt(at(0, 14, 15))
			f.expectSnapshots(f.private, tc.end...)
		})
	}
}

// An account whose snapshot is being taken is removed once that is done:
// then its plan stays gone, and no snapshot of it is left, not even one that
// was never finished.
func TestAnAccountIsRemovedOnceItsSnapshotIsTaken(t *testing.T) {
	f, backend := newMemorySnapshotFixture(t)
	other := f.leaveUnfinished(backend) // of the administrator
	f.notePending("snapshot:crashed", f.memberPrivate)
	backend.set("snapshot:crashed", true)
	f.setSchedule(f.member, f.memberPrivate, snapshotPlan(files.FrequencyHourly, "00:15", 0, 2))
	remove := func() error { return f.files.RemoveAccount(t.Context(), f.member.ID, f.memberPrivate.ID) }
	backend.listing = func() error {
		if err := remove(); !errors.Is(err, files.ErrSnapshotInProgress) {
			t.Errorf("RemoveAccount() during the capture error = %v, want ErrSnapshotInProgress", err)
		}
		return nil
	}
	f.runAt(at(0, 11, 15))
	f.expectSnapshots(f.memberPrivate, scheduledAt(at(0, 11, 15)))
	if schedule := f.schedule(f.member, f.memberPrivate); schedule.LastRun != nil || schedule.Keep != 14 {
		t.Fatalf("the removed plan is back: %+v", schedule)
	}
	backend.listing = nil
	if err := remove(); err != nil {
		t.Fatalf("RemoveAccount() after the capture error = %v", err)
	}
	if left := backend.ids(); !slices.Equal(left, []string{other}) {
		t.Fatalf("snapshots on the volume = %v, want only the administrator's %s", left, other)
	}
	f.expectSnapshots(f.memberPrivate)
}
