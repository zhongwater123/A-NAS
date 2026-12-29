package httpapi_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/storage"
	"github.com/zhongwater123/A-NAS/internal/storageapi"
)

func TestStoragePlansOnSeveralDisksFollowTheContract(t *testing.T) {
	admin := storageAdmin(t, apiVolumeExecutor{})
	admin.refused(http.MethodPost, "/api/v1/storage/plans", `{"diskIds":["disk:fake-data-01"],"layout":"mirror"}`, http.StatusUnprocessableEntity, "invalid_layout")
	abandoned := admin.plan(`["disk:fake-data-01"]`)
	admin.do(http.MethodPost, abandoned.path("cancel"), `{}`, nil, http.StatusOK)
	admin.refused(http.MethodPost, abandoned.path("execute"), `{}`, http.StatusConflict, "plan_state_conflict")
	// A reload forgets a pending plan; the next one takes its place.
	admin.plan(`["disk:fake-data-02"]`)
	plan := admin.plan(`["disk:fake-data-01","disk:fake-data-02"]`)
	if plan.Kind != storage.PlanKindCreateVolume || plan.Layout != storage.LayoutMirror || len(plan.Disks) != 2 {
		t.Fatalf("plan = %+v, want a mirror on both disks", plan)
	}
	admin.confirm(plan)
	admin.do(http.MethodPost, plan.path("execute"), `{}`, nil, http.StatusOK)
	admin.refused(http.MethodPost, plan.path("cancel"), `{}`, http.StatusConflict, "plan_state_conflict")
	if unfinished := admin.unfinishedPlans(); len(unfinished) != 0 {
		t.Fatalf("unfinished plans = %+v, want none", unfinished)
	}

	var volumes struct{ Items []storage.Volume }
	admin.read("/api/v1/volumes", &volumes)
	if len(volumes.Items) != 1 || volumes.Items[0].ID != "volume:data" || volumes.Items[0].Layout != storage.LayoutMirror || len(volumes.Items[0].DiskIDs) != 2 {
		t.Fatalf("volumes = %+v", volumes.Items)
	}
	// The simulated host never mounts it, so nothing converts.
	admin.refused(http.MethodPost, "/api/v1/volumes/volume:data/conversion", "", http.StatusConflict, "no_conversion")
	admin.refused(http.MethodPost, "/api/v1/volumes/volume:other/conversion", "", http.StatusNotFound, "not_found")
}

func TestMissingStorageResourcesFollowTheContract(t *testing.T) {
	admin := storageAdmin(t, apiVolumeExecutor{})
	for _, request := range []struct{ method, path, body string }{
		{http.MethodPost, "/api/v1/storage/plans", `{"diskIds":["disk:missing"]}`},
		{http.MethodPost, "/api/v1/storage/plans/plan:missing/confirm", `{"confirmationPhrase":"确认"}`},
		{http.MethodPost, "/api/v1/storage/plans/plan:missing/execute", "{}"},
		{http.MethodPost, "/api/v1/volumes/volume:other/conversion", ""},
		{http.MethodGet, "/api/v1/operations/plan:missing", ""},
	} {
		admin.refused(request.method, request.path, request.body, http.StatusNotFound, "not_found")
	}
}

// The Host Agent runs a plan apart from the request: execute answers 202
// with the step, and the plan can be found again after a reload.
func TestARunningStoragePlanFollowsTheContract(t *testing.T) {
	admin := storageAdmin(t, runningVolumeExecutor{})
	plan := admin.plan(`["disk:fake-data-01"]`)
	admin.confirm(plan)
	var running, followed storage.ExecutionPlan
	decode(t, admin.do(http.MethodPost, plan.path("execute"), `{}`, nil, http.StatusAccepted).Body, &running)
	admin.read("/api/v1/operations/"+plan.ID, &followed)
	for _, got := range []storage.ExecutionPlan{running, followed} {
		if got.ID != plan.ID || got.State != storage.PlanStateRunning || got.Step != storage.StepFormat {
			t.Fatalf("executed plan = %+v, want running in the format step", got)
		}
	}
	if unfinished := admin.unfinishedPlans(); len(unfinished) != 1 || unfinished[0].ID != plan.ID {
		t.Fatalf("unfinished plans = %+v, want the running plan", unfinished)
	}
	admin.refused(http.MethodPost, "/api/v1/storage/plans", `{"diskIds":["disk:fake-data-02"]}`, http.StatusConflict, "plan_state_conflict")
}

// The storage page tells these refusals apart by their code; internal/storage
// tests when each is given.
func TestStorageRefusalsKeepTheirCodes(t *testing.T) {
	for err, want := range map[error]struct {
		status int
		code   string
	}{
		accounts.ErrForbidden:         {http.StatusForbidden, "forbidden"},
		storage.ErrDiskNotEligible:    {http.StatusUnprocessableEntity, "disk_not_eligible"},
		storage.ErrConfirmation:       {http.StatusUnprocessableEntity, "confirmation_mismatch"},
		storage.ErrPlanExpired:        {http.StatusGone, "plan_expired"},
		storage.ErrVolumeUnavailable:  {http.StatusLocked, "volume_unavailable"},
		storage.ErrVolumeBusy:         {http.StatusConflict, "volume_busy"},
		storage.ErrVolumeExists:       {http.StatusConflict, "volume_exists"},
		storage.ErrLayoutTooSmall:     {http.StatusUnprocessableEntity, "layout_too_small"},
		storage.ErrDiskTooSmall:       {http.StatusUnprocessableEntity, "disk_too_small"},
		storage.ErrReplaceOneDisk:     {http.StatusUnprocessableEntity, "replace_one_disk"},
		storage.ErrLayoutChange:       {http.StatusUnprocessableEntity, "layout_change_unsupported"},
		storage.ErrOperationAttention: {http.StatusServiceUnavailable, "operation_needs_attention"},
		storage.ErrDiskChanged:        {http.StatusServiceUnavailable, "operation_needs_attention"},
		errors.New("disk on fire"):    {http.StatusInternalServerError, "internal_error"},
	} {
		recorder := httptest.NewRecorder()
		storageapi.WriteError(recorder, httptest.NewRequest(http.MethodPost, "/", nil), slog.New(slog.DiscardHandler), err)
		if recorder.Code != want.status || answerCode(recorder) != want.code {
			t.Errorf("%v = %d %s, want %d %s", err, recorder.Code, recorder.Body.String(), want.status, want.code)
		}
	}
}

// volumeAdmin is the owner at a NAS with two blank disks.
type volumeAdmin struct{ resident }

type storagePlan struct{ storage.ExecutionPlan }

func (p storagePlan) path(step string) string { return "/api/v1/storage/plans/" + p.ID + "/" + step }

func storageAdmin(t *testing.T, executor storage.VolumeExecutor) volumeAdmin {
	t.Helper()
	reader := fake.NewWithSpareDisk()
	service, err := storage.OpenService(reader, executor, storage.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	return volumeAdmin{openHousehold(t, httpapi.ProductDependencies{Reader: reader, Storage: service}).owner}
}

func (a volumeAdmin) plan(diskIDs string) storagePlan {
	a.t.Helper()
	var plan storagePlan
	decode(a.t, a.do(http.MethodPost, "/api/v1/storage/plans", `{"diskIds":`+diskIDs+`}`, nil, http.StatusCreated).Body, &plan.ExecutionPlan)
	return plan
}

func (a volumeAdmin) confirm(plan storagePlan) {
	a.t.Helper()
	a.do(http.MethodPost, plan.path("confirm"), `{"confirmationPhrase":"`+plan.ConfirmationPhrase+`"}`, nil, http.StatusOK)
}

func (a volumeAdmin) unfinishedPlans() []storage.ExecutionPlan {
	a.t.Helper()
	var page struct{ Items []storage.ExecutionPlan }
	a.read("/api/v1/storage/plans", &page)
	return page.Items
}

// apiVolumeExecutor creates every volume at once, with this filesystem UUID.
type apiVolumeExecutor struct {
	storage.VolumeExecutor
	uuid string
}

func (e apiVolumeExecutor) StartCreateVolume(_ context.Context, request storage.CreateVolumeRequest) (storage.VolumeOperation, error) {
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationSucceeded, Volume: &storage.Volume{
		ID: "volume:data", DiskIDs: []string{request.Disks[0].DiskID}, Layout: request.Layout, State: storage.VolumeStateAvailable, FilesystemUUID: e.uuid,
	}}, nil
}

// runningVolumeExecutor reports every operation formatting.
type runningVolumeExecutor struct{ storage.VolumeExecutor }

func (runningVolumeExecutor) StartCreateVolume(_ context.Context, request storage.CreateVolumeRequest) (storage.VolumeOperation, error) {
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationRunning, Step: storage.StepFormat}, nil
}

func (runningVolumeExecutor) VolumeOperation(_ context.Context, planID string) (storage.VolumeOperation, error) {
	return storage.VolumeOperation{PlanID: planID, State: storage.OperationRunning, Step: storage.StepFormat}, nil
}
