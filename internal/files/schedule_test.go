package files_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// The set-up of the snapshot tests, and what a space's plan does by itself:
// when it takes a snapshot, which it keeps and what it says of a failure.

var (
	shanghai    = time.FixedZone("CST", 8*60*60)
	snapshotLog = slog.New(slog.DiscardHandler)
)

// switchableVolume stands in for the data volume guard; it can go offline.
type switchableVolume struct{ offline atomic.Bool }

func (v *switchableVolume) Check(context.Context, string, bool) error {
	if v.offline.Load() {
		return errors.New("data volume is offline")
	}
	return nil
}

// snapshotCredentials lets an administrator view a member's space.
type snapshotCredentials struct{ acceptingCredentials }

func (snapshotCredentials) GrantViewing(context.Context, accounts.ViewingRequest) error { return nil }
func (snapshotCredentials) RevokeViewing(context.Context, string) error                 { return nil }

type snapshotFixture struct {
	t             *testing.T
	accounts      *accounts.Service
	files         *files.Service
	catalogPath   string
	volumeRoot    string
	admin, member accounts.User
	private       accounts.Space // the administrator's
	memberPrivate accounts.Space
	shared        accounts.Space
	clock         *clocktest.Clock
	volume        *switchableVolume
	// backend replaces the development snapshot backend when set before open.
	backend files.SnapshotBackend
	// driver, when set before open, names the database/sql driver that the
	// catalog is opened through.
	driver string
	// onClock, when set, runs whenever the service reads the clock.
	onClock func()
	// onLookup, when set, runs before the scheduler finds a space, which it
	// then does not find if this fails.
	onLookup func(spaceID string) error
}

// at is a local time on 2026-10-12, a Monday, plus whole days.
func at(days, hour, minute int) time.Time {
	return time.Date(2026, 10, 12+days, hour, minute, 0, 0, shanghai)
}

func newSnapshotFixture(t *testing.T) *snapshotFixture {
	t.Helper()
	ctx := context.Background()
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatalf("open account store: %v", err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	accountService := accounts.NewService(accountStore, snapshotCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	admin, err := accountService.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatalf("setup administrator: %v", err)
	}
	member, err := accountService.CreateMember(ctx, admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatalf("create member: %v", err)
	}
	spaces, err := accountService.ListSpaces(ctx, admin)
	if err != nil {
		t.Fatalf("list spaces: %v", err)
	}
	memberSpaces, err := accountService.ListSpaces(ctx, member)
	if err != nil {
		t.Fatalf("list member spaces: %v", err)
	}
	return &snapshotFixture{
		t: t, accounts: accountService, admin: admin, member: member,
		private: findPrivateSpace(t, spaces), memberPrivate: findPrivateSpace(t, memberSpaces), shared: findSharedSpace(t, spaces),
		catalogPath: filepath.Join(t.TempDir(), "files.db"), volumeRoot: filepath.Join(t.TempDir(), "volume"),
		clock: clocktest.New(at(0, 10, 30)), volume: &switchableVolume{},
	}
}

// open opens the catalog; tests that prepare an older catalog call it later.
// Opening it again is a restart of the service.
func (f *snapshotFixture) open() *files.Service {
	f.t.Helper()
	driver := f.driver
	if driver == "" {
		driver = "sqlite3"
	}
	catalog, err := files.OpenSQLiteWithDriver(driver, f.catalogPath)
	if err != nil {
		f.t.Fatalf("open file catalog: %v", err)
	}
	f.t.Cleanup(func() { _ = catalog.Close() })
	f.files = files.NewLocalService(catalog, f.volumeRoot, f.accounts, files.Options{
		DisableCapacityReserve: true, VolumeGuard: f.volume, Location: shanghai, SnapshotBackend: f.backend,
		Now: func() time.Time {
			if f.onClock != nil {
				f.onClock()
			}
			return f.clock.Now().UTC()
		},
	})
	return f.files
}

func (f *snapshotFixture) upload(user accounts.User, space accounts.Space, parentID, name, contents string) files.Entry {
	f.t.Helper()
	entry, err := f.files.Upload(context.Background(), user, space.ID, parentID, name, bytes.NewBufferString(contents))
	if err != nil {
		f.t.Fatalf("upload %s: %v", name, err)
	}
	return entry
}

// owner is the user who manages the snapshots of a space.
func (f *snapshotFixture) owner(space accounts.Space) accounts.User {
	if space.ID == f.memberPrivate.ID {
		return f.member
	}
	return f.admin
}

func (f *snapshotFixture) takeSnapshot(space accounts.Space, name string) files.Snapshot {
	f.t.Helper()
	snapshot, err := f.files.CreateSnapshot(context.Background(), f.owner(space), space.ID, name)
	if err != nil {
		f.t.Fatalf("CreateSnapshot(%s) error = %v", name, err)
	}
	return snapshot
}

func (f *snapshotFixture) snapshots(space accounts.Space) []files.Snapshot {
	f.t.Helper()
	snapshots, err := f.files.ListSnapshots(context.Background(), f.owner(space), space.ID)
	if err != nil {
		f.t.Fatalf("ListSnapshots() error = %v", err)
	}
	return snapshots
}

// expectSnapshots fails unless a space lists the snapshots of these names,
// newest first.
func (f *snapshotFixture) expectSnapshots(space accounts.Space, names ...string) {
	f.t.Helper()
	var got []string
	for _, snapshot := range f.snapshots(space) {
		got = append(got, snapshot.Name)
	}
	if !slices.Equal(got, names) {
		f.t.Fatalf("snapshots = %q, want %q", got, names)
	}
}

func (f *snapshotFixture) schedule(user accounts.User, space accounts.Space) files.SnapshotSchedule {
	f.t.Helper()
	schedule, err := f.files.SnapshotSchedule(context.Background(), user, space.ID)
	if err != nil {
		f.t.Fatalf("SnapshotSchedule() error = %v", err)
	}
	return schedule
}

func (f *snapshotFixture) setSchedule(user accounts.User, space accounts.Space, settings files.SnapshotScheduleSettings) {
	f.t.Helper()
	if _, err := f.files.UpdateSnapshotSchedule(context.Background(), user, space.ID, settings); err != nil {
		f.t.Fatalf("UpdateSnapshotSchedule() error = %v", err)
	}
}

// expectRun fails unless the last run of a space's plan was this one and the
// next is expected at next.
func (f *snapshotFixture) expectRun(space accounts.Space, run files.ScheduleRun, next time.Time) {
	f.t.Helper()
	schedule := f.schedule(f.owner(space), space)
	run.At = run.At.UTC()
	if schedule.LastRun == nil || *schedule.LastRun != run || !schedule.NextRunAt.Equal(next) {
		f.t.Fatalf("last run = %+v, next at %v; want %+v, %v", schedule.LastRun, schedule.NextRunAt.In(shanghai), run, next)
	}
}

// scheduleSpaces does something before it finds a space for the scheduler.
type scheduleSpaces struct {
	files.SpaceLookup
	before func(spaceID string) error
}

func (s scheduleSpaces) Space(ctx context.Context, spaceID string) (accounts.Space, error) {
	if err := s.before(spaceID); err != nil {
		return accounts.Space{}, err
	}
	return s.SpaceLookup.Space(ctx, spaceID)
}

func (f *snapshotFixture) runDue() {
	f.t.Helper()
	var spaces files.SpaceLookup = f.accounts
	if f.onLookup != nil {
		spaces = scheduleSpaces{f.accounts, f.onLookup}
	}
	if err := f.files.RunDueSnapshots(context.Background(), spaces, snapshotLog); err != nil {
		f.t.Fatalf("RunDueSnapshots() error = %v", err)
	}
}

// runAt lets the scheduler look for due plans at each of these times.
func (f *snapshotFixture) runAt(times ...time.Time) {
	f.t.Helper()
	for _, now := range times {
		f.clock.Set(now)
		f.runDue()
	}
}

// snapshotCatalog opens the catalog beside the service.
func (f *snapshotFixture) snapshotCatalog() *sql.DB {
	f.t.Helper()
	db, err := sql.Open("sqlite3", f.catalogPath)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = db.Close() })
	return db
}

// events lists the activity log of a space's snapshots, oldest first.
func (f *snapshotFixture) events(space accounts.Space) []string {
	f.t.Helper()
	rows, err := f.snapshotCatalog().Query(`
SELECT actor_user_id, action, detail FROM audit_events WHERE action LIKE 'snapshot.%' AND space_id = ? ORDER BY rowid`, space.ID)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	names := map[string]string{f.admin.ID: "owner", f.member.ID: "alice", "system": "system"}
	var events []string
	for rows.Next() {
		var actor, action, detail string
		if err := rows.Scan(&actor, &action, &detail); err != nil {
			f.t.Fatal(err)
		}
		events = append(events, strings.TrimSpace(names[actor]+" "+strings.TrimPrefix(action, "snapshot.")+" "+detail))
	}
	if err := rows.Err(); err != nil {
		f.t.Fatal(err)
	}
	return events
}

// snapshotPlan is a plan, turned on, that keeps the newest snapshots.
func snapshotPlan(frequency files.ScheduleFrequency, clock string, weekday, keep int) files.SnapshotScheduleSettings {
	return files.SnapshotScheduleSettings{
		Enabled: true, Frequency: frequency, Time: clock, Weekday: weekday, Keep: keep, Retention: files.RetentionCount,
	}
}

// scheduledAt names the snapshot a plan took at that time.
func scheduledAt(taken time.Time) string { return "定时快照 " + taken.Format("2006-01-02 15:04") }

func TestAPlanTakesItsSnapshotAtTheNextTimeItNames(t *testing.T) {
	periods := map[files.ScheduleFrequency]time.Duration{
		files.FrequencyHourly: time.Hour, files.FrequencyDaily: 24 * time.Hour, files.FrequencyWeekly: 7 * 24 * time.Hour,
	}
	for _, tc := range []struct {
		name      string
		frequency files.ScheduleFrequency
		clock     string
		weekday   int
		next      time.Time // when saved on Monday at 10:30
	}{
		{"later this hour", files.FrequencyHourly, "00:45", 0, at(0, 10, 45)},
		{"next hour", files.FrequencyHourly, "00:15", 0, at(0, 11, 15)},
		{"not this very minute", files.FrequencyHourly, "00:30", 0, at(0, 11, 30)},
		{"later today", files.FrequencyDaily, "22:05", 0, at(0, 22, 5)},
		{"tomorrow", files.FrequencyDaily, "03:00", 0, at(1, 3, 0)},
		{"weekly, later today", files.FrequencyWeekly, "12:00", 1, at(0, 12, 0)},
		{"weekly, in a week", files.FrequencyWeekly, "08:00", 1, at(7, 8, 0)},
		{"weekly, on Friday", files.FrequencyWeekly, "08:00", 5, at(4, 8, 0)},
		{"weekly, on Sunday", files.FrequencyWeekly, "08:00", 0, at(6, 8, 0)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _ := newMemorySnapshotFixture(t)
			f.setSchedule(f.admin, f.private, snapshotPlan(tc.frequency, tc.clock, tc.weekday, 7))
			if next := f.schedule(f.admin, f.private).NextRunAt; !next.Equal(tc.next) {
				t.Fatalf("next run = %v, want %v", next.In(shanghai), tc.next)
			}
			f.runAt(tc.next.Add(-time.Minute))
			f.expectSnapshots(f.private)
			f.runAt(tc.next, tc.next.Add(time.Minute))
			f.expectSnapshots(f.private, scheduledAt(tc.next))
			f.expectRun(f.private, files.ScheduleRun{
				At: tc.next, Status: files.ScheduleRunSucceeded, SnapshotID: f.snapshots(f.private)[0].ID,
			}, tc.next.Add(periods[tc.frequency]))
		})
	}
}

func TestAPlanKeepsItsNewestSnapshotsAndNoneTakenOrKeptByHandGoes(t *testing.T) {
	f, backend := newMemorySnapshotFixture(t)
	f.takeSnapshot(f.private, "整理前")
	f.setSchedule(f.admin, f.private, snapshotPlan(files.FrequencyHourly, "00:15", 0, 2))
	f.runAt(at(0, 11, 16), at(0, 11, 40), at(0, 12, 15), at(0, 13, 15))
	f.expectSnapshots(f.private, scheduledAt(at(0, 13, 15)), scheduledAt(at(0, 12, 15)), "整理前")

	want := f.snapshots(f.private)[1]
	want.Origin = files.SnapshotOriginManual
	for range 2 {
		if kept, err := f.files.KeepSnapshot(t.Context(), f.admin, want.ID); err != nil || kept != want || f.snapshots(f.private)[1] != want {
			t.Fatalf("KeepSnapshot() = %+v, %v; want %+v", kept, err, want)
		}
	}
	f.runAt(at(0, 14, 15), at(0, 15, 15))
	f.expectSnapshots(f.private, scheduledAt(at(0, 15, 15)), scheduledAt(at(0, 14, 15)), scheduledAt(at(0, 12, 15)), "整理前")
	if left := backend.ids(); len(left) != 4 {
		t.Fatalf("snapshots on the volume = %v, want the four listed", left)
	}
	if events, want := f.events(f.private), []string{
		"owner created 整理前",
		"owner schedule_updated hourly 00:15 weekday=0 keep=2",
		"system created " + scheduledAt(at(0, 11, 16)),
		"system created " + scheduledAt(at(0, 12, 15)),
		"system created " + scheduledAt(at(0, 13, 15)),
		"system expired " + scheduledAt(at(0, 11, 16)),
		"owner kept " + scheduledAt(at(0, 12, 15)),
		"system created " + scheduledAt(at(0, 14, 15)),
		"system created " + scheduledAt(at(0, 15, 15)),
		"system expired " + scheduledAt(at(0, 13, 15)),
	}; !slices.Equal(events, want) {
		t.Fatalf("activity = %q, want %q", events, want)
	}
}

// Tiers keep the newest snapshot of each of the latest hours, days, ISO
// weeks and months, by the clock of the device.
func TestTieredRetentionKeepsTheNewestOfEachPeriod(t *testing.T) {
	for _, tc := range []struct {
		name  string
		plan  files.SnapshotScheduleSettings
		tiers files.RetentionTiers
		every time.Duration
		until time.Time
		want  []time.Time
	}{
		{"hourly", snapshotPlan(files.FrequencyHourly, "00:00", 0, 24), files.RetentionTiers{Hourly: 3, Daily: 2},
			time.Hour, at(1, 5, 0), []time.Time{at(1, 5, 0), at(1, 4, 0), at(1, 3, 0), at(0, 23, 0)}},
		// Until Saturday 2026-11-21.
		{"daily", snapshotPlan(files.FrequencyDaily, "03:00", 0, 14), files.RetentionTiers{Daily: 2, Weekly: 2, Monthly: 2},
			24 * time.Hour, at(40, 3, 0), []time.Time{at(40, 3, 0), at(39, 3, 0), at(34, 3, 0), at(19, 3, 0)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _ := newMemorySnapshotFixture(t)
			tc.plan.Retention, tc.plan.Tiers = files.RetentionTiered, tc.tiers
			f.setSchedule(f.admin, f.private, tc.plan)
			for now := f.schedule(f.admin, f.private).NextRunAt; !now.After(tc.until); now = now.Add(tc.every) {
				f.runAt(now)
			}
			var want []string
			for _, taken := range tc.want {
				want = append(want, scheduledAt(taken))
			}
			f.expectSnapshots(f.private, want...)
		})
	}
}

func TestAFailedRunSaysWhyAndIsRetriedAfterAQuarterOfAnHour(t *testing.T) {
	for code, breaks := range map[string]func(*snapshotFixture, *memorySnapshots){
		"volume_unavailable": func(f *snapshotFixture, _ *memorySnapshots) { f.volume.offline.Store(true) },
		"space_unavailable": func(f *snapshotFixture, _ *memorySnapshots) {
			f.onLookup = func(string) error { return accounts.ErrSpaceNotFound }
		},
		"snapshot_failed": func(_ *snapshotFixture, backend *memorySnapshots) {
			backend.listing = func() error { return errSnapshotCut }
		},
	} {
		t.Run(code, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			f.setSchedule(f.admin, f.shared, snapshotPlan(files.FrequencyDaily, "03:00", 0, 7))
			breaks(f, backend)
			f.runAt(at(1, 3, 0))
			failed := files.ScheduleRun{At: at(1, 3, 0), Status: files.ScheduleRunFailed, Error: code}
			f.expectRun(f.shared, failed, at(1, 3, 15))

			f.volume.offline.Store(false)
			f.onLookup, backend.listing = nil, nil
			f.runAt(at(1, 3, 14))
			f.expectRun(f.shared, failed, at(1, 3, 15))
			f.expectSnapshots(f.shared)
			f.runAt(at(1, 3, 15))
			f.expectSnapshots(f.shared, scheduledAt(at(1, 3, 15)))
			f.expectRun(f.shared, files.ScheduleRun{
				At: at(1, 3, 15), Status: files.ScheduleRunSucceeded, SnapshotID: f.snapshots(f.shared)[0].ID,
			}, at(2, 3, 0))
		})
	}
}

// A space nobody has set a plan for is still protected, from when the
// scheduler first sees it. A device that was off catches up once.
func TestSpacesWithoutAPlanGetTheDailyDefault(t *testing.T) {
	f, _ := newMemorySnapshotFixture(t)
	spaces := []accounts.Space{f.private, f.memberPrivate, f.shared}
	for _, space := range spaces {
		schedule := f.schedule(f.owner(space), space)
		if schedule.SnapshotScheduleSettings != snapshotPlan(files.FrequencyDaily, "03:00", 0, 14) || !schedule.NextRunAt.Equal(at(1, 3, 0)) {
			t.Fatalf("plan of %s = %+v, want a snapshot at 03:00 from tomorrow on", space.Name, schedule)
		}
	}
	f.runAt(at(0, 10, 31))
	f.expectSnapshots(f.private)
	f.runAt(at(1, 3, 1))
	for _, space := range spaces {
		f.expectSnapshots(space, scheduledAt(at(1, 3, 1)))
	}

	// Turned off, it stays off: the default does not come back.
	off := snapshotPlan(files.FrequencyDaily, "03:00", 0, 14)
	off.Enabled = false
	f.setSchedule(f.admin, f.shared, off)
	f.runAt(at(5, 9, 0), at(5, 9, 1))
	f.expectSnapshots(f.private, scheduledAt(at(5, 9, 0)), scheduledAt(at(1, 3, 1)))
	f.expectSnapshots(f.shared, scheduledAt(at(1, 3, 1)))
	if schedule := f.schedule(f.admin, f.shared); schedule.Enabled || !schedule.NextRunAt.IsZero() {
		t.Fatalf("plan that was turned off = %+v", schedule)
	}
}

func TestAPlanIsSavedOnlyWithinItsLimits(t *testing.T) {
	f, _ := newMemorySnapshotFixture(t)
	tiered := func(frequency files.ScheduleFrequency, tiers files.RetentionTiers) files.SnapshotScheduleSettings {
		settings := snapshotPlan(frequency, "03:00", 0, 14)
		settings.Retention, settings.Tiers = files.RetentionTiered, tiers
		return settings
	}
	// The activity log on the desktop reads these texts.
	accepted := []struct {
		settings files.SnapshotScheduleSettings
		event    string
	}{
		{snapshotPlan(files.FrequencyHourly, "00:00", 0, 1), "hourly 00:00 weekday=0 keep=1"},
		{snapshotPlan(files.FrequencyWeekly, "23:59", 6, 100), "weekly 23:59 weekday=6 keep=100"},
		{files.SnapshotScheduleSettings{Frequency: files.FrequencyDaily, Time: "03:00", Keep: 14, Retention: files.RetentionCount}, "disabled"},
		{tiered(files.FrequencyHourly, files.RetentionTiers{Hourly: 24, Daily: 14, Weekly: 8, Monthly: 54}),
			"hourly 03:00 weekday=0 tiered hourly=24 daily=14 weekly=8 monthly=54"},
		{tiered(files.FrequencyWeekly, files.RetentionTiers{Weekly: 1}), "weekly 03:00 weekday=0 tiered hourly=0 daily=0 weekly=1 monthly=0"},
		{tiered(files.FrequencyDaily, files.RetentionTiers{Daily: 7, Monthly: 2}), "daily 03:00 weekday=0 tiered hourly=0 daily=7 weekly=0 monthly=2"},
	}
	var events []string
	for minute, tc := range accepted {
		f.clock.Set(at(0, 11, minute))
		saved, err := f.files.UpdateSnapshotSchedule(t.Context(), f.admin, f.private.ID, tc.settings)
		if err != nil || saved.SnapshotScheduleSettings != tc.settings || !saved.UpdatedAt.Equal(at(0, 11, minute)) ||
			!reflect.DeepEqual(saved, f.schedule(f.admin, f.private)) {
			t.Fatalf("UpdateSnapshotSchedule(%+v) = %+v, %v", tc.settings, saved, err)
		}
		events = append(events, "owner schedule_updated "+tc.event)
	}
	before := f.schedule(f.admin, f.private)
	untiered := tiered(files.FrequencyDaily, files.RetentionTiers{Daily: 7})
	untiered.Retention = files.RetentionCount
	unknown := snapshotPlan(files.FrequencyDaily, "03:00", 0, 14)
	unknown.Retention = "forever"
	for name, settings := range map[string]files.SnapshotScheduleSettings{
		"unknown frequency":     snapshotPlan("monthly", "03:00", 0, 14),
		"no such time":          snapshotPlan(files.FrequencyDaily, "24:00", 0, 14),
		"time without its zero": snapshotPlan(files.FrequencyDaily, "3:00", 0, 14),
		"weekday before Sunday": snapshotPlan(files.FrequencyWeekly, "03:00", -1, 14),
		"weekday past Saturday": snapshotPlan(files.FrequencyWeekly, "03:00", 7, 14),
		"keeps none":            snapshotPlan(files.FrequencyDaily, "03:00", 0, 0),
		"keeps more than 100":   snapshotPlan(files.FrequencyDaily, "03:00", 0, 101),
		"unknown retention":     unknown,
		"tiers without tiering": untiered,
		"tiers keep none":       tiered(files.FrequencyDaily, files.RetentionTiers{}),
		"tiers keep over 100":   tiered(files.FrequencyDaily, files.RetentionTiers{Daily: 60, Monthly: 41}),
		"negative tier":         tiered(files.FrequencyDaily, files.RetentionTiers{Daily: 7, Weekly: -1}),
		"hours of a daily plan": tiered(files.FrequencyDaily, files.RetentionTiers{Hourly: 24, Daily: 7}),
		"days of a weekly plan": tiered(files.FrequencyWeekly, files.RetentionTiers{Daily: 7, Weekly: 4}),
	} {
		if _, err := f.files.UpdateSnapshotSchedule(t.Context(), f.admin, f.private.ID, settings); !errors.Is(err, files.ErrInvalidSchedule) {
			t.Errorf("%s: error = %v, want ErrInvalidSchedule", name, err)
		}
	}
	if after := f.schedule(f.admin, f.private); !reflect.DeepEqual(after, before) {
		t.Errorf("plan after the refusals = %+v, want %+v", after, before)
	}
	if got := f.events(f.private); !slices.Equal(got, events) {
		t.Errorf("activity = %q, want %q", got, events)
	}

	// Clients that know nothing of retention keep the newest snapshots.
	settings := snapshotPlan(files.FrequencyDaily, "03:00", 0, 14)
	settings.Retention = ""
	f.setSchedule(f.admin, f.private, settings)
	if saved := f.schedule(f.admin, f.private); saved.Retention != files.RetentionCount {
		t.Errorf("plan saved without a retention = %+v", saved)
	}
}

// The scheduler clears what a crash left as soon as the data volume is there
// and every hour after that, and looks for due plans every minute.
func TestTheSchedulerLooksEveryMinuteAndSweepsEveryHour(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, backend := newMemorySnapshotFixture(t)
		f.setSchedule(f.admin, f.private, snapshotPlan(files.FrequencyHourly, "00:31", 0, 2))
		unfinished := f.leaveUnfinished(backend)
		f.volume.offline.Store(true)
		ctx, stop := context.WithCancel(t.Context())
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			f.files.RunSnapshotSchedules(ctx, f.accounts, snapshotLog)
		}()
		pass := func(minutes int) {
			for range minutes {
				f.clock.Advance(time.Minute)
				time.Sleep(time.Minute)
				synctest.Wait()
			}
		}
		synctest.Wait()
		if !backend.exists(unfinished) {
			t.Fatal("a sweep without the data volume removed a snapshot")
		}
		f.volume.offline.Store(false)
		pass(1)
		if backend.exists(unfinished) {
			t.Fatal("no sweep once the data volume was there")
		}
		f.expectSnapshots(f.private, scheduledAt(at(0, 10, 31)))
		unfinished = f.leaveUnfinished(backend)
		pass(59)
		if !backend.exists(unfinished) {
			t.Fatal("swept again within the hour")
		}
		pass(1)
		if backend.exists(unfinished) {
			t.Fatal("no sweep after an hour")
		}
		f.expectSnapshots(f.private, scheduledAt(at(0, 11, 31)), scheduledAt(at(0, 10, 31)))
		stop()
		<-stopped
	})
}
