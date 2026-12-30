package photoservice

import "testing"

func TestMontageLanesFollowTheMachine(t *testing.T) {
	const mib = 1 << 20
	for _, machine := range []struct {
		processors int
		memoryMiB  uint64
		want       int
	}{
		{1, 1900, 1},
		{4, 7800, 1},
		{4, 64000, 1},
		{16, 3800, 1},
		{8, 7800, 2},
		{20, 128000, 2},
	} {
		if got := montageLanes(machine.processors, machine.memoryMiB*mib); got != machine.want {
			t.Errorf("%d processors, %d MiB: %d lanes, want %d", machine.processors, machine.memoryMiB, got, machine.want)
		}
	}
	if lanes := MontageLanes(); lanes != 1 && lanes != 2 {
		t.Errorf("this machine gets %d lanes", lanes)
	}
}
