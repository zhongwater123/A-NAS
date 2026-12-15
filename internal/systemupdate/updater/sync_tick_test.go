package updater

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTickStopsAfterRefusingAStagedPush(t *testing.T) {
	t.Run("packages", func(t *testing.T) {
		host := newFakeHost()
		s, now := newService(t, host)
		s.Staging = filepath.Join(t.TempDir(), "staging")
		s.FreeBytes = func(string) (int64, error) { return spaceMargin + 50, nil }
		writeFile(t, filepath.Join(s.Staging, "dists/dev/InRelease"), "signed")
		before := run(t, s, RequestCheck)
		writeFile(t, filepath.Join(s.Staging, "pool/model.deb"), strings.Repeat("m", 100))
		*now = now.Add(checkInterval)
		host.calls = nil
		after := run(t, s, RequestTick)
		assertTickKeptLastCheckedVersion(t, before, after)
		if host.ran("apt-get update") {
			t.Fatal("apt was asked to check again after a refused push")
		}
		gone(t, filepath.Join(s.Local, "pool/model.deb"))
	})

	t.Run("images", func(t *testing.T) {
		s, _ := newImageService(t)
		now := s.now()
		s.Now = func() time.Time { return now }
		s.FreeBytes = func(string) (int64, error) { return spaceMargin + 1<<20, nil }
		publish(t, s.Staging, "1002", "1.0.2", "1001", nil)
		before := runImage(t, s, RequestCheck, "owner")
		writeFile(t, filepath.Join(s.Staging, "product", productFile("1003")), strings.Repeat("p", 100))
		s.FreeBytes = func(string) (int64, error) { return spaceMargin + 50, nil }
		now = now.Add(checkInterval)
		after := runImage(t, s, RequestTick, "owner")
		assertTickKeptLastCheckedVersion(t, before, after)
		gone(t, filepath.Join(s.Updates, "product", productFile("1003")))
	})
}

func assertTickKeptLastCheckedVersion(t *testing.T, before, after State) {
	t.Helper()
	if before.Phase != PhaseReady || before.Candidate == "" || before.CheckedAt.IsZero() {
		t.Fatalf("fixture did not leave a checked version ready: %+v", before)
	}
	if after.Phase != before.Phase || after.Candidate != before.Candidate || !after.CheckedAt.Equal(before.CheckedAt) || after.Problem != nil {
		t.Fatalf("refused push changed the last successful check: before phase=%q candidate=%q at %v; after phase=%q candidate=%q at %v, problem=%+v",
			before.Phase, before.Candidate, before.CheckedAt, after.Phase, after.Candidate, after.CheckedAt, after.Problem)
	}
	// Both pushes need 100 bytes with only 50 available above the margin.
	if len(after.Records) == 0 || after.Records[0].Kind != RecordCheckFailed ||
		after.Records[0].Problem == nil || after.Records[0].Problem.Code != ProblemDiskSpace || after.Records[0].Problem.Detail != "50" {
		t.Fatalf("latest activity did not record the 50-byte shortfall: %+v", after.Records)
	}
}
