package storage_test

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/storage"
)

func TestAdministratorCanPlanConfirmAndExecuteDataVolumeCreation(t *testing.T) {
	now := time.Date(2026, time.October, 7, 9, 0, 0, 0, time.UTC)
	executor := &recordingExecutor{}
	service := newService(t, fake.NewHealthy(), executor, storage.Options{
		Now:   func() time.Time { return now },
		NewID: func() string { return "plan-01" },
	})

	plan, err := service.PlanVolume(context.Background(), storageAdministrator, []string{"disk:fake-data-01"}, "")
	if err != nil {
		t.Fatalf("PlanVolume() error = %v", err)
	}
	if got, want := plan.State, storage.PlanStatePlanned; got != want {
		t.Fatalf("plan state = %q, want %q", got, want)
	}
	if got, want := plan.ConfirmationPhrase, "ERASE data-01"; got != want {
		t.Fatalf("confirmation phrase = %q, want %q", got, want)
	}
	if got, want := plan.ExpiresAt, now.Add(10*time.Minute); !got.Equal(want) {
		t.Fatalf("expiry = %v, want %v", got, want)
	}
	if len(plan.Actions) == 0 {
		t.Fatal("plan has no explicit actions")
	}

	confirmed, err := service.ConfirmPlan(context.Background(), storageAdministrator, plan.ID, plan.ConfirmationPhrase)
	if err != nil {
		t.Fatalf("ConfirmPlan() error = %v", err)
	}
	if got, want := confirmed.State, storage.PlanStateConfirmed; got != want {
		t.Fatalf("confirmed state = %q, want %q", got, want)
	}

	completed, err := service.ExecutePlan(context.Background(), storageAdministrator, plan.ID)
	if err != nil {
		t.Fatalf("ExecutePlan() error = %v", err)
	}
	if got, want := completed.State, storage.PlanStateSucceeded; got != want {
		t.Fatalf("completed state = %q, want %q", got, want)
	}
	if got, want := executor.executedDiskID, "disk:fake-data-01"; got != want {
		t.Fatalf("executed disk = %q, want %q", got, want)
	}
	// The fake host never mounts the volume, so nothing can join it.
	if _, err := service.PlanVolume(context.Background(), storageAdministrator, []string{"disk:fake-data-01"}, storage.LayoutMirror); !errors.Is(err, storage.ErrVolumeUnavailable) {
		t.Fatalf("plan for an offline volume error = %v, want ErrVolumeUnavailable", err)
	}
}

func TestPlanForBlankDiskSerializesEmptySignaturesArray(t *testing.T) {
	service := newService(t, fake.NewHealthy(), &recordingExecutor{}, storage.Options{
		Now:   func() time.Time { return time.Date(2026, time.October, 7, 9, 0, 0, 0, time.UTC) },
		NewID: func() string { return "plan-blank-disk" },
	})

	plan, err := service.PlanVolume(context.Background(), storageAdministrator, []string{"disk:fake-data-01"}, "")
	if err != nil {
		t.Fatalf("PlanVolume() error = %v", err)
	}
	if plan.Disks[0].Signatures == nil {
		t.Fatal("blank-disk signatures = nil, want an empty array")
	}
	payload, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"signatures":[]`) {
		t.Fatalf("plan JSON = %s, want signatures array", payload)
	}
}

func TestExecutionPlanSurvivesServiceRestart(t *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(t.TempDir(), "storage.db")
	store, err := storage.OpenSQLite(databasePath)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, time.October, 7, 10, 0, 0, 0, time.UTC)
	service, err := storage.OpenService(fake.NewHealthy(), &recordingExecutor{}, storage.Options{
		Now: func() time.Time { return now }, NewID: func() string { return "plan-persisted" }, Store: store,
	})
	if err != nil {
		t.Fatal(err)
	}
	plan, err := service.PlanVolume(ctx, storageAdministrator, []string{"disk:fake-data-01"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ConfirmPlan(ctx, storageAdministrator, plan.ID, plan.ConfirmationPhrase); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	reopenedStore, err := storage.OpenSQLite(databasePath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopenedStore.Close() })
	executor := &recordingExecutor{}
	restarted, err := storage.OpenService(fake.NewHealthy(), executor, storage.Options{Now: func() time.Time { return now }, Store: reopenedStore})
	if err != nil {
		t.Fatal(err)
	}
	completed, err := restarted.ExecutePlan(ctx, storageAdministrator, plan.ID)
	if err != nil {
		t.Fatalf("ExecutePlan() after restart error = %v", err)
	}
	if completed.State != storage.PlanStateSucceeded || executor.executedDiskID != "disk:fake-data-01" {
		t.Fatalf("completed = %#v, executed disk = %q", completed, executor.executedDiskID)
	}
	volumes, err := restarted.ListVolumes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(volumes) != 1 || volumes[0].ID != "volume:data" {
		t.Fatalf("volumes = %#v", volumes)
	}
	audit, err := restarted.Activity(ctx, activity.Query{Limit: activity.MaxLimit})
	if err != nil {
		t.Fatal(err)
	}
	// The activity log names the administrator for the steps they took, so it
	// says who erased the disks, and the system for the outcome.
	actors := map[string]string{}
	for _, event := range audit {
		actors[event.Action] = event.ActorUserID
	}
	want := map[string]string{
		"storage.plan.planned":   storageAdministrator.ID,
		"storage.plan.confirmed": storageAdministrator.ID,
		"storage.plan.running":   storageAdministrator.ID,
		"storage.plan.succeeded": activity.SystemActor,
	}
	for action, actor := range want {
		if actors[action] != actor {
			t.Fatalf("storage audit actors = %#v, want %s by %q", actors, action, actor)
		}
	}
}

func TestListVolumesRefreshesFilesystemUsageFromHostState(t *testing.T) {
	ctx := context.Background()
	state, err := fake.NewHealthy().Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	reader := &stateReader{state: state}
	service := newService(t, reader, &recordingExecutor{}, storage.Options{NewID: func() string { return "plan-usage" }})
	plan, err := service.PlanVolume(ctx, storageAdministrator, []string{"disk:fake-data-01"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ConfirmPlan(ctx, storageAdministrator, plan.ID, plan.ConfirmationPhrase); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ExecutePlan(ctx, storageAdministrator, plan.ID); err != nil {
		t.Fatal(err)
	}
	total, available := uint64(500_107_862_016), uint64(482_000_000_000)
	for index := range reader.state.Disks {
		if reader.state.Disks[index].ID.String() == "disk:fake-data-01" {
			reader.state.Disks[index].Role = hoststate.DiskRoleData
			reader.state.Disks[index].FilesystemCapacityBytes = &total
			reader.state.Disks[index].FilesystemAvailableBytes = &available
		}
	}

	volumes, err := service.ListVolumes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(volumes) != 1 || volumes[0].CapacityBytes != total || volumes[0].AvailableBytes == nil || *volumes[0].AvailableBytes != available {
		t.Fatalf("volumes = %#v, want live filesystem usage", volumes)
	}
}

// The file service checks the mounted volume against this UUID before every
// request; a Host Agent read there made each one wait for the disks.
func TestDataVolumeFilesystemUUIDNeedsNoHostRead(t *testing.T) {
	ctx := context.Background()
	state, err := fake.NewHealthy().Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	reader := &stateReader{state: state}
	service := newService(t, reader, &recordingExecutor{}, storage.Options{NewID: func() string { return "plan-uuid" }})
	if got := service.DataVolumeFilesystemUUID(); got != "" {
		t.Fatalf("UUID before any volume = %q, want empty", got)
	}
	plan, err := service.PlanVolume(ctx, storageAdministrator, []string{"disk:fake-data-01"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ConfirmPlan(ctx, storageAdministrator, plan.ID, plan.ConfirmationPhrase); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ExecutePlan(ctx, storageAdministrator, plan.ID); err != nil {
		t.Fatal(err)
	}
	reader.reads = 0
	reader.failing = true

	if got, want := service.DataVolumeFilesystemUUID(), "0f6e1c2a-data"; got != want {
		t.Fatalf("UUID = %q, want %q", got, want)
	}
	if reader.reads != 0 {
		t.Fatalf("host reads = %d, want none", reader.reads)
	}
}

// Two created volumes cannot come from plans made here; should the records
// hold them anyway, neither is the one to check the mounted volume against.
func TestTwoRecordedVolumesGiveNoFilesystemUUID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "storage.db")
	store := openStore(t, path)
	records, err := sqlitedb.Open(path, sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = records.Close() })
	for i, want := range []string{"first-uuid", ""} {
		plan := storage.ExecutionPlan{ID: "plan-" + strconv.Itoa(i), Kind: storage.PlanKindCreateVolume, Layout: storage.LayoutSingle, State: storage.PlanStateSucceeded,
			Volume: &storage.Volume{ID: "volume:" + strconv.Itoa(i), FilesystemUUID: []string{"first-uuid", "second-uuid"}[i]}}
		document, err := json.Marshal(plan)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := records.ExecContext(t.Context(), "INSERT INTO storage_plans(id,document_json,updated_at) VALUES(?,?,?)",
			plan.ID, string(document), "2026-12-10T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
		service := newService(t, fake.NewHealthy(), &recordingExecutor{}, storage.Options{Store: store})
		if got := service.DataVolumeFilesystemUUID(); got != want {
			t.Fatalf("UUID with %d recorded volumes = %q, want %q", i+1, got, want)
		}
		service.Close()
	}
}

type recordingExecutor struct {
	executedDiskID string
	created        storage.CreateVolumeRequest
	added          []storage.AddDisksRequest
	replaced       []storage.ReplaceDiskRequest
	// remaining are the disks a replacement reports the volume has.
	remaining []string
	continued int
}

type stateReader struct {
	state   hoststate.State
	reads   int
	failing bool
}

func TestUnusableDiskObservationsCannotBePlanned(t *testing.T) {
	reader := fake.NewWithUnusableDisks()
	state, err := reader.Read(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	service := newService(t, reader, &recordingExecutor{}, storage.Options{})
	for _, disk := range state.Disks {
		if len(disk.ObservationIssues) == 0 {
			continue
		}
		if _, err := service.PlanVolume(t.Context(), storageAdministrator, []string{disk.ID.String()}, ""); !errors.Is(err, storage.ErrDiskNotEligible) {
			t.Fatalf("plan for %s = %v, want ErrDiskNotEligible", disk.ID, err)
		}
	}
	if _, err := service.PlanVolume(t.Context(), storageAdministrator, []string{"disk:fake-data-01"}, ""); err != nil {
		t.Fatalf("unusable devices blocked healthy disk plan: %v", err)
	}
}

// Erasing a disk starts with this refusal. Each case makes the disk a plan
// takes unfit in one way only, so that losing one condition fails here, also
// where another condition holds for the same disk in real life.
func TestEachReasonAloneKeepsADiskOutOfAPlan(t *testing.T) {
	const diskID = "disk:fake-data-01"
	plan := func(t *testing.T, change func(*hoststate.Disk)) error {
		t.Helper()
		state, err := fake.NewHealthy().Read(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for i := range state.Disks {
			if state.Disks[i].ID.String() == diskID {
				change(&state.Disks[i])
				found = true
			}
		}
		if !found {
			t.Fatalf("the healthy host has no %s", diskID)
		}
		service := newService(t, &stateReader{state: state}, &recordingExecutor{}, storage.Options{})
		_, err = service.PlanVolume(t.Context(), storageAdministrator, []string{diskID}, "")
		return err
	}
	if err := plan(t, func(*hoststate.Disk) {}); err != nil {
		t.Fatalf("the disk as it is cannot be planned, so the cases below show nothing: %v", err)
	}
	for name, change := range map[string]func(*hoststate.Disk){
		"its observation has an issue": func(d *hoststate.Disk) {
			d.ObservationIssues = []hoststate.DiskObservationIssue{hoststate.DiskReadOnly}
		},
		"no capacity":                func(d *hoststate.Disk) { d.CapacityBytes = 0 },
		"no model":                   func(d *hoststate.Disk) { d.Model = " " },
		"the system disk":            func(d *hoststate.Disk) { d.Role = hoststate.DiskRoleSystem },
		"attached by USB":            func(d *hoststate.Disk) { d.Transport = hoststate.TransportUSB },
		"attached in an unknown way": func(d *hoststate.Disk) { d.Transport = hoststate.TransportUnknown },
		"removable":                  func(d *hoststate.Disk) { d.Removable = true },
		"in use":                     func(d *hoststate.Disk) { d.InUse = true },
	} {
		t.Run(name, func(t *testing.T) {
			if err := plan(t, change); !errors.Is(err, storage.ErrDiskNotEligible) {
				t.Fatalf("PlanVolume() = %v, want ErrDiskNotEligible", err)
			}
		})
	}
	// A disk of a data volume says that the host has one, which refuses
	// every plan to create another.
	if err := plan(t, func(d *hoststate.Disk) { d.Role = hoststate.DiskRoleData }); !errors.Is(err, storage.ErrVolumeExists) {
		t.Errorf("a disk of a data volume: PlanVolume() = %v, want ErrVolumeExists", err)
	}
}

func (r *stateReader) Read(ctx context.Context) (hoststate.State, error) {
	r.reads++
	if err := ctx.Err(); err != nil {
		return hoststate.State{}, err
	}
	if r.failing {
		return hoststate.State{}, errors.New("host agent timed out")
	}
	return r.state, nil
}

// recordingExecutor finishes every operation at once.
func (e *recordingExecutor) StartCreateVolume(_ context.Context, request storage.CreateVolumeRequest) (storage.VolumeOperation, error) {
	e.executedDiskID = request.Disks[0].DiskID
	e.created = request
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationSucceeded, Volume: &storage.Volume{
		ID: "volume:data", DiskIDs: []string{request.Disks[0].DiskID}, FilesystemUUID: "0f6e1c2a-data", State: storage.VolumeStateAvailable,
	}}, nil
}

func (e *recordingExecutor) StartAddDisks(_ context.Context, request storage.AddDisksRequest) (storage.VolumeOperation, error) {
	e.added = append(e.added, request)
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationSucceeded, Volume: &storage.Volume{
		FilesystemUUID: request.FilesystemUUID, State: storage.VolumeStateAvailable,
	}}, nil
}

func (e *recordingExecutor) StartReplaceDisk(_ context.Context, request storage.ReplaceDiskRequest) (storage.VolumeOperation, error) {
	e.replaced = append(e.replaced, request)
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationSucceeded, Volume: &storage.Volume{
		FilesystemUUID: request.FilesystemUUID, Layout: storage.LayoutMirror, State: storage.VolumeStateAvailable,
		DiskIDs: e.remaining,
	}}, nil
}

func (e *recordingExecutor) VolumeOperation(context.Context, string) (storage.VolumeOperation, error) {
	return storage.VolumeOperation{}, storage.ErrOperationNotFound
}

func (e *recordingExecutor) ContinueConversion(context.Context) error {
	e.continued++
	return nil
}

// newService is a service that keeps its plans in memory only.
func newService(t *testing.T, reader hoststate.Reader, executor storage.VolumeExecutor, options storage.Options) *storage.Service {
	t.Helper()
	service, err := storage.OpenService(reader, executor, options)
	if err != nil {
		t.Fatal(err)
	}
	return service
}
