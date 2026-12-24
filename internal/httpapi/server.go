// Package httpapi composes the product API: the route table and the guard
// that enforces each route's posture (routes.go), setting up the device,
// signing in and sessions (product.go), the terminal and the host state
// (this file). Each domain's own routes live in its internal/<domain>api
// package.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

type handler struct {
	reader         hoststate.Observer
	dataSource     DataSource
	productVersion string
	logger         *slog.Logger
	// dataVolumeFilesystemUUID reads the registered data volume's identity,
	// so health can distinguish it from another mount. Nil means none.
	dataVolumeFilesystemUUID func() string
}

type DataSource string

const (
	DataSourceSimulated DataSource = "simulated"
	DataSourceLive      DataSource = "live"
)

func newStateHandler(reader hoststate.Observer, dataSource DataSource, productVersion string, logger *slog.Logger) *handler {
	if logger == nil {
		logger = slog.Default()
	}
	return &handler{
		reader:         reader,
		dataSource:     dataSource,
		productVersion: productVersion,
		logger:         logger,
	}
}

func (h *handler) expectations() hoststate.Expectations {
	if h.dataVolumeFilesystemUUID == nil {
		return hoststate.Expectations{}
	}
	uuid := h.dataVolumeFilesystemUUID()
	return hoststate.Expectations{DataVolume: uuid != "", DataVolumeFilesystemUUID: uuid}
}

// assess rates the observed system (docs/specs/system-health.md).
func (h *handler) assess(state hoststate.State) systemHealth {
	health, findings := hoststate.Assess(state, h.expectations())
	items := make([]healthFindingResponse, len(findings))
	for i, finding := range findings {
		items[i] = healthFindingResponse{Code: finding.Code, Severity: finding.Severity, DiskID: finding.DiskID.String(), Value: finding.Value}
	}
	return systemHealth{health: health, findings: items}
}

// needsAdministrator tells whether the observed system needs an
// administrator to look at it (hoststate.NeedsAdministrator), or why it could
// not be read. The read answers every screen for a while (recently), so the
// screen that asked going away does not end it: it has a time of its own.
func (h *handler) needsAdministrator(ctx context.Context) (bool, error) {
	if h.reader == nil {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), attentionWait)
	defer cancel()
	state, err := h.reader.Read(ctx)
	if err != nil {
		return false, err
	}
	_, findings := hoststate.Assess(state, h.expectations())
	return hoststate.NeedsAdministrator(findings), nil
}

// attentionWait bounds the read of the host's health for an e-ink screen,
// which waits for its answer awake; attentionFresh is how long one read
// answers the screens' questions.
const (
	attentionWait  = 2 * time.Second
	attentionFresh = 30 * time.Second
)

// recently answers ask from one call for fresh, so screens asking together
// or a picture fetched right after its question share a read of the host. A
// read that fails keeps the last answer for the while, so one slow read does
// not take the health line off every screen only to put it back later; until
// a read has succeeded the answer is no.
func recently(fresh time.Duration, now func() time.Time, ask func(context.Context) (bool, error), logger *slog.Logger) func(context.Context) bool {
	var mu sync.Mutex
	var at time.Time
	var answer bool
	return func(ctx context.Context) bool {
		mu.Lock()
		defer mu.Unlock()
		if !at.IsZero() && now().Sub(at) < fresh {
			return answer
		}
		got, err := ask(ctx)
		at = now()
		if err != nil {
			logger.Warn("reading the host's health for the e-ink screens failed; the last answer stands", "error", err, "needs_administrator", answer)
			return answer
		}
		answer = got
		return answer
	}
}

type systemHealth struct {
	health   hoststate.Health
	findings []healthFindingResponse
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/healthz", "/api/v1/system", "/api/v1/disks", "/api/v1/host-state", "/api/v1/metrics":
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			httpjson.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
	default:
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}

	if r.URL.Path == "/healthz" {
		httpjson.Write(w, http.StatusOK, map[string]string{"status": "ok"})
		return
	}
	if r.URL.Path == "/api/v1/system" {
		state, err := h.reader.Read(r.Context())
		if err != nil {
			h.writeStateUnavailable(w, r, err)
			return
		}
		assessed := h.assess(state)
		httpjson.Write(w, http.StatusOK, systemResponse{
			ID:       state.System.ID.String(),
			Hostname: state.System.Hostname,
			OperatingSystem: operatingSystemResponse{
				Name:    state.System.OperatingSystem.Name,
				Version: state.System.OperatingSystem.Version,
			},
			Architecture:   state.System.Architecture,
			UptimeSeconds:  state.System.UptimeSeconds,
			Health:         assessed.health,
			HealthFindings: assessed.findings,
			Storage:        mapSystemStorage(state.System.Storage),
			Thermal:        mapThermal(state.System.Thermal),
			ProductVersion: h.productVersion,
			ObservedAt:     state.ObservedAt.UTC().Format(time.RFC3339),
		})
		return
	}
	if r.URL.Path == "/api/v1/disks" {
		state, err := h.reader.Read(r.Context())
		if err != nil {
			h.writeStateUnavailable(w, r, err)
			return
		}
		items := make([]diskResponse, len(state.Disks))
		for i, disk := range state.Disks {
			items[i] = mapDisk(disk)
		}
		sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
		httpjson.Write(w, http.StatusOK, disksResponse{
			ObservedAt: state.ObservedAt.UTC().Format(time.RFC3339),
			Items:      items,
		})
		return
	}
	if r.URL.Path == "/api/v1/metrics" {
		metrics, err := h.reader.ReadMetrics(r.Context())
		if err != nil {
			h.logger.ErrorContext(r.Context(), "host metrics read failed", "path", r.URL.Path, "error", err)
			httpjson.WriteError(w, http.StatusServiceUnavailable, "metrics_unavailable", "host metrics are unavailable")
			return
		}
		// Utilisation changes every poll; intermediaries must not reuse it.
		w.Header().Set("Cache-Control", "no-store")
		httpjson.Write(w, http.StatusOK, metricsResponse{
			DataSource: h.dataSource,
			ObservedAt: metrics.ObservedAt.UTC().Format(time.RFC3339),
			CPU:        cpuMetricsResponse{UsagePercent: metrics.CPU.UsagePercent, LogicalCores: metrics.CPU.LogicalCores},
			Memory:     memoryMetricsResponse{TotalBytes: metrics.Memory.TotalBytes, UsedBytes: metrics.Memory.UsedBytes},
			Network: networkMetricsResponse{
				ReceiveBytesPerSecond:  metrics.Network.ReceiveBytesPerSecond,
				TransmitBytesPerSecond: metrics.Network.TransmitBytesPerSecond,
			},
		})
		return
	}
	if r.URL.Path == "/api/v1/host-state" {
		state, err := h.reader.Read(r.Context())
		if err != nil {
			h.writeStateUnavailable(w, r, err)
			return
		}
		httpjson.Write(w, http.StatusOK, hostStateResponse{
			DataSource:     h.dataSource,
			ProductVersion: h.productVersion,
			ObservedAt:     state.ObservedAt.UTC().Format(time.RFC3339),
			System:         mapSystem(state.System, h.assess(state)),
			Disks:          mapDisks(state.Disks),
		})
		return
	}
}

func (h *handler) writeStateUnavailable(w http.ResponseWriter, r *http.Request, err error) {
	h.logger.ErrorContext(r.Context(), "host state read failed", "path", r.URL.Path, "error", err)
	httpjson.WriteError(w, http.StatusServiceUnavailable, "state_unavailable", "host state is unavailable")
}

type operatingSystemResponse struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type systemResponse struct {
	ID              string                  `json:"id"`
	Hostname        string                  `json:"hostname"`
	OperatingSystem operatingSystemResponse `json:"operatingSystem"`
	Architecture    string                  `json:"architecture"`
	UptimeSeconds   uint64                  `json:"uptimeSeconds"`
	Health          hoststate.Health        `json:"health"`
	HealthFindings  []healthFindingResponse `json:"healthFindings"`
	ProductVersion  string                  `json:"productVersion"`
	ObservedAt      string                  `json:"observedAt"`
	Storage         *systemStorageResponse  `json:"storage,omitempty"`
	Thermal         *thermalResponse        `json:"thermal,omitempty"`
}

type systemStateResponse struct {
	ID              string                  `json:"id"`
	Hostname        string                  `json:"hostname"`
	OperatingSystem operatingSystemResponse `json:"operatingSystem"`
	Architecture    string                  `json:"architecture"`
	UptimeSeconds   uint64                  `json:"uptimeSeconds"`
	Health          hoststate.Health        `json:"health"`
	HealthFindings  []healthFindingResponse `json:"healthFindings"`
	Storage         *systemStorageResponse  `json:"storage,omitempty"`
	Thermal         *thermalResponse        `json:"thermal,omitempty"`
}

// thermalResponse is what the CPU and GPU sensors read
// (docs/specs/device-temperatures.md).
type thermalResponse struct {
	CPU  *temperatureResponse `json:"cpu,omitempty"`
	GPUs []gpuResponse        `json:"gpus"`
	Fans []fanResponse        `json:"fans"`
}

type fanResponse struct {
	ID      string `json:"id"`
	Number  int    `json:"number"`
	Label   string `json:"label,omitempty"`
	RPM     int    `json:"rpm"`
	Stopped bool   `json:"stopped"`
}

type gpuResponse struct {
	ID          string               `json:"id"`
	Name        string               `json:"name"`
	Integrated  bool                 `json:"integrated"`
	Temperature *temperatureResponse `json:"temperature,omitempty"`
}

type temperatureResponse struct {
	Celsius    int `json:"celsius"`
	HotCelsius int `json:"hotCelsius"`
}

func mapThermal(thermal *hoststate.Thermal) *thermalResponse {
	if thermal == nil {
		return nil
	}
	response := &thermalResponse{CPU: mapTemperature(thermal.CPU), GPUs: make([]gpuResponse, len(thermal.GPUs)), Fans: make([]fanResponse, len(thermal.Fans))}
	for i, gpu := range thermal.GPUs {
		response.GPUs[i] = gpuResponse{ID: gpu.ID.String(), Name: gpu.Name, Integrated: gpu.Integrated, Temperature: mapTemperature(gpu.Temperature)}
	}
	for i, fan := range thermal.Fans {
		response.Fans[i] = fanResponse{ID: fan.ID.String(), Number: fan.Number, Label: fan.Label, RPM: fan.RPM, Stopped: fan.Stopped}
	}
	return response
}

func mapTemperature(temperature *hoststate.Temperature) *temperatureResponse {
	if temperature == nil {
		return nil
	}
	return &temperatureResponse{Celsius: temperature.Celsius, HotCelsius: temperature.HotCelsius}
}

type systemStorageResponse struct {
	TotalBytes     uint64 `json:"totalBytes"`
	AvailableBytes uint64 `json:"availableBytes"`
}

func mapSystemStorage(usage *hoststate.StorageUsage) *systemStorageResponse {
	if usage == nil {
		return nil
	}
	return &systemStorageResponse{TotalBytes: usage.TotalBytes, AvailableBytes: usage.AvailableBytes}
}

// healthFindingResponse is one reason the system is not plainly healthy.
type healthFindingResponse struct {
	Code     hoststate.FindingCode `json:"code"`
	Severity hoststate.Health      `json:"severity"`
	DiskID   string                `json:"diskId,omitempty"`
	Value    *int64                `json:"value,omitempty"`
}

type diskResponse struct {
	ID                 string              `json:"id"`
	Model              string              `json:"model"`
	Transport          hoststate.Transport `json:"transport"`
	CapacityBytes      uint64              `json:"capacityBytes"`
	Rotational         bool                `json:"rotational"`
	Removable          bool                `json:"removable"`
	InUse              bool                `json:"inUse"`
	Filesystems        []string            `json:"filesystems"`
	Role               hoststate.DiskRole  `json:"role"`
	Health             hoststate.Health    `json:"health"`
	SMARTStatus        hoststate.Health    `json:"smartStatus"`
	Eligible           bool                `json:"eligibleForDataVolume"`
	IneligibleReasons  []string            `json:"ineligibleReasons"`
	TemperatureCelsius *int                `json:"temperatureCelsius,omitempty"`
	// TemperatureHotCelsius comes with TemperatureCelsius: where the disk
	// counts as running hot and the system health reports it.
	TemperatureHotCelsius *int `json:"temperatureHotCelsius,omitempty"`
}

type disksResponse struct {
	ObservedAt string         `json:"observedAt"`
	Items      []diskResponse `json:"items"`
}

type hostStateResponse struct {
	DataSource     DataSource          `json:"dataSource"`
	ProductVersion string              `json:"productVersion"`
	ObservedAt     string              `json:"observedAt"`
	System         systemStateResponse `json:"system"`
	Disks          []diskResponse      `json:"disks"`
}

type metricsResponse struct {
	DataSource DataSource             `json:"dataSource"`
	ObservedAt string                 `json:"observedAt"`
	CPU        cpuMetricsResponse     `json:"cpu"`
	Memory     memoryMetricsResponse  `json:"memory"`
	Network    networkMetricsResponse `json:"network"`
}

type cpuMetricsResponse struct {
	UsagePercent float64 `json:"usagePercent"`
	LogicalCores int     `json:"logicalCores"`
}

type memoryMetricsResponse struct {
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
}

type networkMetricsResponse struct {
	ReceiveBytesPerSecond  uint64 `json:"receiveBytesPerSecond"`
	TransmitBytesPerSecond uint64 `json:"transmitBytesPerSecond"`
}

func mapSystem(system hoststate.System, assessed systemHealth) systemStateResponse {
	return systemStateResponse{
		ID:       system.ID.String(),
		Hostname: system.Hostname,
		OperatingSystem: operatingSystemResponse{
			Name:    system.OperatingSystem.Name,
			Version: system.OperatingSystem.Version,
		},
		Architecture:   system.Architecture,
		UptimeSeconds:  system.UptimeSeconds,
		Health:         assessed.health,
		HealthFindings: assessed.findings,
		Storage:        mapSystemStorage(system.Storage),
		Thermal:        mapThermal(system.Thermal),
	}
}

func mapDisks(disks []hoststate.Disk) []diskResponse {
	items := make([]diskResponse, len(disks))
	for i, disk := range disks {
		items[i] = mapDisk(disk)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

func mapDisk(disk hoststate.Disk) diskResponse {
	filesystems := append([]string(nil), disk.Filesystems...)
	if filesystems == nil {
		filesystems = []string{}
	}
	reasons := make([]string, 0, 4)
	for _, issue := range disk.ObservationIssues {
		reasons = append(reasons, string(issue))
	}
	switch disk.Role {
	case hoststate.DiskRoleSystem:
		reasons = append(reasons, "system_disk")
	case hoststate.DiskRoleData:
		reasons = append(reasons, "data_volume")
	}
	if disk.Transport == hoststate.TransportUSB || disk.Transport == hoststate.TransportUnknown {
		reasons = append(reasons, "unsupported_transport")
	}
	if disk.Removable {
		reasons = append(reasons, "removable")
	}
	if disk.InUse {
		reasons = append(reasons, "in_use")
	}
	var hot *int
	if disk.TemperatureCelsius != nil {
		hot = new(hoststate.DiskHotCelsius(disk.Rotational))
	}
	return diskResponse{
		ID: disk.ID.String(), Model: disk.Model, Transport: disk.Transport,
		CapacityBytes: disk.CapacityBytes, Rotational: disk.Rotational,
		Removable: disk.Removable, InUse: disk.InUse, Filesystems: filesystems,
		Role: disk.Role, Health: disk.Health, SMARTStatus: disk.SMARTStatus,
		Eligible:          len(reasons) == 0 && disk.Role == hoststate.DiskRoleUnassigned,
		IneligibleReasons: reasons, TemperatureCelsius: disk.TemperatureCelsius,
		TemperatureHotCelsius: hot,
	}
}
