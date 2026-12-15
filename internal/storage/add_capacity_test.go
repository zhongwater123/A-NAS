package storage_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/storage"
	"github.com/zhongwater123/A-NAS/internal/storageapi"
)

const addDiskCurrent = "disk:fake-data-01"
const addDiskSpare = "disk:fake-data-02"

func capacityReader(t *testing.T) *stateReader {
	t.Helper()
	reader := spareDiskReader(t)
	reader.state.Disks[0].CapacityBytes = 1_000 * gb
	return reader
}

func observeAddCapacity(reader *stateReader, clock *clocktest.Clock, used uint64) {
	mountVolume(reader, []string{addDiskCurrent}, used, nil, nil)
	reader.state.ObservedAt = clock.Now()
}

func confirmedMirrorAddition(t *testing.T, service *storage.Service, reader *stateReader, clock *clocktest.Clock) storage.ExecutionPlan {
	t.Helper()
	createSingleVolume(t, service)
	clock.Advance(time.Second)
	observeAddCapacity(reader, clock, 480*gb)
	plan := confirmedPlan(t, service, addDiskSpare)
	if plan.Kind != storage.PlanKindAddDisks || plan.Layout != storage.LayoutMirror || plan.CapacityAfterBytes != 512*gb {
		t.Fatalf("plan = %+v, want confirmed addition switching to a 512 GB mirror", plan)
	}
	return plan
}

func TestConfirmedAddDiskRechecksCapacityBeforeStarting(t *testing.T) {
	clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
	reader, host := capacityReader(t), &recordingExecutor{}
	store := openStore(t, filepath.Join(t.TempDir(), "storage.db"))
	service := newService(t, reader, host, storage.Options{Now: clock.Now, Store: store})
	t.Cleanup(service.Close)
	plan := confirmedMirrorAddition(t, service, reader, clock)

	// The 5% reserve is 25.6 GB. At planning, 480 GB fits; later 492 GB
	// does not, although 492 GB alone still fits in the raw 512 GB.
	observeAddCapacity(reader, clock, 492*gb)
	for click := range 2 {
		got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
		if !errors.Is(err, storage.ErrLayoutTooSmall) || got.State != storage.PlanStateConfirmed ||
			got.Step != "" || got.Failure != "" || !got.ExpiresAt.Equal(plan.ExpiresAt) || len(host.added) != 0 {
			t.Errorf("click %d: error=%v, state=%q, step=%q, failure=%q, same deadline=%t, host starts=%d; want layout_too_small, still confirmed, zero starts",
				click+1, err, got.State, got.Step, got.Failure, got.ExpiresAt.Equal(plan.ExpiresAt), len(host.added))
		}
	}
	assertStaleCapacityExecuteResponse(t, service, plan.ID)
	if len(host.added) != 0 {
		t.Errorf("HTTP refusal added a host start: %d", len(host.added))
	}
	events, err := service.Activity(t.Context(), activity.Query{Limit: 30})
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.ResourceID == plan.ID && (event.Action == "storage.plan.running" || event.Action == "storage.plan.needs_attention") {
			t.Errorf("preflight wrote durable %s for an unstarted plan", event.Action)
		}
	}

	service.Close()
	reopened := newService(t, reader, host, storage.Options{Now: clock.Now, Store: store})
	t.Cleanup(reopened.Close)
	again, err := reopened.GetPlan(plan.ID)
	if err != nil || again.State != storage.PlanStateConfirmed || !again.ExpiresAt.Equal(plan.ExpiresAt) {
		t.Errorf("stored plan = %+v, %v; want the same confirmation and expiry", again, err)
	}
	clock.Set(plan.ExpiresAt)
	expired, err := reopened.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
	if !errors.Is(err, storage.ErrPlanExpired) || expired.State != storage.PlanStateExpired || len(host.added) != 0 {
		t.Errorf("at original expiry: error=%v, state=%q, host starts=%d; want expired with no starts", err, expired.State, len(host.added))
	}
}

func assertStaleCapacityExecuteResponse(t *testing.T, service *storage.Service, id string) {
	t.Helper()
	for _, route := range storageapi.New(service, slog.Default()).Routes() {
		if route.Pattern != "/api/v1/storage/plans/{planID}/execute" {
			continue
		}
		request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/storage/plans/"+id+"/execute", nil)
		request.Header.Set("X-CSRF-Token", "synthetic")
		request.SetPathValue("planID", id)
		reply := httptest.NewRecorder()
		route.Handler(reply, request, accounts.Session{User: storageAdministrator})
		var result httpjson.Error
		err := json.Unmarshal(reply.Body.Bytes(), &result)
		if reply.Code != http.StatusUnprocessableEntity || err != nil || result.Error.Code != "layout_too_small" {
			t.Errorf("execute response = %d %s, decode=%v; want 422 layout_too_small", reply.Code, reply.Body.Bytes(), err)
			return
		}
		openapitest.Check(t, request, reply)
		return
	}
	t.Fatal("execute route not found")
}

func TestConfirmedAddDiskKeepsKnownFitAndUnknownUsagePolicy(t *testing.T) {
	for _, mode := range []string{"fits_at_reserve_boundary", "usage_unknown", "observation_too_old", "member_set_changed", "usage_not_from_member"} {
		t.Run(mode, func(t *testing.T) {
			clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
			reader, host := capacityReader(t), &recordingExecutor{}
			service := newService(t, reader, host, storage.Options{Now: clock.Now})
			t.Cleanup(service.Close)
			plan := confirmedMirrorAddition(t, service, reader, clock)
			switch mode {
			case "fits_at_reserve_boundary":
				observeAddCapacity(reader, clock, 486_400_000_000)
			case "usage_unknown":
				reader.state.Disks[0].FilesystemAvailableBytes = nil
				reader.state.Disks[0].FilesystemCapacityBytes = nil
			case "observation_too_old":
				observeAddCapacity(reader, clock, 492*gb)
				clock.Advance(time.Minute)
			case "member_set_changed":
				observeAddCapacity(reader, clock, 492*gb)
				// A known number for different membership is not evidence
				// about the confirmed plan's capacity.
				reader.state.DataVolume.DiskIDs = append(reader.state.DataVolume.DiskIDs, reader.state.Disks[len(reader.state.Disks)-1].ID)
			case "usage_not_from_member":
				observeAddCapacity(reader, clock, 492*gb)
				for i := range reader.state.Disks {
					disk := &reader.state.Disks[i]
					if disk.ID.String() == "disk:fake-data-03" {
						disk.Role = hoststate.DiskRoleData
						disk.FilesystemCapacityBytes = reader.state.Disks[0].FilesystemCapacityBytes
						disk.FilesystemAvailableBytes = reader.state.Disks[0].FilesystemAvailableBytes
					}
				}
				reader.state.Disks[0].FilesystemCapacityBytes, reader.state.Disks[0].FilesystemAvailableBytes = nil, nil
			}
			got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
			if err != nil || got.State != storage.PlanStateSucceeded || len(host.added) != 1 || host.added[0].PlanID != plan.ID {
				t.Fatalf("ExecutePlan() = %+v, %v, starts=%+v; want the original start policy", got, err, host.added)
			}
		})
	}
}

// The existing Host-side UUID rejection must not be masked by a false
// capacity refusal when the mounted volume is not the one we recorded.
func TestConfirmedAddDiskDoesNotUseAnotherVolumesUsage(t *testing.T) {
	clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
	reader := capacityReader(t)
	host := &foreignMountCapacityHost{}
	service := newService(t, reader, host, storage.Options{Now: clock.Now})
	t.Cleanup(service.Close)
	plan := confirmedMirrorAddition(t, service, reader, clock)
	observeAddCapacity(reader, clock, 492*gb)
	reader.state.DataVolume.FilesystemUUID = "unrelated-synthetic-volume"
	host.mountedUUID = reader.state.DataVolume.FilesystemUUID
	got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
	if !errors.Is(err, storage.ErrOperationAttention) || got.State != storage.PlanStateNeedsAttention ||
		!strings.Contains(got.Failure, storage.ErrVolumeChanged.Error()) || host.attempts != 1 || len(host.added) != 0 {
		t.Fatalf("foreign mount = %+v, %v, host attempts=%d; want existing UUID rejection without a successful start", got, err, host.attempts)
	}
}

type foreignMountCapacityHost struct {
	recordingExecutor
	mountedUUID string
	attempts    int
}

func (h *foreignMountCapacityHost) StartAddDisks(ctx context.Context, request storage.AddDisksRequest) (storage.VolumeOperation, error) {
	h.attempts++
	if request.FilesystemUUID != h.mountedUUID {
		return storage.VolumeOperation{}, storage.ErrVolumeChanged
	}
	return h.recordingExecutor.StartAddDisks(ctx, request)
}

func TestAddDiskCapacityDoesNotReplaceFirstRunChecks(t *testing.T) {
	for _, change := range []string{"disk", "balance", "unavailable_read"} {
		t.Run(change, func(t *testing.T) {
			clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
			reader, host := capacityReader(t), &recordingExecutor{}
			service := newService(t, reader, host, storage.Options{Now: clock.Now})
			t.Cleanup(service.Close)
			plan := confirmedMirrorAddition(t, service, reader, clock)
			observeAddCapacity(reader, clock, 492*gb)
			want := storage.ErrVolumeBusy
			switch change {
			case "disk":
				want = storage.ErrDiskChanged
				for i := range reader.state.Disks {
					if reader.state.Disks[i].ID.String() == addDiskSpare {
						reader.state.Disks[i].Model = "different synthetic disk"
					}
				}
			case "balance":
				reader.state.DataVolume.Operation = hoststate.VolumeOperationBalance
			default:
				want = errors.New("host agent timed out")
				reader.failing = true
			}
			got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
			if !errors.Is(err, storage.ErrOperationAttention) || got.State != storage.PlanStateNeedsAttention ||
				!strings.Contains(got.Failure, want.Error()) || len(host.added) != 0 {
				t.Fatalf("ExecutePlan() = %+v, %v, starts=%d; want preserved preflight failure %v", got, err, len(host.added), want)
			}
		})
	}
}

// Use the existing synchronous create fixture and the existing fake journal
// for additions, including a normal transport error after an accepted start.
type capacityJournal struct {
	recordingExecutor
	host          *hostOperations
	loseStart     bool
	lookupBlocked atomic.Bool
}

func (j *capacityJournal) StartAddDisks(ctx context.Context, request storage.AddDisksRequest) (storage.VolumeOperation, error) {
	operation, err := j.host.StartAddDisks(ctx, request)
	if j.loseStart {
		return storage.VolumeOperation{}, errors.New("synthetic start acknowledgement lost")
	}
	return operation, err
}

func (j *capacityJournal) VolumeOperation(ctx context.Context, id string) (storage.VolumeOperation, error) {
	if j.lookupBlocked.Load() {
		return storage.VolumeOperation{}, errors.New("synthetic journal temporarily unavailable")
	}
	return j.host.VolumeOperation(ctx, id)
}

func TestAddDiskCapacityDoesNotRegateAcceptedOperations(t *testing.T) {
	for _, lostReply := range []bool{false, true} {
		name := "running"
		if lostReply {
			name = "unknown_receipt_across_restart"
		}
		t.Run(name, func(t *testing.T) {
			clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
			reader := capacityReader(t)
			journal := &capacityJournal{host: newHostOperations(), loseStart: lostReply}
			journal.lookupBlocked.Store(lostReply)
			options := storage.Options{
				Now: clock.Now, PollInterval: time.Millisecond,
				Store: openStore(t, filepath.Join(t.TempDir(), "storage.db")),
			}
			service := newService(t, reader, journal, options)
			t.Cleanup(service.Close)
			plan := confirmedMirrorAddition(t, service, reader, clock)
			got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
			if err != nil || got.State != storage.PlanStateRunning {
				t.Fatalf("first attempt = %+v, %v; want running", got, err)
			}
			observeAddCapacity(reader, clock, 492*gb)
			if lostReply {
				service.Close()
				service = newService(t, reader, journal, options)
				t.Cleanup(service.Close)
			}
			got, err = service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
			if err != nil || got.State != storage.PlanStateRunning || !slices.Equal(journal.host.started(), []string{plan.ID}) {
				t.Fatalf("pending repeat = %+v, %v, starts=%v; want no new start", got, err, journal.host.started())
			}
			journal.host.set(plan.ID, storage.VolumeOperation{State: storage.OperationSucceeded})
			journal.lookupBlocked.Store(false)
			waitForPlan(t, service, plan.ID, func(p storage.ExecutionPlan) bool { return p.State == storage.PlanStateSucceeded })
			got, err = service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
			if err != nil || got.State != storage.PlanStateSucceeded || !slices.Equal(journal.host.started(), []string{plan.ID}) {
				t.Fatalf("completed repeat = %+v, %v, starts=%v; want original success and no new start", got, err, journal.host.started())
			}
		})
	}
}

func TestAddDiskCapacityDoesNotRegateAnExplicitInterruptedRetry(t *testing.T) {
	clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
	reader := capacityReader(t)
	journal := &capacityJournal{host: newHostOperations()}
	service := newService(t, reader, journal, storage.Options{Now: clock.Now, PollInterval: time.Millisecond})
	t.Cleanup(service.Close)
	plan := confirmedMirrorAddition(t, service, reader, clock)
	got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
	if err != nil || got.State != storage.PlanStateRunning {
		t.Fatalf("initial execution = %+v, %v", got, err)
	}
	journal.host.set(plan.ID, storage.VolumeOperation{State: storage.OperationInterrupted, Step: storage.StepAddDevices})
	waitForPlan(t, service, plan.ID, func(p storage.ExecutionPlan) bool { return p.State == storage.PlanStateNeedsAttention })
	observeAddCapacity(reader, clock, 492*gb)
	got, err = service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
	if err != nil || got.State != storage.PlanStateRunning || !slices.Equal(journal.host.started(), []string{plan.ID, plan.ID}) {
		t.Fatalf("explicit interrupted retry = %+v, %v, starts=%v; want the existing Host retry", got, err, journal.host.started())
	}
}

type pauseCapacityRead struct {
	hoststate.Reader
	next    atomic.Bool
	reached chan struct{}
	release chan struct{}
}

func (r *pauseCapacityRead) Read(ctx context.Context) (hoststate.State, error) {
	state, err := r.Reader.Read(ctx)
	if r.next.Swap(false) {
		close(r.reached)
		select {
		case <-r.release:
		case <-ctx.Done():
			return hoststate.State{}, ctx.Err()
		}
	}
	return state, err
}

func TestConcurrentConfirmedAddDiskOnlyStartsWhenStillCurrent(t *testing.T) {
	for _, action := range []string{"duplicate_click", "cancel", "expire"} {
		t.Run(action, func(t *testing.T) {
			clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
			reader := capacityReader(t)
			paused := &pauseCapacityRead{Reader: reader, reached: make(chan struct{}), release: make(chan struct{})}
			release := sync.OnceFunc(func() { close(paused.release) })
			journal := &capacityJournal{host: newHostOperations()}
			service := newService(t, paused, journal, storage.Options{Now: clock.Now, PollInterval: time.Millisecond})
			t.Cleanup(service.Close)
			t.Cleanup(release)
			plan := confirmedMirrorAddition(t, service, reader, clock)
			paused.next.Store(true)
			first := make(chan error, 1)
			execute := func(done chan<- error) {
				_, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
				done <- err
			}
			go execute(first)
			select {
			case <-paused.reached:
			case <-time.After(5 * time.Second):
				t.Fatal("first execute did not read the host")
			}
			var wantErr error
			var wantStarts []string
			switch action {
			case "duplicate_click":
				second := make(chan error, 1)
				go execute(second)
				select {
				case err := <-second:
					if err != nil {
						t.Fatalf("other click: %v", err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("host read kept the plan state locked")
				}
				wantStarts = []string{plan.ID}
			case "cancel":
				cancelled, err := service.CancelPlan(t.Context(), storageAdministrator, plan.ID)
				if err != nil || cancelled.State != storage.PlanStateCancelled {
					t.Fatalf("cancel during read = %+v, %v", cancelled, err)
				}
				wantErr = storage.ErrPlanState
			case "expire":
				clock.Set(plan.ExpiresAt)
				wantErr = storage.ErrPlanExpired
			}
			release()
			if err := <-first; !errors.Is(err, wantErr) {
				t.Fatalf("original click error = %v; want %v", err, wantErr)
			}
			if !slices.Equal(journal.host.started(), wantStarts) {
				t.Fatalf("host starts = %v; want %v", journal.host.started(), wantStarts)
			}
		})
	}
}

// hookCapacityRead can cancel the original request after a successful read,
// even if the reader has already obtained a result and still returns it.
type hookCapacityRead struct {
	hoststate.Reader
	afterRead func(context.Context)
}

func (r *hookCapacityRead) Read(ctx context.Context) (hoststate.State, error) {
	state, err := r.Reader.Read(ctx)
	if r.afterRead != nil {
		r.afterRead(ctx)
	}
	return state, err
}

func TestCancelledConfirmedAddDoesNotStart(t *testing.T) {
	for _, phase := range []string{"before_preflight", "during_preflight"} {
		t.Run(phase, func(t *testing.T) {
			clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
			reader, host := capacityReader(t), &recordingExecutor{}
			hooked := &hookCapacityRead{Reader: reader}
			options := storage.Options{Now: clock.Now, Store: openStore(t, filepath.Join(t.TempDir(), "storage.db"))}
			service := newService(t, hooked, host, options)
			t.Cleanup(service.Close)
			plan := confirmedMirrorAddition(t, service, reader, clock)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if phase == "before_preflight" {
				cancel()
			} else {
				hooked.afterRead = func(readCtx context.Context) {
					cancel()
					if !errors.Is(readCtx.Err(), context.Canceled) {
						t.Errorf("preflight read context = %v after request cancellation", readCtx.Err())
					}
				}
			}
			_, err := service.ExecutePlan(ctx, storageAdministrator, plan.ID)
			if !errors.Is(err, context.Canceled) || len(host.added) != 0 {
				t.Errorf("request error=%v, fake starts=%d; want canceled and zero starts", err, len(host.added))
			}
			if inMemory, err := service.GetPlan(plan.ID); err != nil || inMemory.State != storage.PlanStateConfirmed {
				t.Errorf("in-memory plan state=%q, err=%v; want confirmed", inMemory.State, err)
			}
			events, err := service.Activity(t.Context(), activity.Query{Limit: 30})
			if err != nil {
				t.Fatal(err)
			}
			for _, event := range events {
				if event.ResourceID == plan.ID && event.Action != "storage.plan.planned" && event.Action != "storage.plan.confirmed" {
					t.Errorf("canceled request wrote durable %s", event.Action)
				}
			}
			service.Close()
			reopened := newService(t, reader, host, options)
			t.Cleanup(reopened.Close)
			if stored, err := reopened.GetPlan(plan.ID); err != nil ||
				stored.State != storage.PlanStateConfirmed || !stored.ExpiresAt.Equal(plan.ExpiresAt) {
				t.Errorf("stored state=%q, same deadline=%t, err=%v; want original confirmation", stored.State, stored.ExpiresAt.Equal(plan.ExpiresAt), err)
			}
		})
	}
}

type hookCapacityStart struct {
	*capacityJournal
	onStart func(context.Context, string)
}

func (h hookCapacityStart) StartAddDisks(ctx context.Context, request storage.AddDisksRequest) (storage.VolumeOperation, error) {
	h.onStart(ctx, request.PlanID)
	return h.capacityJournal.StartAddDisks(ctx, request)
}

func TestAcceptedAddCompletesAfterTheRequestCancels(t *testing.T) {
	clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
	reader := capacityReader(t)
	journal := &capacityJournal{host: newHostOperations()}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var service *storage.Service
	host := hookCapacityStart{capacityJournal: journal, onStart: func(startCtx context.Context, id string) {
		events, err := service.Activity(t.Context(), activity.Query{Limit: 30})
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(events, func(event activity.Event) bool {
			return event.ResourceID == id && event.Action == "storage.plan.running"
		}) {
			t.Fatal("start was called before the durable running event")
		}
		cancel()
		if err := startCtx.Err(); err != nil {
			t.Fatalf("accepted start context was canceled with the request: %v", err)
		}
	}}
	service = newService(t, reader, host, storage.Options{
		Now: clock.Now, Store: openStore(t, filepath.Join(t.TempDir(), "storage.db")), PollInterval: time.Millisecond,
	})
	t.Cleanup(service.Close)
	plan := confirmedMirrorAddition(t, service, reader, clock)
	running, err := service.ExecutePlan(ctx, storageAdministrator, plan.ID)
	if err != nil || running.State != storage.PlanStateRunning || !errors.Is(ctx.Err(), context.Canceled) {
		t.Fatalf("accepted execution = %q, err=%v, request=%v", running.State, err, ctx.Err())
	}
	journal.host.set(plan.ID, storage.VolumeOperation{State: storage.OperationSucceeded})
	waitForPlan(t, service, plan.ID, func(p storage.ExecutionPlan) bool { return p.State == storage.PlanStateSucceeded })
	if !slices.Equal(journal.host.started(), []string{plan.ID}) {
		t.Fatalf("accepted starts = %v; want one", journal.host.started())
	}
}

// Keep this storage failure after the tentative Running upsert: the first
// add must not become visible until its Running receipt and audit both commit.
func TestFirstAddDiskRejectsAnIncompleteRunningReceipt(t *testing.T) {
	clock := clocktest.New(time.Date(2026, time.December, 9, 9, 0, 0, 0, time.UTC))
	reader, host := capacityReader(t), &recordingExecutor{}
	path := filepath.Join(t.TempDir(), "storage.db")
	service := newService(t, reader, host, storage.Options{Now: clock.Now, Store: openStore(t, path)})
	t.Cleanup(service.Close)
	plan := confirmedMirrorAddition(t, service, reader, clock)

	observer, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = observer.Close() })
	if _, err := observer.ExecContext(t.Context(), `
CREATE TRIGGER test_reject_running_audit BEFORE INSERT ON audit_events
WHEN NEW.action = 'storage.plan.running' BEGIN
 SELECT RAISE(ABORT, 'synthetic audit write failure');
END`); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID); err == nil ||
		!strings.Contains(err.Error(), "synthetic audit write failure") || len(host.added) != 0 {
		t.Fatalf("first add = %v, fake starts = %d; want rejected and never started", err, len(host.added))
	}
	inMemory, err := service.GetPlan(plan.ID)
	if err != nil || inMemory.State != storage.PlanStateConfirmed || !inMemory.ExpiresAt.Equal(plan.ExpiresAt) {
		t.Fatalf("memory after failed admission = %+v, %v; want original confirmation", inMemory, err)
	}
	var document []byte
	if err := observer.QueryRowContext(t.Context(), "SELECT document_json FROM storage_plans WHERE id = ?", plan.ID).Scan(&document); err != nil {
		t.Fatal(err)
	}
	var stored storage.ExecutionPlan
	if err := json.Unmarshal(document, &stored); err != nil || stored.State != storage.PlanStateConfirmed || !stored.ExpiresAt.Equal(plan.ExpiresAt) {
		t.Fatalf("durable plan after failed admission = %+v, %v; want original confirmation", stored, err)
	}
	if _, err := observer.ExecContext(t.Context(), "DROP TRIGGER test_reject_running_audit"); err != nil {
		t.Fatal(err)
	}
	got, err := service.ExecutePlan(t.Context(), storageAdministrator, plan.ID)
	if err != nil || got.State != storage.PlanStateSucceeded || len(host.added) != 1 || host.added[0].PlanID != plan.ID {
		t.Fatalf("same plan after writes recover = %+v, %v, fake starts = %v; want one accepted start", got, err, host.added)
	}
	var receipts int
	if err := observer.QueryRowContext(t.Context(), "SELECT count(*) FROM audit_events WHERE resource_id = ? AND action = 'storage.plan.running'", plan.ID).Scan(&receipts); err != nil || receipts != 1 {
		t.Fatalf("running audit receipts = %d, %v; want exactly one", receipts, err)
	}
}
