package files_test

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

var scheduleReceiptDrivers atomic.Int64

type scheduleReceiptDriver struct {
	spaceID string
	onAudit func(context.Context, string)
	onWrite func(context.Context, []driver.NamedValue, func() (driver.Result, error)) (driver.Result, error)
}

func (d *scheduleReceiptDriver) Open(dsn string) (driver.Conn, error) {
	conn, err := (&sqlite3.SQLiteDriver{}).Open(dsn)
	if err != nil {
		return nil, err
	}
	return &scheduleReceiptConn{SQLiteConn: conn.(*sqlite3.SQLiteConn), probe: d}, nil
}

type scheduleReceiptConn struct {
	*sqlite3.SQLiteConn
	probe *scheduleReceiptDriver
}

func (c *scheduleReceiptConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	// Hook only the target space's post-commit audit and run result. All
	// snapshots, manifests, schedule decisions and other SQL are real.
	d := c.probe
	if d.onAudit != nil && strings.HasPrefix(query, "INSERT INTO audit_events(") && len(args) == 8 &&
		args[2].Value == "snapshot.created" && args[7].Value == d.spaceID {
		d.onAudit(ctx, args[4].Value.(string))
	}
	if d.onWrite != nil && strings.HasPrefix(query, "UPDATE snapshot_schedules SET last_run_at = ") && len(args) == 5 &&
		args[4].Value == d.spaceID {
		return d.onWrite(ctx, args, func() (driver.Result, error) { return c.SQLiteConn.ExecContext(ctx, query, args) })
	}
	return c.SQLiteConn.ExecContext(ctx, query, args)
}

type diskScheduleReceipt struct {
	at, status, code, id string
}

func readScheduleReceipt(t *testing.T, reader *sql.DB, spaceID string) diskScheduleReceipt {
	t.Helper()
	var r diskScheduleReceipt
	if err := reader.QueryRow(`
SELECT last_run_at, last_status, last_error, last_snapshot_id
FROM snapshot_schedules WHERE space_id = ?`, spaceID).Scan(&r.at, &r.status, &r.code, &r.id); err != nil {
		t.Fatal(err)
	}
	return r
}

func snapshotReceiptRows(t *testing.T, reader *sql.DB, id string) (recorded, entries, pending int) {
	t.Helper()
	if err := reader.QueryRow(`
SELECT (SELECT count(*) FROM snapshots WHERE id = ?),
       (SELECT count(*) FROM snapshot_entries WHERE snapshot_id = ?),
       (SELECT count(*) FROM pending_snapshots WHERE id = ?)`, id, id, id).Scan(&recorded, &entries, &pending); err != nil {
		t.Fatal(err)
	}
	return recorded, entries, pending
}

func TestScheduledSnapshotReceiptDuringStop(t *testing.T) {
	for _, mode := range []string{
		"after commit", "at first write", "after successful write", "pre-commit cancel", "manifest error", "SQLite rejects first write", "SQLite rejects retry",
	} {
		t.Run(mode, func(t *testing.T) {
			f := newSnapshotFixture(t)
			probe := &scheduleReceiptDriver{spaceID: f.private.ID}
			driverName := fmt.Sprintf("snapshot-receipt-%d", scheduleReceiptDrivers.Add(1))
			sql.Register(driverName, probe)
			var beforeCatalog func() error
			fake := newMemorySnapshots(func(_ context.Context, visit func(files.SnapshotObject) error) error {
				if err := visit(files.SnapshotObject{Key: "sample.txt", Name: "sample.txt", Kind: files.EntryKindFile, SizeBytes: 5}); err != nil {
					return err
				}
				if beforeCatalog != nil {
					return beforeCatalog()
				}
				return nil
			})
			open := func(driver string) *files.Store {
				t.Helper()
				store, err := files.OpenSQLiteWithDriver(driver, f.catalogPath)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = store.Close() })
				f.files = files.NewLocalService(store, f.volumeRoot, f.accounts, files.Options{
					DisableCapacityReserve: true, VolumeGuard: f.volume, Now: f.clock.Now, Location: shanghai, SnapshotBackend: fake,
				})
				return store
			}
			openReader := func() *sql.DB {
				t.Helper()
				reader, err := sqlitedb.OpenReadOnly(f.catalogPath)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = reader.Close() })
				return reader
			}
			store := open(driverName)
			reader := openReader()

			// Begin with a full Keep=2 buffer so an accidental expiration
			// during the detached receipt or on restart really calls Delete.
			f.clock.Set(at(0, 9, 30))
			f.setSchedule(f.admin, f.private, files.SnapshotScheduleSettings{
				Enabled: true, Frequency: files.FrequencyHourly, Time: "00:15", Keep: 2,
			})
			updatedAt := f.schedule(f.admin, f.private).UpdatedAt
			for _, hour := range []int{10, 11} {
				f.clock.Set(at(0, hour, 16))
				f.runDue()
			}
			old := f.snapshots(f.private)
			if len(old) != 2 {
				t.Fatalf("seed snapshots = %v", old)
			}
			oldRun := readScheduleReceipt(t, reader, f.private.ID)
			if oldRun != (diskScheduleReceipt{"2026-10-12T03:16:00.000000000Z", "succeeded", "", old[0].ID}) {
				t.Fatalf("seed last run = %+v", oldRun)
			}

			if mode == "SQLite rejects first write" || mode == "SQLite rejects retry" {
				setup, err := sqlitedb.Open(f.catalogPath, sqlitedb.Options{})
				if err != nil {
					t.Fatal(err)
				}
				_, err = setup.Exec(`
CREATE TRIGGER reject_schedule_receipt BEFORE UPDATE OF last_run_at ON snapshot_schedules
BEGIN
    SELECT RAISE(ABORT, 'synthetic schedule receipt write failed');
END;`)
				_ = setup.Close()
				if err != nil {
					t.Fatal(err)
				}
			}

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var committed, provisional string
			probe.onAudit = func(gotCtx context.Context, id string) {
				rows, entries, pending := snapshotReceiptRows(t, reader, id)
				if gotCtx != ctx || rows != 1 || entries != 1 || pending != 0 || !fake.exists(id) {
					t.Fatalf("not at the real post-commit boundary: caller=%v rows=%d/%d/%d backend=%v", gotCtx == ctx, rows, entries, pending, fake.exists(id))
				}
				committed = id
				if mode == "after commit" || mode == "SQLite rejects retry" {
					cancel()
				}
			}
			if mode == "pre-commit cancel" || mode == "manifest error" {
				beforeCatalog = func() error {
					for _, id := range fake.ids() {
						if id != old[0].ID && id != old[1].ID {
							provisional = id
						}
					}
					rows, entries, pending := snapshotReceiptRows(t, reader, provisional)
					if rows != 0 || entries != 0 || pending != 1 {
						t.Fatalf("not at the pre-commit boundary: rows=%d/%d/%d", rows, entries, pending)
					}
					if mode == "pre-commit cancel" {
						cancel()
						return nil // the real BeginTx now sees a canceled context
					}
					return errors.New("synthetic manifest read failed")
				}
			}

			var writes int
			var attempts [][]driver.NamedValue
			probe.onWrite = func(writeCtx context.Context, args []driver.NamedValue, write func() (driver.Result, error)) (driver.Result, error) {
				writes++
				attempts = append(attempts, slices.Clone(args))
				if writeCtx != ctx {
					deadline, ok := writeCtx.Deadline()
					if !ok || time.Until(deadline) > 2*time.Second || writeCtx.Err() != nil {
						t.Fatalf("unbounded or already canceled receipt context: deadline=%v err=%v", deadline, writeCtx.Err())
					}
				}
				switch mode {
				case "at first write":
					if writes == 1 {
						cancel()
						f.clock.Set(at(0, 12, 19)) // a retry must not compute another completion timestamp
						return nil, writeCtx.Err()
					}
				case "after successful write", "SQLite rejects first write":
					result, err := write() // the real SQL has already finished
					if writes == 1 {
						cancel()
					}
					return result, err
				}
				return write()
			}

			f.clock.Set(at(0, 12, 16))
			var logs bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logs, nil))
			err := f.files.RunDueSnapshots(ctx, f.accounts, logger)
			list := f.snapshots(f.private)
			before := readScheduleReceipt(t, reader, f.private.ID)
			switch mode {
			case "pre-commit cancel", "manifest error":
				if len(list) != 2 || list[0].ID != old[0].ID || committed != "" ||
					!slices.Equal(fake.deleted, []string{provisional}) || fake.exists(provisional) {
					t.Fatalf("provisional capture was not discarded: list=%v committed=%q deletes=%v", list, committed, fake.deleted)
				}
				if rows, entries, pending := snapshotReceiptRows(t, reader, provisional); rows+entries+pending != 0 {
					t.Fatalf("discard left catalog rows: %d/%d/%d", rows, entries, pending)
				}
				if mode == "pre-commit cancel" {
					if writes != 0 || !errors.Is(err, context.Canceled) || before != oldRun {
						t.Fatalf("pre-commit cancel: err=%v writes=%d receipt=%+v", err, writes, before)
					}
				} else if writes != 1 || err != nil || before != (diskScheduleReceipt{"2026-10-12T04:16:00.000000000Z", "failed", "snapshot_failed", ""}) ||
					!f.schedule(f.admin, f.private).NextRunAt.Equal(at(0, 12, 31)) {
					t.Fatalf("manifest error: err=%v writes=%d receipt=%+v", err, writes, before)
				}
				return
			default:
				if len(list) != 3 || list[0].ID != committed || len(fake.deleted) != 0 {
					t.Fatalf("confirmed snapshot or older point lost: list=%v committed=%q deletes=%v", list, committed, fake.deleted)
				}
			}

			if mode == "SQLite rejects first write" || mode == "SQLite rejects retry" {
				var sqliteErr sqlite3.Error
				if writes != 1 || !errors.As(err, &sqliteErr) || sqliteErr.ExtendedCode != sqlite3.ErrConstraintTrigger || before != oldRun {
					t.Fatalf("ordinary SQL error must not be retried or roll back the snapshot: err=%v writes=%d receipt=%+v", err, writes, before)
				}
				return
			}
			wantWrites := 1
			if mode == "at first write" {
				wantWrites = 2
				if len(attempts) == 2 && !slices.Equal(attempts[0], attempts[1]) {
					t.Fatalf("retried different receipt: %+v then %+v", attempts[0], attempts[1])
				}
			}
			if !errors.Is(ctx.Err(), context.Canceled) || err != nil || writes != wantWrites || before != (diskScheduleReceipt{"2026-10-12T04:16:00.000000000Z", "succeeded", "", committed}) {
				t.Errorf("a committed capture should keep its success receipt on stop: err=%v writes=%d receipt=%+v", err, writes, before)
			}
			if strings.Contains(logs.String(), "expiring scheduled snapshots failed") {
				t.Errorf("retention began after cancellation: %s", &logs)
			}

			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			if err := reader.Close(); err != nil {
				t.Fatal(err)
			}
			open("sqlite3")
			reader = openReader()
			f.clock.Set(at(0, 12, 40)) // same 12:15 slot, unchanged settings
			if _, err := f.files.SweepSnapshots(context.Background()); err != nil {
				t.Fatal(err)
			}
			f.runDue()
			after := f.snapshots(f.private)
			schedule := f.schedule(f.admin, f.private)
			if len(after) != 3 || after[0].ID != committed || after[1].ID != old[0].ID || after[2].ID != old[1].ID ||
				len(fake.deleted) != 0 || !schedule.Enabled || schedule.Keep != 2 || !schedule.UpdatedAt.Equal(updatedAt) ||
				!schedule.NextRunAt.Equal(at(0, 13, 15)) || schedule.LastRun == nil || schedule.LastRun.At.Location() != time.UTC ||
				readScheduleReceipt(t, reader, f.private.ID) != before {
				t.Fatalf("restarting in the same slot must not retake or expire: list=%v deletes=%v schedule=%+v", after, fake.deleted, schedule)
			}
			f.clock.Set(at(0, 13, 16))
			f.runDue()
			later := f.snapshots(f.private)
			if len(later) != 2 || later[1].ID != committed || !slices.Equal(fake.deleted, []string{old[0].ID, old[1].ID}) {
				t.Fatalf("a later success still applies Keep=2: list=%v deletes=%v", later, fake.deleted)
			}
		})
	}
}

func TestScheduledSnapshotReceiptPreservesExistingPlanEdits(t *testing.T) {
	for _, mode := range []string{"disable", "retime and manual capture", "remove"} {
		t.Run(mode, func(t *testing.T) {
			f := newSnapshotFixture(t)
			ctx := context.Background()
			owner, space := f.member, f.memberPrivate
			var duringListing func()
			fake := newMemorySnapshots(func(_ context.Context, _ func(files.SnapshotObject) error) error {
				if duringListing != nil {
					run := duringListing
					duringListing = nil
					run()
				}
				return nil
			})
			f.backend = fake
			f.open()
			reader, err := sqlitedb.OpenReadOnly(f.catalogPath)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = reader.Close() })
			settings := files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyHourly, Time: "00:15", Keep: 2}
			f.setSchedule(owner, space, settings)
			f.clock.Set(at(0, 11, 16))
			f.runDue()
			oldReceipt := readScheduleReceipt(t, reader, space.ID)

			var manualID string
			duringListing = func() {
				f.clock.Set(at(0, 12, 20))
				switch mode {
				case "disable":
					settings.Enabled, settings.Keep = false, 1
				case "retime and manual capture":
					settings.Time = "00:30"
				case "remove":
					if err := f.files.RemoveAccount(ctx, owner.ID, space.ID); !errors.Is(err, files.ErrSnapshotInProgress) {
						t.Fatalf("remove account during capture = %v", err)
					}
					return
				}
				f.setSchedule(owner, space, settings)
				if mode == "retime and manual capture" {
					manual, err := f.files.CreateSnapshot(ctx, owner, space.ID, "synthetic manual point")
					if err != nil {
						t.Fatal(err)
					}
					manualID = manual.ID
					if got := readScheduleReceipt(t, reader, space.ID); got != oldReceipt {
						t.Fatalf("manual capture changed the scheduled receipt: %+v", got)
					}
				}
				f.clock.Set(at(0, 12, 35))
			}
			f.clock.Set(at(0, 12, 16))
			if err := f.files.RunDueSnapshots(ctx, f.accounts, slog.New(slog.NewTextHandler(io.Discard, nil))); err != nil {
				t.Fatal(err)
			}
			list, err := f.files.ListSnapshots(ctx, owner, space.ID)
			wantLen := 2
			if manualID != "" {
				wantLen++
			}
			if err != nil || len(list) != wantLen || len(fake.deleted) != 0 || !fake.exists(oldReceipt.id) {
				t.Fatalf("in-flight capture lost another point: list=%v err=%v deletes=%v", list, err, fake.deleted)
			}
			if mode == "remove" {
				var count int
				if err := reader.QueryRow("SELECT count(*) FROM snapshot_schedules WHERE space_id = ?", space.ID).Scan(&count); err != nil || count != 0 {
					t.Fatalf("completion recreated a removed schedule: rows=%d err=%v", count, err)
				}
				if err := f.files.RemoveAccount(ctx, owner.ID, space.ID); err != nil || len(fake.deleted) != 2 {
					t.Fatalf("account removal did not retain responsibility: err=%v deletes=%v", err, fake.deleted)
				}
				return
			}
			schedule := f.schedule(owner, space)
			wantNext := time.Time{}
			if settings.Enabled {
				wantNext = at(0, 13, 30)
			}
			scheduledPoint := list[0]
			if manualID != "" {
				if list[0].ID != manualID || list[0].Origin != files.SnapshotOriginManual {
					t.Fatalf("manual capture not kept: %v", list)
				}
				scheduledPoint = list[1]
			}
			want := diskScheduleReceipt{"2026-10-12T04:35:00.000000000Z", "succeeded", "", scheduledPoint.ID}
			if got := readScheduleReceipt(t, reader, space.ID); got != want ||
				schedule.Enabled != settings.Enabled || schedule.Keep != settings.Keep || schedule.Time != settings.Time ||
				!schedule.UpdatedAt.Equal(at(0, 12, 20)) || !schedule.NextRunAt.Equal(wantNext) {
				t.Fatalf("completion no longer follows the existing schedule settings: receipt=%+v schedule=%+v", got, schedule)
			}
		})
	}
}
