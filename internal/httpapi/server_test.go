package httpapi_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/taskmanagerapi"
)

// observedHost is a simulated host with change made to what it reports.
type observedHost struct {
	*fake.Reader
	change func(*hoststate.State)
}

func (h observedHost) Read(ctx context.Context) (hoststate.State, error) {
	state, err := h.Reader.Read(ctx)
	if err == nil && h.change != nil {
		h.change(&state)
	}
	return state, err
}

func TestTheProductReportsTheObservedHost(t *testing.T) {
	const (
		system  = `"id":"host:fake-01","hostname":"anas-fake","operatingSystem":{"name":"Debian","version":"13"},"architecture":"amd64","uptimeSeconds":3600,"health":"healthy","healthFindings":[]`
		fans    = `"fans":[{"id":"fan:fake-01","number":1,"rpm":1240,"stopped":false},{"id":"fan:fake-02","number":2,"rpm":1860,"stopped":false}]`
		sensors = `"storage":{"totalBytes":107374182400,"availableBytes":26843545600},` +
			`"thermal":{"cpu":{"celsius":46,"hotCelsius":90},"gpus":[{"id":"gpu:fake-01","name":"A-NAS Fake GPU","integrated":true}],` + fans + `}`
		dataDisk = `{"id":"disk:fake-data-01","model":"A-NAS Fake HDD","transport":"sata","capacityBytes":512000000000,"rotational":true,"removable":false,"inUse":false,"filesystems":[],` +
			`"role":"unassigned","health":"healthy","smartStatus":"healthy","eligibleForDataVolume":true,"ineligibleReasons":[],"temperatureCelsius":31,"temperatureHotCelsius":55}`
		systemDisk = `{"id":"disk:fake-system-01","model":"A-NAS Fake SSD","transport":"nvme","capacityBytes":125000000000,"rotational":false,"removable":false,"inUse":true,"filesystems":["ext4"],` +
			`"role":"system","health":"healthy","smartStatus":"healthy","eligibleForDataVolume":false,"ineligibleReasons":["system_disk","in_use"],"temperatureCelsius":36,"temperatureHotCelsius":70}`
		disks    = `[` + dataDisk + `,` + systemDisk + `]`
		observed = `"observedAt":"2026-10-06T00:00:00Z"`
	)
	h := openHousehold(t, httpapi.ProductDependencies{Reader: observedHost{fake.NewHealthy(), func(state *hoststate.State) {
		state.System.Storage = &hoststate.StorageUsage{TotalBytes: 100 << 30, AvailableBytes: 25 << 30}
	}}})
	for path, want := range map[string]string{
		"/healthz":           `{"status":"ok"}`,
		"/api/v1/system":     `{` + system + `,"productVersion":"test-version",` + observed + `,` + sensors + `}`,
		"/api/v1/disks":      `{` + observed + `,"items":` + disks + `}`,
		"/api/v1/host-state": `{"dataSource":"simulated","productVersion":"test-version",` + observed + `,"system":{` + system + `,` + sensors + `},"disks":` + disks + `}`,
		"/api/v1/metrics": `{"dataSource":"simulated",` + observed + `,"cpu":{"usagePercent":23.5,"logicalCores":4},"memory":{"totalBytes":8589934592,"usedBytes":3435973837},` +
			`"network":{"receiveBytesPerSecond":2516582,"transmitBytesPerSecond":327680}}`,
	} {
		got := h.owner.do(http.MethodGet, path, "", nil, http.StatusOK)
		if body := got.Body.String(); body != want+"\n" {
			t.Errorf("GET %s = %s, want %s", path, body, want)
		}
		if path == "/api/v1/metrics" && got.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("metrics may be cached: %v", got.Header())
		}
	}
	if got := h.owner.refused(http.MethodHead, "/api/v1/system", "", http.StatusMethodNotAllowed, "method_not_allowed"); got.Header().Get("Allow") != http.MethodGet {
		t.Errorf("Allow = %q, want GET", got.Header().Get("Allow"))
	}
	h.visitor.refused(http.MethodGet, "/api/v1/missing", "", http.StatusNotFound, "not_found")
}

// The service answers that it lives, and what it cannot read, without the
// host's error.
func TestAnUnreadableHostIsUnavailable(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{Reader: fake.NewUnavailable()})
	h.visitor.do(http.MethodGet, "/healthz", "", nil, http.StatusOK)
	for path, want := range map[string]string{
		"/api/v1/system":     `{"error":{"code":"state_unavailable","message":"host state is unavailable"}}`,
		"/api/v1/disks":      `{"error":{"code":"state_unavailable","message":"host state is unavailable"}}`,
		"/api/v1/host-state": `{"error":{"code":"state_unavailable","message":"host state is unavailable"}}`,
		"/api/v1/metrics":    `{"error":{"code":"metrics_unavailable","message":"host metrics are unavailable"}}`,
	} {
		if got := h.alice.do(http.MethodGet, path, "", nil, http.StatusServiceUnavailable).Body.String(); got != want+"\n" {
			t.Errorf("GET %s = %s, want %s", path, got, want)
		}
	}
}

// A disk that cannot join the data volume stays in the list with every
// reason: planning would erase it.
func TestUnusableDisksStayVisibleAndIneligibleInThePublicContract(t *testing.T) {
	stick, err := hoststate.NewResourceID("disk:a-stick")
	if err != nil {
		t.Fatal(err)
	}
	h := openHousehold(t, httpapi.ProductDependencies{Reader: observedHost{fake.NewWithUnusableDisks(), func(state *hoststate.State) {
		member := hoststate.Disk{ID: stick, Model: "Data on a stick", Transport: hoststate.TransportUSB, Removable: true, InUse: true, Role: hoststate.DiskRoleData,
			Health: hoststate.HealthHealthy, SMARTStatus: hoststate.HealthHealthy}
		state.Disks = append(state.Disks, member)
	}}})
	type disk struct {
		ID       string
		Eligible bool     `json:"eligibleForDataVolume"`
		Reasons  []string `json:"ineligibleReasons"`
	}
	var listed struct{ Items []disk }
	var state struct{ Disks []disk }
	h.owner.read("/api/v1/disks", &listed)
	h.owner.read("/api/v1/host-state", &state)
	want := []string{
		"disk:a-stick false data_volume,unsupported_transport,removable,in_use",
		"disk:fake-data-01 true ",
		"disk:fake-system-01 false system_disk,in_use",
		"observation:duplicate-1 false duplicate_identity",
		"observation:duplicate-2 false duplicate_identity",
		"observation:empty-reader false missing_model,missing_capacity,missing_identity,unsupported_transport",
	}
	for path, disks := range map[string][]disk{"/api/v1/disks": listed.Items, "/api/v1/host-state": state.Disks} {
		var got []string
		for _, disk := range disks {
			eligible := " false "
			if disk.Eligible {
				eligible = " true "
			}
			got = append(got, disk.ID+eligible+strings.Join(disk.Reasons, ","))
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s = %q, want %q", path, got, want)
		}
	}
}

// newHandler serves the host state and the task manager without asking for a
// session, as the product does once a request passed its guard.
func newHandler(reader *fake.Reader) http.Handler {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	mux := http.NewServeMux()
	for _, route := range taskmanagerapi.New(reader, string(httpapi.DataSourceSimulated), logger).Routes() {
		mux.HandleFunc(route.Pattern, func(w http.ResponseWriter, r *http.Request) { route.Handler(w, r, accounts.Session{}) })
	}
	mux.Handle("/", httpapi.New(reader, httpapi.DataSourceSimulated, "test-version", logger))
	return mux
}
