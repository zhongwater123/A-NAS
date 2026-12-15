package files_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

type scheduleCapture struct{ spaceID, snapshotID string }

type blockedScheduledCapture struct {
	*memorySnapshots
	first   chan scheduleCapture
	resume  chan struct{}
	calls   []scheduleCapture
	deletes int
}

func (b *blockedScheduledCapture) Create(ctx context.Context, spaceID, id string) error {
	call := scheduleCapture{spaceID, id}
	b.calls = append(b.calls, call)
	if len(b.calls) == 1 {
		b.first <- call
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-b.resume:
		}
	}
	return b.memorySnapshots.Create(ctx, spaceID, id)
}

// No fake retention or cleanup is allowed to actually delete a fixture.
func (b *blockedScheduledCapture) Delete(context.Context, string, string) error {
	b.deletes++
	return errors.New("unexpected snapshot deletion in admission test")
}

func (b *blockedScheduledCapture) callsFor(spaceID string) int {
	count := 0
	for _, call := range b.calls {
		if call.spaceID == spaceID {
			count++
		}
	}
	return count
}

func TestQueuedScheduledSnapshotUsesTheCurrentCadenceAtAdmission(t *testing.T) {
	for _, tc := range []struct {
		name      string
		old       files.SnapshotScheduleSettings
		edit      func(*files.SnapshotScheduleSettings)
		wantB     int
		movesA    bool
		reenable  bool
		before    time.Time
		nextPass  time.Time
		dueOnExit bool
	}{
		{
			name: "move before admission", edit: func(p *files.SnapshotScheduleSettings) { p.Time = "05:00" },
			movesA: true, before: at(0, 4, 59), nextPass: at(0, 5, 0),
		},
		{
			name:     "new slot becomes due during the old pass",
			edit:     func(p *files.SnapshotScheduleSettings) { p.Time = "03:04" },
			nextPass: at(0, 3, 7), dueOnExit: true,
		},
		{name: "disable before admission", edit: func(p *files.SnapshotScheduleSettings) { p.Enabled = false }},
		{
			name: "disable then restore the old time before admission", reenable: true,
			edit: func(*files.SnapshotScheduleSettings) {}, before: at(1, 2, 59), nextPass: at(1, 3, 0),
		},
		{name: "retention only", edit: func(p *files.SnapshotScheduleSettings) { p.Keep = 9 }, wantB: 1},
		{name: "unused daily weekday", edit: func(p *files.SnapshotScheduleSettings) { p.Weekday = 5 }, wantB: 1},
		{
			name: "unused hourly hour",
			old:  files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyHourly, Time: "00:00", Keep: 10},
			edit: func(p *files.SnapshotScheduleSettings) { p.Time = "07:00" }, wantB: 1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSnapshotFixture(t)
			backend := &blockedScheduledCapture{
				memorySnapshots: newMemorySnapshots(func(context.Context, func(files.SnapshotObject) error) error {
					return nil
				}),
				first: make(chan scheduleCapture, 1), resume: make(chan struct{}),
			}
			f.backend = backend
			f.open()
			settings := tc.old
			if settings.Frequency == "" {
				settings = files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 10}
			}
			f.clock.Set(at(0, 1, 0))
			for _, space := range []accounts.Space{f.private, f.shared} {
				f.setSchedule(f.admin, space, settings)
			}
			f.clock.Set(at(0, 3, 1))
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			done := make(chan error, 1)
			go func() {
				done <- f.files.RunDueSnapshots(ctx, f.accounts, slog.New(slog.NewTextHandler(io.Discard, nil)))
			}()
			finished := false
			defer func() {
				cancel()
				if !finished {
					if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
						t.Errorf("stopping the synthetic scheduler: %v", err)
					}
				}
			}()

			var first scheduleCapture
			select {
			case first = <-backend.first:
			case <-ctx.Done():
				t.Fatal("first fake capture did not start")
			}
			a, b := f.private, f.shared
			if first.spaceID == f.shared.ID {
				a, b = f.shared, f.private
			}
			if first.spaceID != a.ID {
				t.Fatalf("unrelated space was admitted first: %q", first.spaceID)
			}
			reader, err := sqlitedb.OpenReadOnly(f.catalogPath)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = reader.Close() })
			if recorded, _, pending := snapshotReceiptRows(t, reader, first.snapshotID); recorded != 0 || pending != 1 {
				t.Fatalf("fake A capture did not reach the durable admission: recorded=%d pending=%d", recorded, pending)
			}
			f.clock.Set(at(0, 3, 2))
			if tc.reenable {
				off := settings
				off.Enabled = false
				f.setSchedule(f.admin, b, off)
			}
			newB := settings
			tc.edit(&newB)
			saved, err := f.files.UpdateSnapshotSchedule(ctx, f.admin, b.ID, newB)
			if err != nil || !saved.UpdatedAt.Equal(at(0, 3, 2)) || saved.Time != newB.Time ||
				saved.Enabled != newB.Enabled || saved.Keep != newB.Keep {
				t.Fatalf("new schedule was not stored before B's admission: %+v, %v", saved, err)
			}
			if tc.movesA {
				newA := settings
				newA.Time = "06:00"
				if _, err := f.files.UpdateSnapshotSchedule(ctx, f.admin, a.ID, newA); err != nil {
					t.Fatalf("cannot save a new schedule after A was already admitted: %v", err)
				}
			}
			f.clock.Set(at(0, 3, 6))
			close(backend.resume)
			err = <-done
			finished = true
			if err != nil {
				t.Fatal(err)
			}
			if aRun := f.schedule(f.admin, a).LastRun; backend.callsFor(a.ID) != 1 || aRun == nil ||
				aRun.Status != files.ScheduleRunSucceeded || aRun.SnapshotID != first.snapshotID {
				t.Errorf("A's accepted capture did not finish once with its receipt: %+v, calls %v", aRun, backend.calls)
			}
			current := f.schedule(f.admin, b)
			if run := current.LastRun; backend.callsFor(b.ID) != tc.wantB || (run != nil) != (tc.wantB == 1) {
				t.Errorf("B at the end of the old pass: %d calls, receipt=%+v, want %d calls", backend.callsFor(b.ID), run, tc.wantB)
			}
			if tc.dueOnExit && !current.NextRunAt.Equal(at(0, 3, 6)) {
				t.Errorf("the newly due cadence should remain due on exit: %v", current.NextRunAt)
			}
			if !tc.before.IsZero() {
				f.clock.Set(tc.before)
				f.runDue()
				if got := backend.callsFor(b.ID); got != 0 {
					t.Errorf("B was captured before the saved slot: %d calls", got)
				}
			}
			if !tc.nextPass.IsZero() {
				f.clock.Set(tc.nextPass)
				f.runDue()
				f.clock.Set(tc.nextPass.Add(time.Minute))
				f.runDue()
				if run := f.schedule(f.admin, b).LastRun; backend.callsFor(b.ID) != 1 ||
					run == nil || run.Status != files.ScheduleRunSucceeded || !run.At.Equal(tc.nextPass) {
					t.Errorf("B did not capture exactly once at the next permitted pass: calls=%d, receipt=%+v", backend.callsFor(b.ID), run)
				}
			}
			if backend.deletes != 0 {
				t.Errorf("admission fixture requested %d unexpected deletions", backend.deletes)
			}
		})
	}
}

func TestManualSnapshotDoesNotDependOnTheScheduledCadence(t *testing.T) {
	f := newSnapshotFixture(t)
	backend := &blockedScheduledCapture{
		memorySnapshots: newMemorySnapshots(func(context.Context, func(files.SnapshotObject) error) error { return nil }),
		first:           make(chan scheduleCapture, 1), resume: make(chan struct{}),
	}
	close(backend.resume)
	f.backend = backend
	f.open()
	f.setSchedule(f.admin, f.private, files.SnapshotScheduleSettings{
		Enabled: false, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 10,
	})
	snapshot, err := f.files.CreateSnapshot(t.Context(), f.admin, f.private.ID, "manual fixture")
	if err != nil || snapshot.Origin != files.SnapshotOriginManual || !backend.exists(snapshot.ID) || backend.deletes != 0 {
		t.Fatalf("manual capture with scheduling disabled: %+v, %v; backend calls=%v", snapshot, err, backend.calls)
	}
	if schedule := f.schedule(f.admin, f.private); schedule.LastRun != nil {
		t.Errorf("manual capture wrote a schedule receipt: %+v", schedule.LastRun)
	}
}
