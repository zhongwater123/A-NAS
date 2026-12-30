package updater

import (
	"bytes"
	"context"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// hostPaths are the paths of the NAS that the package's preinst and the
// restore name; the test puts a directory of its own before each.
var hostPaths = regexp.MustCompile(`/(?:var/lib/a-nas|var/backups/a-nas|srv/a-nas/data|run/systemd/system|opt/a-nas/current|spike)`)

// otherPaths finds a path of the host that hostPaths missed.
var otherPaths = regexp.MustCompile(`(?:^|[^\w.\x00])/(?:var|srv|run|opt|etc|usr|home|root|spike)\b`)

// relocated is the script on root in place of the host. It refuses one that
// names a path of the host it does not know, so that the test never writes
// outside root.
func relocated(t *testing.T, script, root string) string {
	t.Helper()
	moved := hostPaths.ReplaceAllString(script, root+"$0")
	if left := otherPaths.FindString(strings.ReplaceAll(moved, root, "\x00")); left != "" {
		t.Fatalf("the script names %q, which this test does not relocate", left)
	}
	return moved
}

// copiedStores finds the list of the data volume's databases in the preinst.
var copiedStores = regexp.MustCompile(`for store in ((?:[\w-]+/[\w-]+\.db ?)+); do`)

// restoringHost plays the host as fakeHost does, but runs what the service
// gives to sh, on root.
type restoringHost struct {
	*fakeHost
	t    *testing.T
	root string
}

func (h restoringHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	output, err := h.fakeHost.Run(ctx, name, args...)
	if name != "sh" || err != nil {
		return output, err
	}
	if len(args) < 2 || args[0] != "-c" {
		h.t.Fatalf("sh %q, want sh -c", args)
	}
	return exec.CommandContext(ctx, "sh", append([]string{"-c", relocated(h.t, args[1], h.root)}, args[2:]...)...).CombinedOutput()
}

// filesBelow reads every file below directory, by its path from there.
func filesBelow(t *testing.T, directory string) map[string]string {
	t.Helper()
	found := map[string]string{}
	err := filepath.WalkDir(directory, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		name, err := filepath.Rel(directory, path)
		found[name] = string(content)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// What the package's preinst copies before an update is what comes back when
// the update is undone: both scripts run here as they are, one after the
// other, on a directory in place of the host. Every database the preinst
// copies is as before the update, with the log it had then, and none keeps a
// log or an index of the release that failed.
func TestTheRestoreBringsBackWhatThePreinstCopied(t *testing.T) {
	root := t.TempDir()
	host := func(path string) string { return filepath.Join(root, path) }
	preinst, err := os.ReadFile("../../../deploy/debian/a-nas/DEBIAN/preinst")
	if err != nil {
		t.Fatal(err)
	}
	// The stores come from the preinst, so that one it copies and the
	// restore does not know fails here.
	listed := copiedStores.FindSubmatch(preinst)
	if listed == nil {
		t.Fatal("the preinst's list of stores is not where this test looks for it")
	}
	databases := []string{"var/lib/a-nas/control.db", "var/lib/a-nas/files.db"}
	for store := range strings.FieldsSeq(string(listed[1])) {
		databases = append(databases, "srv/a-nas/data/"+store)
	}
	// Every database has a log with committed changes, except files.db and
	// the shares', which were closed cleanly.
	before := map[string]string{}
	for _, database := range databases {
		before[database] = "before: " + database
		if database != "var/lib/a-nas/files.db" && database != "srv/a-nas/data/shares/catalog.db" {
			before[database+"-wal"] = "before: log of " + database
		}
	}
	for name, content := range before {
		writeFile(t, host(name), content)
	}

	// No account of the packages exists, and the data volume is mounted.
	// Without /run/systemd/system the script stops no service.
	commands := filepath.Join(t.TempDir(), "bin")
	for name, script := range map[string]string{"getent": "exit 2", "mountpoint": "exit 0", "systemctl": "exit 1"} {
		writeFile(t, filepath.Join(commands, name), "#!/bin/sh\n"+script+"\n")
		if err := os.Chmod(filepath.Join(commands, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	upgrade := exec.Command("bash", "-c", relocated(t, string(preinst), root), "preinst", "upgrade", "1")
	upgrade.Env = append(os.Environ(), "PATH="+commands+":"+os.Getenv("PATH"))
	if output, err := upgrade.CombinedOutput(); err != nil {
		t.Fatalf("preinst: %v\n%s", err, output)
	}
	copies, err := os.ReadDir(host("var/backups/a-nas"))
	if err != nil || len(copies) != 1 {
		t.Fatalf("the preinst left %v, %v; want one copy", copies, err)
	}
	backup := copies[0].Name()
	systemCopy, volumeCopy := host("var/backups/a-nas/"+backup), host("srv/a-nas/data/.a-nas-backups/"+backup)
	copied := []map[string]string{filesBelow(t, systemCopy), filesBelow(t, volumeCopy)}

	// The new release migrates every database and fails with its logs open.
	for _, database := range databases {
		for _, suffix := range []string{"", "-wal", "-shm"} {
			writeFile(t, host(database+suffix), "after: "+database+suffix)
		}
	}
	service, _ := newService(t, newFakeHost())
	service.Commands = restoringHost{fakeHost: newFakeHost(), t: t, root: root}
	if err := service.restoreDatabases(t.Context(), backup); err != nil {
		t.Fatal(err)
	}

	after := map[string]string{}
	for name, content := range filesBelow(t, root) {
		if !strings.Contains(name, "backups/") {
			after[name] = content
		}
	}
	for _, name := range slices.Sorted(maps.Keys(before)) {
		if after[name] != before[name] {
			t.Errorf("%s = %q after the restore, want %q", name, after[name], before[name])
		}
	}
	for _, name := range slices.Sorted(maps.Keys(after)) {
		if _, ok := before[name]; !ok {
			t.Errorf("%s is left of the release that failed", name)
		}
	}
	if now := []map[string]string{filesBelow(t, systemCopy), filesBelow(t, volumeCopy)}; !maps.Equal(now[0], copied[0]) || !maps.Equal(now[1], copied[1]) {
		t.Errorf("the restore changed the copies: %v, want %v", now, copied)
	}
}

// A copy that cannot be put back is a failure the caller hears of, not a
// restored database.
func TestARestoreWithoutItsCopyFails(t *testing.T) {
	root := t.TempDir()
	database := filepath.Join(root, "var/lib/a-nas/control.db")
	writeFile(t, database, "after")
	host := newFakeHost()
	service, _ := newService(t, host)
	service.Commands = restoringHost{fakeHost: host, t: t, root: root}
	if err := service.restoreDatabases(t.Context(), "20261216T000000Z-1"); err == nil {
		t.Error("restoring a copy that does not exist succeeded")
	}
	if !host.ran("systemctl start") {
		t.Errorf("the services were left stopped: %v", host.calls)
	}
	if content, err := os.ReadFile(database); err != nil || !bytes.Equal(content, []byte("after")) {
		t.Errorf("control.db = %q, %v; want it as it was", content, err)
	}
}

// Every service with a database stops before the copies go back and starts
// after them. The VideoCut service stops before the photo service, which a
// request of its would start again, and its socket for members' scheduled
// tasks before it, for the same reason.
func TestRestoringStopsTheServicesFirst(t *testing.T) {
	const socket, videocut = "anas-videocut-assistant.socket", "anas-videocut"
	host := newFakeHost()
	service, _ := newService(t, host)
	if err := service.restoreDatabases(t.Context(), "20261118T000000Z-1"); err != nil {
		t.Fatal(err)
	}
	at := func(verb, unit string) int {
		return slices.IndexFunc(host.calls, func(call string) bool {
			return strings.HasPrefix(call, "systemctl "+verb+" ") && slices.Contains(strings.Fields(call), unit)
		})
	}
	restored := slices.IndexFunc(host.calls, func(call string) bool { return strings.HasPrefix(call, "sh -c ") })
	for _, unit := range []string{
		socket, videocut, "anas-workspace", "anas-api", "anas-photos", "anas-shares", "anas-family", "anas-host-agent",
	} {
		stopped, started := at("stop", unit), at("start", unit)
		if stopped < 0 || stopped > restored || unit != socket && started < restored {
			t.Errorf("%s stops at %d and starts at %d, around the restore at %d", unit, stopped, started, restored)
		}
	}
	if at("stop", socket) > at("stop", videocut) || at("stop", videocut) > at("stop", "anas-photos") {
		t.Errorf("calls = %v; want the socket, the VideoCut service and the photo service stopped in this order", host.calls)
	}
}

// A service that does not stop may still write its database: no journal is
// deleted and nothing is copied. A release before the VideoCut or workspace
// service has no such unit, which systemctl says with exit status 5.
func TestNothingIsRestoredWhileAServiceMayRun(t *testing.T) {
	const socket = "systemctl stop anas-videocut-assistant.socket"
	for _, unit := range []string{"anas-videocut-assistant.socket", "anas-videocut", "anas-workspace", "anas-api"} {
		for _, status := range []exitStatus{1, 5} {
			host := newFakeHost()
			host.answers = map[string]answer{socket: {}} // its line also starts as the VideoCut service's does
			host.answers["systemctl stop "+unit] = answer{"Failed to stop", status}
			service, _ := newService(t, host)
			err := service.restoreDatabases(t.Context(), "20261118T000000Z-1")
			want := status == 5 && unit != "anas-api"
			if restored := host.restored() != ""; restored != want || (err == nil) != want {
				t.Errorf("%s ends with %v: restored = %t, err = %v; want %t", unit, status, restored, err, want)
			}
		}
	}
}
