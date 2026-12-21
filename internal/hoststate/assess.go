package hoststate

import (
	"slices"

	"github.com/zhongwater123/A-NAS/internal/capacity"
)

// A system is as healthy as the worst fact observed about it
// (docs/specs/system-health.md). Each Finding is one such fact, worded for
// the device owner by the web desktop.

// FindingCode names one reason a system is not plainly healthy.
type FindingCode string

const (
	// FindingDiskFailing: a disk's SMART self-assessment failed.
	FindingDiskFailing FindingCode = "disk_failing"
	// FindingDiskWarning: a disk reports a problem short of failing.
	FindingDiskWarning FindingCode = "disk_warning"
	// FindingDiskHealthUnknown: no SMART verdict for the system or data disk.
	FindingDiskHealthUnknown FindingCode = "disk_health_unknown"
	// FindingDiskHot: a disk is at or above its temperature limit; Value is
	// the temperature in °C.
	FindingDiskHot FindingCode = "disk_hot"
	// FindingCPUHot: the CPU is at or above its hot limit, close to where it
	// throttles; Value is the temperature in °C.
	FindingCPUHot FindingCode = "cpu_hot"
	// FindingVolumeOffline: the registered data volume is not mounted.
	FindingVolumeOffline FindingCode = "volume_offline"
	// FindingVolumeDegraded: the data volume runs without one of its disks,
	// so a mirror has no second copy of what it writes now (ADR 0025).
	FindingVolumeDegraded FindingCode = "volume_degraded"
	// FindingVolumeReadOnly: the data volume is mounted read-only.
	FindingVolumeReadOnly FindingCode = "volume_read_only"
	// FindingVolumeFull: the data volume is inside the reserve writers keep
	// free, so uploads and new files are refused; Value is the percentage used.
	FindingVolumeFull FindingCode = "volume_full"
	// FindingVolumeNearlyFull: the data volume is 90% used or more; Value is
	// the percentage used.
	FindingVolumeNearlyFull FindingCode = "volume_nearly_full"
	// FindingVolumeErrors: Btrfs has counted errors on the data volume since
	// it was created; Value is their number.
	FindingVolumeErrors FindingCode = "volume_errors"
	// FindingVolumeReconcileFailed: the Host Agent could not bring the data
	// volume's space permissions, identity manifest or Samba configuration in
	// line. A read-only volume already explains it and is reported instead.
	FindingVolumeReconcileFailed FindingCode = "volume_reconcile_failed"
)

const (
	// hotRotationalCelsius and hotSolidStateCelsius are where a hard disk
	// and an SSD run hotter than they are made to: desktop hard disks are
	// rated to about 60 °C, NVMe drives start throttling near 70 °C.
	hotRotationalCelsius = 55
	hotSolidStateCelsius = 70
	// nearlyFullPercent is where the data volume needs the owner's attention.
	nearlyFullPercent = 90
)

// DiskHotCelsius is the temperature at which a disk counts as running hot.
func DiskHotCelsius(rotational bool) int {
	if rotational {
		return hotRotationalCelsius
	}
	return hotSolidStateCelsius
}

// Finding is one fact that keeps a system from being plainly healthy.
type Finding struct {
	Code     FindingCode
	Severity Health
	// DiskID is the disk the finding is about; zero for the system.
	DiskID ResourceID
	// Value is the temperature, percentage or count the code describes.
	Value *int64
}

// Expectations are what the host state alone cannot tell.
type Expectations struct {
	// DataVolume is set once a data volume was created, so a data disk
	// should be mounted.
	DataVolume bool
	// DataVolumeFilesystemUUID, when known, identifies the registered volume.
	DataVolumeFilesystemUUID string
}

// Assess returns how healthy the observed system is, with the reasons,
// most severe first. It is unknown only when no disk was observed.
func Assess(state State, expected Expectations) (Health, []Finding) {
	if len(state.Disks) == 0 {
		return HealthUnknown, nil
	}
	var findings []Finding
	add := func(code FindingCode, severity Health, disk ResourceID, value *int64) {
		findings = append(findings, Finding{Code: code, Severity: severity, DiskID: disk, Value: value})
	}
	otherMount := expected.DataVolume && state.DataVolume.HasDifferentFilesystemUUID(expected.DataVolumeFilesystemUUID)
	dataDisk, readOnly := false, false
	for _, disk := range state.Disks {
		inService := disk.Role == DiskRoleSystem || disk.Role == DiskRoleData
		switch disk.Health {
		case HealthCritical:
			add(FindingDiskFailing, HealthCritical, disk.ID, nil)
		case HealthWarning:
			add(FindingDiskWarning, HealthWarning, disk.ID, nil)
		case HealthHealthy:
		default:
			if inService {
				add(FindingDiskHealthUnknown, HealthWarning, disk.ID, nil)
			}
		}
		if disk.TemperatureCelsius != nil && *disk.TemperatureCelsius >= DiskHotCelsius(disk.Rotational) {
			add(FindingDiskHot, HealthWarning, disk.ID, new(int64(*disk.TemperatureCelsius)))
		}
		if otherMount || disk.Role != DiskRoleData {
			continue
		}
		dataDisk = true
		if disk.FilesystemReadOnly {
			readOnly = true
			add(FindingVolumeReadOnly, HealthCritical, disk.ID, nil)
		}
		if disk.FilesystemCapacityBytes != nil && disk.FilesystemAvailableBytes != nil && *disk.FilesystemCapacityBytes > 0 {
			total, available := *disk.FilesystemCapacityBytes, min(*disk.FilesystemAvailableBytes, *disk.FilesystemCapacityBytes)
			used := total - available
			percent := new(int64((used*100 + total/2) / total))
			switch {
			case available < capacity.Reserve(total):
				add(FindingVolumeFull, HealthCritical, disk.ID, percent)
			case used*100 >= total*nearlyFullPercent:
				add(FindingVolumeNearlyFull, HealthWarning, disk.ID, percent)
			}
		}
		if disk.FilesystemErrors != nil && *disk.FilesystemErrors > 0 {
			add(FindingVolumeErrors, HealthWarning, disk.ID, new(int64(*disk.FilesystemErrors)))
		}
	}
	if thermal := state.System.Thermal; thermal != nil && thermal.CPU != nil && thermal.CPU.Celsius >= thermal.CPU.HotCelsius {
		add(FindingCPUHot, HealthWarning, ResourceID{}, new(int64(thermal.CPU.Celsius)))
	}
	if !otherMount && state.DataVolume != nil && state.DataVolume.MissingDevices > 0 {
		add(FindingVolumeDegraded, HealthCritical, ResourceID{}, new(int64(state.DataVolume.MissingDevices)))
	}
	if expected.DataVolume && !dataDisk {
		add(FindingVolumeOffline, HealthCritical, ResourceID{}, nil)
	}
	if state.ReconcileFailed && !readOnly {
		add(FindingVolumeReconcileFailed, HealthWarning, ResourceID{}, nil)
	}
	slices.SortStableFunc(findings, func(left, right Finding) int {
		return severityRank(right.Severity) - severityRank(left.Severity)
	})
	health := HealthHealthy
	if len(findings) > 0 {
		health = findings[0].Severity
	}
	return health, findings
}

func severityRank(health Health) int {
	switch health {
	case HealthCritical:
		return 2
	case HealthWarning:
		return 1
	default:
		return 0
	}
}

// NeedsAdministrator tells findings an administrator has to act on: every
// critical one, a disk that warns and a data volume nearly full. A hot disk
// or CPU, a disk whose health is unknown, filesystem errors counted and a
// failed reconcile are left out: they pass by themselves, or there is
// nothing to do at the NAS. E-ink screens say so in a line
// (docs/specs/eink-screens-second-batch.md, “NAS 健康一行”).
func NeedsAdministrator(findings []Finding) bool {
	for _, finding := range findings {
		if finding.Severity == HealthCritical || finding.Code == FindingDiskWarning || finding.Code == FindingVolumeNearlyFull {
			return true
		}
	}
	return false
}
