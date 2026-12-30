package photoservice

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestGateWaitsForPressureToFallWellBelowItsLimit(t *testing.T) {
	cpu := 15.0
	gate := &Gate{
		quiet: time.Minute,
		now:   func() time.Time { return time.Date(2026, 10, 13, 9, 0, 0, 0, time.UTC) },
		pressure: func(resource string) (float64, error) {
			if resource == "cpu" {
				return cpu, nil
			}
			return 0, nil
		},
	}
	open := func() bool { ok, _ := gate.Open(context.Background(), 0); return ok }
	if open() {
		t.Fatal("Open() with others waiting 15% of the time = open")
	}
	// Hovering just under the limit keeps work stopped, so it does not
	// start and stop every few seconds.
	cpu = 8
	if open() {
		t.Fatal("Open() just under the limit after being over it = open")
	}
	cpu = 4
	if !open() {
		t.Fatal("Open() well under the limit = closed")
	}
	cpu = 8
	if !open() {
		t.Fatal("Open() under the limit while open = closed")
	}
}

func TestPressureIsTheDeviceWorkOutsideTheAIWorker(t *testing.T) {
	mount := t.TempDir()
	root := "/system.slice/docker-1.scope" // as in the system test's container
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	psi := func(some float64) string {
		return "some avg10=" + formatFloat(some) + " avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"
	}
	write(filepath.Join(mount, root, "system.slice/cpu.pressure"), psi(3.5))
	write(filepath.Join(mount, root, "user.slice/cpu.pressure"), psi(12.25))
	write(filepath.Join(mount, root, "anas-ai.slice/cpu.pressure"), psi(90)) // the Worker's own waiting
	self := filepath.Join(t.TempDir(), "cgroup")
	write(self, "0::"+root+"/system.slice/anas-photos.service\n")

	found := systemSlices(self, mount)
	want := []string{filepath.Join(mount, root, "system.slice"), filepath.Join(mount, root, "user.slice")}
	if !slices.Equal(found, want) {
		t.Fatalf("systemSlices() = %v, want %v", found, want)
	}
	if value, err := othersPressure(found)("cpu"); err != nil || value != 12.25 {
		t.Fatalf("cpu pressure = %v, %v; want the user slice's 12.25 and never the Worker's", value, err)
	}
	if _, err := othersPressure(found)("io"); err == nil {
		t.Fatal("io pressure without any io.pressure file has no error")
	}

	write(self, "0::/user.slice/user-1000.slice/session-2.scope\n")
	if found := systemSlices(self, mount); found != nil {
		t.Fatalf("systemSlices() outside a service = %v, want none", found)
	}
}

func formatFloat(value float64) string { return strconv.FormatFloat(value, 'f', 2, 64) }

func TestGateWaitsForQuietAndLowPressure(t *testing.T) {
	now := time.Date(2026, 10, 9, 9, 0, 0, 0, time.UTC)
	pressure := map[string]float64{"cpu": 2, "io": 1, "memory": 0}
	gate := &Gate{
		quiet: 5 * time.Minute,
		now:   func() time.Time { return now },
		pressure: func(resource string) (float64, error) {
			value, ok := pressure[resource]
			if !ok {
				return 0, errors.New("no pressure information")
			}
			return value, nil
		},
	}
	open := func() (bool, string) { return gate.Open(context.Background(), 0) }

	gate.Touch()
	if ok, reason := open(); ok || reason != "foreground" {
		t.Fatalf("Open() right after use = %v, %q; want closed for foreground", ok, reason)
	}
	now = now.Add(5 * time.Minute)
	if ok, reason := open(); !ok {
		t.Fatalf("Open() after the quiet period = closed (%s)", reason)
	}

	pressure["io"] = 30
	if ok, reason := open(); ok || reason != "io_pressure" {
		t.Fatalf("Open() under I/O pressure = %v, %q", ok, reason)
	}
	// A kernel without pressure information leaves only the activity check.
	delete(pressure, "io")
	if ok, _ := open(); !ok {
		t.Fatal("Open() without I/O pressure information = closed")
	}

	// AI leaves a reserve of memory for the user.
	free := uint64(4 << 30)
	gate.available = func() (uint64, error) { return free, nil }
	if ok, _ := open(); !ok {
		t.Fatal("Open() with memory to spare = closed")
	}
	free = MemoryReserve - 1
	if ok, reason := open(); ok || reason != "memory_low" {
		t.Fatalf("Open() below the memory reserve = %v, %q", ok, reason)
	}
}

func TestModelsLoadOnlyIfTheReserveStaysFree(t *testing.T) {
	const need = 1536 << 20
	var free, held uint64
	var logged bytes.Buffer
	gate := &Gate{
		now:          func() time.Time { return time.Date(2026, 10, 28, 20, 0, 0, 0, time.UTC) },
		pressure:     func(string) (float64, error) { return 0, nil },
		available:    func() (uint64, error) { return free, nil },
		workerMemory: func() uint64 { return held },
		logger:       slog.New(slog.NewTextHandler(&logged, nil)),
	}
	open := func(need uint64) (bool, string) { return gate.Open(context.Background(), need) }

	// A Worker that is not running waits for room for all of its models.
	free = MemoryReserve + need - 1
	if ok, reason := open(need); ok || reason != "memory_for_models" {
		t.Fatalf("Open() without room for the models = %v, %q", ok, reason)
	}
	if ok, reason := open(0); !ok {
		t.Fatalf("Open() for work that loads no model = closed (%s)", reason)
	}
	free = MemoryReserve + need
	if ok, reason := open(need); !ok {
		t.Fatalf("Open() with room for the models = closed (%s)", reason)
	}
	// Models already loaded need no more room, so a scan is not stopped by
	// the memory its own models take.
	held, free = need, MemoryReserve
	if ok, reason := open(need); !ok {
		t.Fatalf("Open() with the models loaded = closed (%s)", reason)
	}
	held, free = need/2, MemoryReserve+need/2-1
	if ok, reason := open(need); ok || reason != "memory_for_models" {
		t.Fatalf("Open() without room for the other half = %v, %q", ok, reason)
	}
	// Below the reserve the models are released, whatever they take.
	free = MemoryReserve - 1
	if ok, reason := open(need); ok || reason != "memory_low" {
		t.Fatalf("Open() below the reserve = %v, %q", ok, reason)
	}

	want := []string{
		`msg="AI work waits for memory to load its models" need_mib=1536 available_mib=2559 load_mib=1536 reserve_mib=1024`,
		`msg="AI work has memory to load its models" need_mib=1536 available_mib=2560 load_mib=1536`,
		`msg="AI work waits for memory to load its models" need_mib=1536 available_mib=1791 load_mib=768 reserve_mib=1024`,
		`msg="AI work yields to low memory" available_mib=1023 reserve_mib=1024`,
	}
	lines := strings.Split(strings.TrimSpace(logged.String()), "\n")
	if len(lines) != len(want) {
		t.Fatalf("log =\n%s\nwant %d lines", logged.String(), len(want))
	}
	for i, line := range lines {
		if !strings.HasSuffix(line, want[i]) {
			t.Fatalf("log line %d = %s\nwant it to end with %s", i+1, line, want[i])
		}
	}
}

// A round asks about the photos' models and then about the text reader,
// which takes more. Memory enough for the first alone is one state, said
// once, not a change at every round.
func TestMemoryForOneNeedAndNotTheOtherIsLoggedOnce(t *testing.T) {
	const models, reader = 1536 << 20, 3072 << 20
	var free uint64
	var logged bytes.Buffer
	gate := &Gate{
		now:       func() time.Time { return time.Date(2026, 11, 19, 20, 0, 0, 0, time.UTC) },
		pressure:  func(string) (float64, error) { return 0, nil },
		available: func() (uint64, error) { return free, nil },
		logger:    slog.New(slog.NewTextHandler(&logged, nil)),
	}
	free = MemoryReserve + models
	for range 3 {
		if ok, reason := gate.Open(context.Background(), models); !ok {
			t.Fatalf("Open() with room for the photos' models = closed (%s)", reason)
		}
		if ok, reason := gate.Continue(context.Background(), reader); ok || reason != "memory_for_models" {
			t.Fatalf("Continue() without room for the reader = %v, %q", ok, reason)
		}
	}
	free = MemoryReserve + reader
	for range 2 {
		for _, need := range []uint64{models, reader} {
			if ok, reason := gate.Open(context.Background(), need); !ok {
				t.Fatalf("Open() with room for both = closed (%s)", reason)
			}
		}
	}
	want := []string{
		`msg="AI work waits for memory to load its models" need_mib=3072 available_mib=2560 load_mib=3072 reserve_mib=1024`,
		`msg="AI work has memory to load its models" need_mib=3072 available_mib=4096 load_mib=3072`,
	}
	lines := strings.Split(strings.TrimSpace(logged.String()), "\n")
	if len(lines) != len(want) {
		t.Fatalf("log =\n%s\nwant %d lines", logged.String(), len(want))
	}
	for i, line := range lines {
		if !strings.HasSuffix(line, want[i]) {
			t.Fatalf("log line %d = %s\nwant it to end with %s", i+1, line, want[i])
		}
	}
}

func TestTheWorkerHoldsWhatItsCgroupHolds(t *testing.T) {
	mount := t.TempDir()
	root := "/system.slice/docker-1.scope" // as in the system test's container
	self := filepath.Join(t.TempDir(), "cgroup")
	if err := os.WriteFile(self, []byte("0::"+root+"/system.slice/anas-photos.service\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cgroup := workerCgroup(self, mount)
	if want := filepath.Join(mount, root, "anas.slice", "anas-ai.slice", "anas-ai.service"); cgroup != want {
		t.Fatalf("workerCgroup() = %s, want %s", cgroup, want)
	}
	held := cgroupMemory(cgroup)
	if value := held(); value != 0 {
		t.Fatalf("a Worker that is not running holds %d bytes", value)
	}
	if err := os.MkdirAll(cgroup, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cgroup, "memory.current"), []byte("734003200\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if value := held(); value != 734003200 {
		t.Fatalf("the Worker holds %d bytes, want 734003200", value)
	}

	if err := os.WriteFile(self, []byte("0::/user.slice/user-1000.slice/session-2.scope\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if cgroup := workerCgroup(self, mount); cgroup != "" || cgroupMemory(cgroup) != nil {
		t.Fatalf("workerCgroup() outside a service = %q, want none", cgroup)
	}
}

func TestGateRecordsWhatHeldAIWorkBack(t *testing.T) {
	slice := filepath.Join(t.TempDir(), "system.slice")
	write := func(member string, some float64) {
		t.Helper()
		path := filepath.Join(slice, member, "io.pressure")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		content := "some avg10=" + formatFloat(some) + " avg60=0.00 avg300=0.00 total=1\n"
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("", 12.3)
	write("anas-host-agent.service", 8.1)
	write("anas-photos.service", 4)
	write("smartmontools.service", 0)
	free := uint64(4 << 30)
	var logged bytes.Buffer
	gate := &Gate{
		now:       func() time.Time { return time.Date(2026, 10, 13, 20, 0, 0, 0, time.UTC) },
		watched:   []string{slice},
		pressure:  othersPressure([]string{slice}),
		available: func() (uint64, error) { return free, nil },
		logger:    slog.New(slog.NewTextHandler(&logged, nil)),
	}
	open := func() (bool, string) { return gate.Open(context.Background(), 0) }

	// Each change is recorded once, however often the gate is asked.
	for range 3 {
		if ok, reason := open(); ok || reason != "io_pressure" {
			t.Fatalf("Open() = %v, %q; want closed for I/O pressure", ok, reason)
		}
	}
	write("", 3)
	if ok, reason := open(); !ok {
		t.Fatalf("Open() once the pressure halved = closed (%s)", reason)
	}
	free = MemoryReserve - 1<<20
	for range 2 {
		if ok, reason := open(); ok || reason != "memory_low" {
			t.Fatalf("Open() = %v, %q; want closed for low memory", ok, reason)
		}
	}
	free = 4 << 30
	if ok, reason := open(); !ok {
		t.Fatalf("Open() with memory again = closed (%s)", reason)
	}

	want := []string{
		`msg="AI work yields to pressure" resource=io avg10=12.3 limit=10 system.slice="12.30: anas-host-agent.service 8.10, anas-photos.service 4.00"`,
		`msg="AI work no longer yields to pressure" resource=io avg10=3 below=5`,
		`msg="AI work yields to low memory" available_mib=1023 reserve_mib=1024`,
		`msg="AI work no longer yields to low memory" available_mib=4096`,
	}
	lines := strings.Split(strings.TrimSpace(logged.String()), "\n")
	if len(lines) != len(want) {
		t.Fatalf("log =\n%s\nwant %d lines", logged.String(), len(want))
	}
	for i, line := range lines {
		if !strings.HasSuffix(line, want[i]) {
			t.Fatalf("log line %d = %s\nwant it to end with %s", i+1, line, want[i])
		}
	}
}

func TestGateStaysClosedWhileARequestIsServed(t *testing.T) {
	now := time.Date(2026, 10, 19, 9, 0, 0, 0, time.UTC)
	gate := &Gate{quiet: time.Minute, now: func() time.Time { return now }, pressure: func(string) (float64, error) { return 0, nil }}
	done := gate.Use()
	// A video played for longer than the quiet period is still use.
	now = now.Add(time.Hour)
	if ok, reason := gate.Open(context.Background(), 0); ok || reason != "foreground" {
		t.Fatalf("Open() while a video plays = %v, %q", ok, reason)
	}
	done()
	now = now.Add(time.Minute - time.Second)
	if ok, _ := gate.Open(context.Background(), 0); ok {
		t.Fatal("Open() within the quiet period after playing ended = open")
	}
	now = now.Add(time.Second)
	if ok, _ := gate.Open(context.Background(), 0); !ok {
		t.Fatal("Open() a quiet period after playing ended = closed")
	}
}

// Work already running stops at once for someone using the library or for
// short memory, whatever the processor does meanwhile; pressure from the
// device's other work only holds the next item back.
func TestRunningWorkStopsForUseAndMemoryAlone(t *testing.T) {
	now := time.Date(2026, 11, 18, 22, 0, 0, 0, time.UTC)
	cpu, free := 30.0, uint64(MemoryReserve*2)
	gate := &Gate{
		quiet: time.Minute,
		now:   func() time.Time { return now },
		pressure: func(resource string) (float64, error) {
			if resource == "cpu" {
				return cpu, nil
			}
			return 0, nil
		},
		available: func() (uint64, error) { return free, nil },
	}
	gate.lastUse.Store(now.Add(-time.Hour).UnixNano())
	ctx := context.Background()
	if ok, reason := gate.Open(ctx, 0); ok || reason != "cpu_pressure" {
		t.Fatalf("Open() under processor pressure = %v, %q", ok, reason)
	}
	if ok, reason := gate.Continue(ctx, 0); !ok {
		t.Fatalf("Continue() under processor pressure alone = closed (%s)", reason)
	}
	free = MemoryReserve - 1
	if ok, reason := gate.Open(ctx, 0); ok || reason != "cpu_pressure" {
		t.Fatalf("Open() with both = %v, %q", ok, reason)
	}
	if ok, reason := gate.Continue(ctx, 0); ok || reason != "memory_low" {
		t.Fatalf("Continue() with memory short under processor pressure = %v, %q", ok, reason)
	}
	free, cpu = MemoryReserve*2, 0
	done := gate.Use()
	defer done()
	if ok, reason := gate.Continue(ctx, 0); ok || reason != "foreground" {
		t.Fatalf("Continue() while the library is in use = %v, %q", ok, reason)
	}
}

// The work a member waits for, such as the montage center's analysis, does
// not wait for the photo library to be quiet, but it waits for memory and
// for the device's other work as any background work does.
func TestAMembersWorkIsNotHeldBackByUseOfTheLibrary(t *testing.T) {
	now := time.Date(2026, 11, 19, 20, 0, 0, 0, time.UTC)
	cpu, free := 0.0, uint64(MemoryReserve*2)
	gate := &Gate{
		quiet: time.Minute,
		now:   func() time.Time { return now },
		pressure: func(resource string) (float64, error) {
			if resource == "cpu" {
				return cpu, nil
			}
			return 0, nil
		},
		available: func() (uint64, error) { return free, nil },
	}
	ctx := context.Background()
	done := gate.Use()
	defer done()
	if ok, reason := gate.Open(ctx, 0); ok || reason != "foreground" {
		t.Fatalf("Open() while the library is in use = %v, %q", ok, reason)
	}
	if ok, reason := gate.OpenForMember(ctx, 0); !ok {
		t.Fatalf("OpenForMember() while the library is in use = closed (%s)", reason)
	}
	if ok, reason := gate.ContinueForMember(ctx, 0); !ok {
		t.Fatalf("ContinueForMember() while the library is in use = closed (%s)", reason)
	}
	cpu = 30
	if ok, reason := gate.OpenForMember(ctx, 0); ok || reason != "cpu_pressure" {
		t.Fatalf("OpenForMember() under processor pressure = %v, %q", ok, reason)
	}
	if ok, reason := gate.ContinueForMember(ctx, 0); !ok {
		t.Fatalf("ContinueForMember() under processor pressure alone = closed (%s)", reason)
	}
	cpu, free = 0, MemoryReserve-1
	if ok, reason := gate.ContinueForMember(ctx, 0); ok || reason != "memory_low" {
		t.Fatalf("ContinueForMember() with memory short = %v, %q", ok, reason)
	}
}

// A search nobody asked for yet loads its models whoever uses the library and
// however busy the device is, but only while memory to leave stays free.
func TestTheSearchsModelsAreLoadedAheadIntoMemoryToSpare(t *testing.T) {
	// ready is what a Worker with the text encoder loaded held on the demo
	// machine (2026-12-29), less than half of its peak.
	const need, leave, ready = 1536 << 20, 512 << 20, 663 << 20
	var free, held uint64
	gate := NewGate(time.Hour, nil)
	gate.pressure = func(string) (float64, error) { return 100, nil }
	gate.available = func() (uint64, error) { return free, nil }
	gate.workerMemory = func() uint64 { return held }
	for _, c := range []struct {
		name       string
		free, held uint64
		want       bool
	}{
		{"room for the models", leave + need, 0, true},
		{"no room for all of them", leave + need - 1, 0, false},
		{"loaded, enough left", leave, ready, true},
		{"loaded, memory short", leave - 1, ready, false},
	} {
		free, held = c.free, c.held
		if got := gate.HasRoom(need, leave); got != c.want {
			t.Errorf("%s: HasRoom() = %v", c.name, got)
		}
	}
}
