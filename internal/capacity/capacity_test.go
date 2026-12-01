package capacity

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestAdmitsKeepsTheReserveFree(t *testing.T) {
	const gib = uint64(1 << 30)
	for _, test := range []struct {
		name                       string
		total, available, incoming uint64
		want                       bool
	}{
		{"5% of a large volume", 1000 * gib, 60 * gib, 10 * gib, true},
		{"exactly the 5% reserve left", 1000 * gib, 60 * gib, 10*gib + 1, false},
		{"small volume keeps 10 GiB", 100 * gib, 15 * gib, 5 * gib, true},
		{"small volume below 10 GiB", 100 * gib, 15 * gib, 5*gib + 1, false},
		{"more than is available", 100 * gib, 15 * gib, 16 * gib, false},
		{"nothing incoming on a full volume", 100 * gib, 9 * gib, 0, false},
	} {
		if got := admits(test.total, test.available, test.incoming); got != test.want {
			t.Errorf("%s: admits(%d, %d, %d) = %v, want %v", test.name, test.total, test.available, test.incoming, got, test.want)
		}
	}
}

// Exercise the packaged dfree script with the same capacity policy as Web
// writes. A synthetic statfs keeps the percentage case independent of disk size.
func TestSambaReportsSpaceBeyondReserve(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "stat"), []byte("#!/bin/sh\nprintf '%s\\n' \"$TEST_STATFS\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	const gib = uint64(1 << 30)
	for _, tc := range []struct {
		name             string
		total, available uint64
	}{
		{"minimum", 64 * gib, 32 * gib},
		{"percentage", 500 * gib, 50 * gib},
		{"at reserve", 500 * gib, 25 * gib},
		{"below reserve", 64 * gib, 9 * gib},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TEST_STATFS", fmt.Sprintf("%d %d 4096", tc.total/4096, tc.available/4096))
			out, err := exec.Command("sh", "../../deploy/samba/dfree.sh", ".").CombinedOutput()
			if err != nil {
				t.Fatalf("dfree: %v: %s", err, out)
			}
			var total, free, unit uint64
			if _, err := fmt.Sscan(string(out), &total, &free, &unit); err != nil {
				t.Fatal(err)
			}
			// Samba 4.22 substitutes 1024 for zero, then reports whole KiB.
			if free == 0 {
				free = 1024
			}
			reserve := Reserve(tc.total)
			want := (max(tc.available, reserve) - reserve) / 1024
			if total*unit != tc.total || free*unit/1024 != want {
				t.Errorf("dfree %q gives %d bytes total and %d KiB free, want %d and %d", out, total*unit, free*unit/1024, tc.total, want)
			}
		})
	}
}
