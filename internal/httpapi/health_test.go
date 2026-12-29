package httpapi_test

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/storage"
)

const (
	registeredVolume = "01234567-abcd-4eee-8000-123456789abc"
	anotherVolume    = "12345678-abcd-4eee-8000-123456789abc"
)

// The system's health is assessed from what was observed and from the data
// volume that was created, not taken from the reader, and an e-ink screen
// hears of what an administrator has to act on. A mount that carries another
// UUID than the volume created is not that volume; a Host Agent or a receipt
// from before the UUID was recorded tells no difference.
func TestHostStateAssessesTheSystemHealth(t *testing.T) {
	mount := func(uuid string, missing int) func(*hoststate.State) {
		return func(state *hoststate.State) {
			disk := &state.Disks[0]
			disk.Role = hoststate.DiskRoleData
			disk.FilesystemCapacityBytes, disk.FilesystemAvailableBytes = new(uint64(700_000_000_000)), new(uint64(450_000_000_000))
			state.DataVolume = &hoststate.DataVolume{FilesystemUUID: uuid, MissingDevices: missing}
		}
	}
	troubled := func(uuid string) func(*hoststate.State) {
		return func(state *hoststate.State) {
			mount(uuid, 1)(state)
			disk := &state.Disks[0]
			disk.Health, disk.SMARTStatus = hoststate.HealthCritical, hoststate.HealthCritical
			disk.FilesystemReadOnly, disk.FilesystemErrors, disk.FilesystemAvailableBytes = true, new(uint64(12)), new(uint64(1000))
			state.ReconcileFailed = true
		}
	}
	for _, test := range []struct {
		name string
		// receipt is the UUID recorded when the volume was created.
		receipt      string
		neverCreated bool
		observe      func(*hoststate.State)
		health       hoststate.Health
		findings     []string
		attention    string
	}{
		{name: "the volume's UUID in capitals", receipt: registeredVolume, observe: mount(strings.ToUpper(registeredVolume), 0), health: "healthy"},
		{name: "another healthy volume is mounted", receipt: registeredVolume, observe: mount(anotherVolume, 0), health: "critical",
			findings: []string{"volume_offline critical"}, attention: "1"},
		{name: "another volume does not hide the disk's and the reconcile's failure", receipt: registeredVolume, observe: troubled(anotherVolume), health: "critical",
			findings: []string{"disk_failing critical disk:fake-data-01", "volume_offline critical", "volume_reconcile_failed warning"}, attention: "1"},
		{name: "the volume keeps its findings", receipt: registeredVolume, observe: troubled(registeredVolume), health: "critical",
			findings: []string{"disk_failing critical disk:fake-data-01", "volume_read_only critical disk:fake-data-01", "volume_full critical disk:fake-data-01 100",
				"volume_degraded critical 1", "volume_errors warning disk:fake-data-01 12"}, attention: "1"},
		{name: "an old Host Agent names only the disk's role", receipt: registeredVolume, observe: func(state *hoststate.State) {
			state.Disks[0].Role = hoststate.DiskRoleData
		}, health: "healthy"},
		{name: "an old Host Agent leaves the UUID out", receipt: registeredVolume, observe: mount("", 1), health: "critical",
			findings: []string{"volume_degraded critical 1"}, attention: "1"},
		{name: "the volume is not mounted", receipt: registeredVolume, health: "critical", findings: []string{"volume_offline critical"}, attention: "1"},
		{name: "no volume was created here", neverCreated: true, observe: mount(anotherVolume, 0), health: "healthy"},
		{name: "an old receipt without the UUID", observe: mount(anotherVolume, 1), health: "critical", findings: []string{"volume_degraded critical 1"}, attention: "1"},
		{name: "an old receipt without the UUID and nothing mounted", health: "healthy"},
		{name: "a disk warns and is hot", neverCreated: true, observe: func(state *hoststate.State) {
			state.Disks[0].Health, state.Disks[0].TemperatureCelsius = hoststate.HealthWarning, new(55)
		}, health: "warning", findings: []string{"disk_warning warning disk:fake-data-01", "disk_hot warning disk:fake-data-01 55"}, attention: "1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			volumes, err := storage.OpenService(fake.NewHealthy(), apiVolumeExecutor{uuid: test.receipt}, storage.Options{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(volumes.Close)
			family := &screenFamily{}
			h := openHousehold(t, httpapi.ProductDependencies{Storage: volumes})
			if !test.neverCreated {
				admin := volumeAdmin{h.owner}
				plan := admin.plan(`["disk:fake-data-01"]`)
				admin.confirm(plan)
				admin.do(http.MethodPost, plan.path("execute"), `{}`, nil, http.StatusOK)
			}
			product := httpapi.NewProduct(householdDependencies(h.accounts, httpapi.ProductDependencies{
				Reader: observedHost{fake.NewHealthy(), test.observe}, Storage: volumes, Family: serviceproxy.Local(family),
			}))

			type assessed struct {
				Health   hoststate.Health
				Findings []struct {
					Code, Severity, DiskID string
					Value                  *int64
				} `json:"healthFindings"`
			}
			var alone assessed
			var within struct{ System assessed }
			owner := h.owner.at(product)
			owner.read("/api/v1/system", &alone)
			owner.read("/api/v1/host-state", &within)
			for path, got := range map[string]assessed{"/api/v1/system": alone, "/api/v1/host-state": within.System} {
				var findings []string
				for _, finding := range got.Findings {
					line := finding.Code + " " + finding.Severity
					if finding.DiskID != "" {
						line += " " + finding.DiskID
					}
					if finding.Value != nil {
						line += fmt.Sprint(" ", *finding.Value)
					}
					findings = append(findings, line)
				}
				if got.Health != test.health || !slices.Equal(findings, test.findings) {
					t.Errorf("%s: %s with %q, want %s with %q", path, got.Health, findings, test.health, test.findings)
				}
			}
			if got := askAsScreen(t.Context(), product, nextPicture, "192.0.2.12", "right"); got.Code != http.StatusOK || family.attention != test.attention {
				t.Errorf("the screen got %d with attention %q, want 200 with %q", got.Code, family.attention, test.attention)
			}
		})
	}
}
