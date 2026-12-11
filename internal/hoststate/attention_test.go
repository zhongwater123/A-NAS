package hoststate

import "testing"

func TestNeedsAdministrator(t *testing.T) {
	for _, test := range []struct {
		name     string
		findings []Finding
		want     bool
	}{
		{"healthy", nil, false},
		{"a disk failing", []Finding{{Code: FindingDiskFailing, Severity: HealthCritical}}, true},
		{"the data volume offline", []Finding{{Code: FindingVolumeOffline, Severity: HealthCritical}}, true},
		{"a disk warning", []Finding{{Code: FindingDiskWarning, Severity: HealthWarning}}, true},
		{"nearly full", []Finding{{Code: FindingVolumeNearlyFull, Severity: HealthWarning}}, true},
		{"only hot, unknown or counted", []Finding{
			{Code: FindingDiskHot, Severity: HealthWarning},
			{Code: FindingCPUHot, Severity: HealthWarning},
			{Code: FindingDiskHealthUnknown, Severity: HealthWarning},
			{Code: FindingVolumeErrors, Severity: HealthWarning},
			{Code: FindingVolumeReconcileFailed, Severity: HealthWarning},
		}, false},
	} {
		if got := NeedsAdministrator(test.findings); got != test.want {
			t.Errorf("%s: %v, want %v", test.name, got, test.want)
		}
	}
}
