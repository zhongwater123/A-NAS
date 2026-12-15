package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/storage"
)

const registeredHealthUUID = "01234567-abcd-4eee-8000-123456789abc"
const differentHealthUUID = "12345678-abcd-4eee-8000-123456789abc"

type healthVolumeReader struct {
	*fake.Reader
	state hoststate.State
}

func (r *healthVolumeReader) Read(context.Context) (hoststate.State, error) { return r.state, nil }

// createdVolume answers a plan's creation with a volume of this UUID; an
// empty one leaves a record without it.
type createdVolume struct {
	storage.VolumeExecutor
	uuid string
}

func (e createdVolume) StartCreateVolume(_ context.Context, request storage.CreateVolumeRequest) (storage.VolumeOperation, error) {
	return storage.VolumeOperation{PlanID: request.PlanID, State: storage.OperationSucceeded, Volume: &storage.Volume{FilesystemUUID: e.uuid}}, nil
}

// registerVolume creates the data volume while its disk is still unused.
func registerVolume(t *testing.T, service *storage.Service, disk hoststate.ResourceID) {
	t.Helper()
	administrator := accounts.User{ID: "user:owner", Role: accounts.RoleAdmin, Status: accounts.UserStatusActive}
	plan, err := service.PlanVolume(t.Context(), administrator, []string{disk.String()}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ConfirmPlan(t.Context(), administrator, plan.ID, plan.ConfirmationPhrase); err != nil {
		t.Fatal(err)
	}
	if done, err := service.ExecutePlan(t.Context(), administrator, plan.ID); err != nil || done.State != storage.PlanStateSucceeded {
		t.Fatalf("create the registered volume: %s, %v", done.State, err)
	}
}

func TestVolumeIdentityReachesOverviewAndEink(t *testing.T) {
	for _, test := range []struct {
		name         string
		mounted      *hoststate.DataVolume
		dataDisk     bool
		unregistered bool
		withoutUUID  bool
		smartFail    bool
		readOnly     bool
		reconcile    bool
		health       hoststate.Health
		findings     []hoststate.FindingCode
		attention    bool
	}{
		{name: "case-insensitive match", mounted: &hoststate.DataVolume{FilesystemUUID: strings.ToUpper(registeredHealthUUID)}, dataDisk: true,
			health: hoststate.HealthHealthy},
		{name: "different healthy mount", mounted: &hoststate.DataVolume{FilesystemUUID: differentHealthUUID}, dataDisk: true,
			health: hoststate.HealthCritical, findings: []hoststate.FindingCode{hoststate.FindingVolumeOffline}, attention: true},
		{name: "different mount does not hide SMART or independent reconcile", mounted: &hoststate.DataVolume{FilesystemUUID: differentHealthUUID, MissingDevices: 1},
			dataDisk: true, smartFail: true, readOnly: true, reconcile: true, health: hoststate.HealthCritical,
			findings: []hoststate.FindingCode{hoststate.FindingDiskFailing, hoststate.FindingVolumeOffline, hoststate.FindingVolumeReconcileFailed}, attention: true},
		{name: "matching mount keeps its findings", mounted: &hoststate.DataVolume{FilesystemUUID: registeredHealthUUID, MissingDevices: 1},
			dataDisk: true, readOnly: true, reconcile: true, health: hoststate.HealthCritical,
			findings: []hoststate.FindingCode{hoststate.FindingVolumeReadOnly, hoststate.FindingVolumeFull, hoststate.FindingVolumeDegraded, hoststate.FindingVolumeErrors}, attention: true},
		{name: "old Host reports only disk role", dataDisk: true, health: hoststate.HealthHealthy},
		{name: "old Host omits UUID", mounted: &hoststate.DataVolume{MissingDevices: 1}, dataDisk: true,
			health: hoststate.HealthCritical, findings: []hoststate.FindingCode{hoststate.FindingVolumeDegraded}, attention: true},
		{name: "registered but no mount", health: hoststate.HealthCritical,
			findings: []hoststate.FindingCode{hoststate.FindingVolumeOffline}, attention: true},
		{name: "no registered volume", unregistered: true, mounted: &hoststate.DataVolume{FilesystemUUID: differentHealthUUID}, dataDisk: true, health: hoststate.HealthHealthy},
		{name: "legacy receipt has no UUID and a data role is present", withoutUUID: true,
			mounted: &hoststate.DataVolume{FilesystemUUID: differentHealthUUID, MissingDevices: 1}, dataDisk: true, health: hoststate.HealthCritical,
			findings: []hoststate.FindingCode{hoststate.FindingVolumeDegraded}, attention: true},
		{name: "legacy receipt has no UUID and no data role", withoutUUID: true, health: hoststate.HealthHealthy},
	} {
		t.Run(test.name, func(t *testing.T) {
			base := fake.NewHealthy()
			observation, err := base.Read(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			reader := &healthVolumeReader{Reader: base, state: observation}
			uuid := registeredHealthUUID
			if test.withoutUUID {
				uuid = ""
			}
			volumes, err := storage.OpenService(reader, createdVolume{uuid: uuid}, storage.Options{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(volumes.Close)
			if !test.unregistered {
				registerVolume(t, volumes, observation.Disks[0].ID)
			}

			observation.Disks = slices.Clone(observation.Disks)
			disk := &observation.Disks[0]
			if test.dataDisk {
				disk.Role = hoststate.DiskRoleData
				disk.FilesystemCapacityBytes = new(uint64(700_000_000_000))
				disk.FilesystemAvailableBytes = new(uint64(450_000_000_000))
			}
			if test.smartFail {
				disk.Health, disk.SMARTStatus = hoststate.HealthCritical, hoststate.HealthCritical
			}
			if test.readOnly {
				disk.FilesystemReadOnly = true
				disk.FilesystemErrors = new(uint64(12))
				disk.FilesystemAvailableBytes = new(uint64(1000))
			}
			observation.ReconcileFailed = test.reconcile
			observation.DataVolume = test.mounted
			reader.state = observation
			prod := NewProduct(ProductDependencies{Reader: reader, Storage: volumes, Accounts: testAccounts(t, nil), Logger: quiet}).(*productHandler)

			for _, endpoint := range []string{"/api/v1/system", "/api/v1/host-state"} {
				rec := httptest.NewRecorder()
				prod.serveState(rec, httptest.NewRequest(http.MethodGet, endpoint, nil), accounts.Session{})
				if rec.Code != http.StatusOK {
					t.Fatalf("%s: %d %s", endpoint, rec.Code, rec.Body)
				}
				var report struct {
					Health         hoststate.Health        `json:"health"`
					HealthFindings []healthFindingResponse `json:"healthFindings"`
					System         *systemStateResponse    `json:"system"`
					Disks          []diskResponse          `json:"disks"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &report); err != nil {
					t.Fatal(err)
				}
				if report.System != nil {
					report.Health, report.HealthFindings = report.System.Health, report.System.HealthFindings
				}
				var codes []hoststate.FindingCode
				for _, finding := range report.HealthFindings {
					codes = append(codes, finding.Code)
					if finding.Code == hoststate.FindingDiskFailing && finding.DiskID != disk.ID.String() {
						t.Errorf("%s: SMART finding attributed to %s, want %s", endpoint, finding.DiskID, disk.ID)
					}
				}
				if report.Health != test.health || !slices.Equal(codes, test.findings) {
					t.Errorf("%s: health = %s, findings = %v; want %s, %v", endpoint, report.Health, codes, test.health, test.findings)
				}
				if endpoint == "/api/v1/host-state" && !slices.ContainsFunc(report.Disks, func(mapped diskResponse) bool {
					return mapped.ID == disk.ID.String() && mapped.SMARTStatus == disk.SMARTStatus && mapped.Role == disk.Role
				}) {
					t.Error("the report changed the physical disk observation")
				}
			}

			var attention string
			family := serviceproxy.Local(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				attention = r.Header.Get(serviceproxy.HostAttentionHeader)
			}))
			route := apiroute.Route{Method: http.MethodGet, Pattern: "/api/v1/eink/next", Posture: apiroute.Device,
				Handler: func(w http.ResponseWriter, r *http.Request, _ accounts.Session) { family.ServeHTTP(w, r) }}
			if response := askAsScreen(prod.guardDevice(route), "192.0.2.12", "fixture-only"); response.Code != http.StatusOK {
				t.Fatalf("e-ink read: %d %s", response.Code, response.Body)
			}
			if (attention == "1") != test.attention {
				t.Errorf("e-ink reader got attention %q, want %t", attention, test.attention)
			}
		})
	}
}
