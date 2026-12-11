package files_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

type pauseAtScheduledSpace struct {
	files.SpaceLookup
	target  string
	reached chan struct{}
	resume  chan struct{}
}

func (q pauseAtScheduledSpace) Space(ctx context.Context, id string) (accounts.Space, error) {
	found, err := q.SpaceLookup.Space(ctx, id)
	if err != nil || id != q.target {
		return found, err
	}
	close(q.reached)
	select {
	case <-q.resume:
		return found, nil
	case <-ctx.Done():
		return accounts.Space{}, ctx.Err()
	}
}

func TestScheduledOfflinePreflightFollowsTheSavedCadence(t *testing.T) {
	for _, mode := range []string{"unmodified", "retime", "disable"} {
		t.Run(mode, func(t *testing.T) {
			f := newSnapshotFixture(t)
			space := f.shared
			backend := newMemorySnapshots(folderOfFiles(1))
			f.backend = backend
			f.open()
			settings := files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 10}
			f.clock.Set(at(-1, 2, 0))
			for _, other := range []accounts.Space{f.private, f.memberPrivate} {
				disabled := settings
				disabled.Enabled = false
				owner := f.admin
				if other.ID == f.memberPrivate.ID {
					owner = f.member
				}
				f.setSchedule(owner, other, disabled)
			}
			f.setSchedule(f.admin, space, settings)
			f.clock.Set(at(-1, 3, 1))
			f.runDue()
			previous := f.schedule(f.admin, space).LastRun
			if previous == nil || previous.Status != files.ScheduleRunSucceeded || !backend.exists(previous.SnapshotID) {
				t.Fatalf("initial verified fixture receipt = %+v", previous)
			}

			f.clock.Set(at(0, 3, 1))
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			lookup := pauseAtScheduledSpace{SpaceLookup: f.accounts, target: space.ID, reached: make(chan struct{}), resume: make(chan struct{})}
			release := sync.OnceFunc(func() { close(lookup.resume) })
			result := make(chan error, 1)
			done := make(chan struct{})
			go func() {
				defer close(done)
				result <- f.files.RunDueSnapshots(ctx, lookup, slog.New(slog.NewTextHandler(io.Discard, nil)))
			}()
			defer func() { release(); cancel(); <-done }()
			select {
			case <-lookup.reached:
			case <-ctx.Done():
				t.Fatal("old attempt did not reach the preflight")
			}
			f.clock.Set(at(0, 3, 2))
			switch mode {
			case "retime":
				settings.Time = "03:04"
				f.setSchedule(f.admin, space, settings)
			case "disable":
				settings.Enabled = false
				f.setSchedule(f.admin, space, settings)
			}
			f.clock.Set(at(0, 3, 6))
			f.volume.offline.Store(true)
			release()
			if err := <-result; err != nil {
				t.Fatalf("scheduler returned: %v", err)
			}
			f.volume.offline.Store(false)
			if got := backend.ids(); len(got) != 1 || got[0] != previous.SnapshotID {
				t.Fatalf("preflight touched the synthetic snapshot backend: %v", got)
			}

			got := f.schedule(f.admin, space)
			switch mode {
			case "unmodified":
				if r := got.LastRun; r == nil || r.Error != "volume_unavailable" || r.Status != files.ScheduleRunFailed || !r.At.Equal(at(0, 3, 6)) || !got.NextRunAt.Equal(at(0, 3, 21)) {
					t.Errorf("ordinary offline attempt lost its 15-minute retry: %+v, next %v", r, got.NextRunAt.In(shanghai))
				}
			case "retime", "disable":
				if r := got.LastRun; r == nil || *r != *previous {
					t.Errorf("stale preflight overwrote last admitted receipt (mode=%s): got %+v, want %+v", mode, r, previous)
				}
				if mode == "retime" && !got.NextRunAt.Equal(at(0, 3, 6)) {
					t.Errorf("new saved slot should be due now, not backoff until %v", got.NextRunAt.In(shanghai))
				}
				if mode == "disable" && !got.NextRunAt.IsZero() {
					t.Errorf("disabled plan has a next slot: %v", got.NextRunAt)
				}
			}

			f.clock.Set(at(0, 3, 7))
			f.runDue()
			want := 1
			if mode == "retime" {
				want = 2
			}
			if n := len(backend.ids()); n != want {
				t.Errorf("next normal scheduler pass (mode=%s) has %d snapshots; want %d", mode, n, want)
			}
			if mode == "unmodified" {
				f.clock.Set(at(0, 3, 21))
				f.runDue()
				if r := f.schedule(f.admin, space).LastRun; len(backend.ids()) != 2 || r == nil || r.Status != files.ScheduleRunSucceeded {
					t.Errorf("ordinary 15-minute retry did not admit exactly one success: %+v ids=%v", r, backend.ids())
				}
			}
		})
	}
}

func TestAdmittedScheduledFailureStillRecordsAfterRetiming(t *testing.T) {
	f := newSnapshotFixture(t)
	ctx := t.Context()
	space := f.shared
	settings := files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 10}
	var whileListing func()
	f.backend = newMemorySnapshots(func(context.Context, func(files.SnapshotObject) error) error {
		whileListing()
		return errors.New("synthetic failure after the pending admission was written")
	})
	f.open()
	reader, err := sqlitedb.OpenReadOnly(f.catalogPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reader.Close() })
	whileListing = func() {
		var n int
		if err := reader.QueryRowContext(ctx, "SELECT COUNT(*) FROM pending_snapshots WHERE space_id = ?", space.ID).Scan(&n); err != nil || n != 1 {
			t.Fatalf("backend listing did not see a durable pending admission: count=%d, err=%v", n, err)
		}
		f.clock.Set(at(0, 3, 2))
		settings.Time = "03:04"
		f.setSchedule(f.admin, space, settings)
		f.clock.Set(at(0, 3, 6))
	}
	f.clock.Set(at(0, 2, 0))
	f.setSchedule(f.admin, space, settings)
	f.clock.Set(at(0, 3, 1))
	f.runDue()
	got := f.schedule(f.admin, space)
	run := got.LastRun
	if run == nil || run.Status != files.ScheduleRunFailed || run.Error != "snapshot_failed" ||
		!run.At.Equal(at(0, 3, 6)) || !got.NextRunAt.Equal(at(0, 3, 21)) || got.Time != "03:04" {
		t.Errorf("admitted failure did not retain its original receipt behavior: %+v, schedule %+v", run, got)
	}
	if points := f.snapshots(space); len(points) != 0 {
		t.Errorf("failed admitted fixture left a completed snapshot: %v", points)
	}
}
