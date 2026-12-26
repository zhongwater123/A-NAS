package linux_test

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/hostops/linux"
)

var assistantUnits = []string{
	"anas-assistant@alice.service", "anas-assistant-api@alice.service", "anas-assistant-api@alice.socket",
	"anas-assistant-cron@alice.service", "anas-assistant-curator@alice.service", "anas-assistant-curator@alice.timer",
	"anas-assistant-plan@alice.service", "anas-assistant-planapi@alice.service", "anas-assistant-planapi@alice.socket",
	"anas-assistant-net@alice.service",
}

// installedAssistant returns a system root with every assistant template and the files of
// the assistant's library that the Host Agent reads.
func installedAssistant(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	units := filepath.Join(root, "etc", "systemd", "system")
	if err := os.MkdirAll(units, 0o755); err != nil {
		t.Fatal(err)
	}
	library := filepath.Join(root, "usr", "lib", "a-nas", "assistant")
	if err := os.MkdirAll(filepath.Join(library, "managed"), 0o755); err != nil {
		t.Fatal(err)
	}
	policy := "mcp_servers:\n  anas:\n    trust: untrusted\n"
	for name, contents := range map[string]string{"managed/config.yaml": policy, "member-skill.md": "{{member}}\n"} {
		if err := os.WriteFile(filepath.Join(library, name), []byte(contents), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, template := range []string{"anas-assistant@.service", "anas-assistant-api@.service", "anas-assistant-api@.socket", "anas-assistant-cron@.service",
		"anas-assistant-curator@.service", "anas-assistant-curator@.timer", "anas-assistant-plan@.service", "anas-assistant-planapi@.service",
		"anas-assistant-planapi@.socket", "anas-assistant-net@.service"} {
		if err := os.WriteFile(filepath.Join(units, template), []byte("[Service]\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

type unavailableSamba struct{ *fakeHost }

func (h unavailableSamba) Run(ctx context.Context, name string, args []string, stdin string) ([]byte, error) {
	if name == "smbpasswd" {
		return nil, errors.New("Samba is unavailable")
	}
	return h.fakeHost.Run(ctx, name, args, stdin)
}

func TestDisabledAccountsStopAndMaskAssistantUnits(t *testing.T) {
	for _, operation := range []string{"disable", "sync", "Samba failure"} {
		t.Run(operation, func(t *testing.T) {
			root := installedAssistant(t)
			host := newFakeHost()
			var runner linux.CommandRunner = host
			if operation == "Samba failure" {
				runner = unavailableSamba{host}
			}
			executor := linux.NewExecutor(nil, runner, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
			var err error
			if operation == "sync" {
				err = executor.SyncIdentities(context.Background(), []accounts.Identity{{Username: "alice", UID: 20100, Role: accounts.RoleMember}})
			} else {
				err = executor.DisableCredential(context.Background(), "alice")
			}
			if operation == "Samba failure" {
				if err == nil {
					t.Fatal("Samba failure must still be reported")
				}
			} else if err != nil {
				t.Fatal(err)
			}
			for _, command := range []string{"disable", "mask --now"} {
				want := "systemctl " + command + " " + strings.Join(assistantUnits, " ")
				if !host.ran(want) {
					t.Errorf("assistant not fenced (%s):\n%s", command, strings.Join(host.commands, "\n"))
				}
			}
		})
	}
}

func TestDisableAssistantWithOnlyOptionalSocketInstalled(t *testing.T) {
	root := t.TempDir()
	units := filepath.Join(root, "etc", "systemd", "system")
	if err := os.MkdirAll(units, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(units, "anas-assistant-api@.socket"), []byte("[Socket]\n"), 0644); err != nil {
		t.Fatal(err)
	}
	host := newFakeHost()
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
	if err := executor.DisableCredential(context.Background(), "alice"); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"disable", "mask --now"} {
		if !host.ran("systemctl " + command + " anas-assistant-api@alice.socket") {
			t.Fatalf("commands: %v", host.commands)
		}
	}
	smb, stop := -1, -1
	for i, command := range host.commands {
		if strings.HasPrefix(command, "smbpasswd") {
			smb = i
		}
		if strings.HasPrefix(command, "systemctl disable") {
			stop = i
		}
	}
	if smb < 0 || stop < smb {
		t.Fatalf("SMB must be revoked first: %v", host.commands)
	}
}

// keptSystemd is systemd while the Product Service keeps alice's instance
// running: whenever systemctl stops units, the keeper's next connection to
// the member socket starts the instance again. As in systemd, that start
// replaces the stop jobs of units that are not masked yet, systemctl reports
// them canceled, and the instance runs on; a masked unit refuses the start.
// Like systemctl, disable leaves the links of a unit that is already masked.
type keptSystemd struct {
	*fakeHost
	masked  map[string]bool
	linked  map[string]bool
	running map[string]bool
	// stuck is a unit whose stop fails for a reason of its own.
	stuck string
}

func newKeptSystemd() *keptSystemd {
	h := &keptSystemd{fakeHost: newFakeHost(), masked: map[string]bool{}, linked: map[string]bool{}, running: map[string]bool{}}
	for _, unit := range []string{"anas-assistant-api@alice.socket", "anas-assistant-planapi@alice.socket", "anas-assistant-curator@alice.timer"} {
		h.linked[unit], h.running[unit] = true, true
	}
	h.running["anas-assistant@alice.service"] = true
	h.running["anas-assistant-api@alice.service"] = true
	return h
}

func (h *keptSystemd) Run(ctx context.Context, name string, args []string, stdin string) ([]byte, error) {
	output, err := h.fakeHost.Run(ctx, name, args, stdin)
	if name != "systemctl" || err != nil {
		return output, err
	}
	now, units := false, []string{}
	for _, arg := range args[1:] {
		if arg == "--now" {
			now = true
		} else {
			units = append(units, arg)
		}
	}
	for _, unit := range units {
		switch args[0] {
		case "disable":
			if !h.masked[unit] {
				delete(h.linked, unit)
			}
		case "mask":
			h.masked[unit] = true
		}
	}
	if !now {
		return output, nil
	}
	var failed []string
	for _, unit := range units {
		switch {
		case unit == h.stuck:
			failed = append(failed, "Job for "+unit+" failed because the control process exited with error code.")
		case (unit == "anas-assistant@alice.service" || unit == "anas-assistant-api@alice.service") && !h.masked[unit]:
			failed = append(failed, "Job for "+unit+" canceled.")
		default:
			delete(h.running, unit)
		}
	}
	if len(failed) > 0 {
		return append(output, strings.Join(failed, "\n")...), exitStatus(1)
	}
	return output, nil
}

func TestDisablingAnAssistantThatIsBeingKeptRunning(t *testing.T) {
	host := newKeptSystemd()
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: installedAssistant(t), MountPoint: filepath.Join(t.TempDir(), "data")})
	if err := executor.DisableCredential(context.Background(), "alice"); err != nil {
		t.Fatalf("DisableCredential() error = %v\ncommands:\n%s", err, strings.Join(host.commands, "\n"))
	}
	for _, unit := range assistantUnits {
		if !host.masked[unit] || host.running[unit] || host.linked[unit] {
			t.Errorf("%s: masked %v, running %v, linked %v", unit, host.masked[unit], host.running[unit], host.linked[unit])
		}
	}
	// Disabling the account again, and the identity synchronization, find
	// every unit masked already and succeed.
	if err := executor.DisableCredential(context.Background(), "alice"); err != nil {
		t.Fatalf("retried DisableCredential() error = %v", err)
	}
	if err := executor.SyncIdentities(context.Background(), []accounts.Identity{{Username: "alice", UID: 20100, Role: accounts.RoleMember}}); err != nil {
		t.Fatalf("SyncIdentities() error = %v", err)
	}
}

func TestDisablingReportsAUnitThatDidNotStop(t *testing.T) {
	host := newKeptSystemd()
	host.stuck = "anas-assistant-cron@alice.service"
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: installedAssistant(t), MountPoint: filepath.Join(t.TempDir(), "data")})
	err := executor.DisableCredential(context.Background(), "alice")
	if err == nil || !strings.Contains(err.Error(), "mask assistant units") || !strings.Contains(err.Error(), "Job for anas-assistant-cron@alice.service failed") {
		t.Fatalf("DisableCredential() error = %v, want the failed stop", err)
	}
	if !host.masked["anas-assistant-cron@alice.service"] {
		t.Fatal("the unit that did not stop must still be masked")
	}
}

// credsHost is the fake host with systemd-creds, which answers what it encrypts, systemctl
// show, which reports the model gateway running, and systemctl commands that fail as many
// times as cancelled says, as a stop does whose job a start replaced. onRun runs a function as
// the command it names starts.
type credsHost struct {
	*fakeHost
	cancelled map[string]int
	onRun     map[string]func()
}

func newCredsHost() credsHost { return credsHost{newFakeHost(), map[string]int{}, map[string]func(){}} }

// notRun records command as not run, as exec.CommandContext does not run one whose context is
// done, and says why.
func (h credsHost) notRun(ctx context.Context, command string) error {
	err := ctx.Err()
	if err != nil {
		h.commands = append(h.commands, command+" (not run: "+err.Error()+")")
	}
	return err
}

func (h credsHost) Run(ctx context.Context, name string, args []string, stdin string) ([]byte, error) {
	command := name + " " + strings.Join(args, " ")
	if run := h.onRun[command]; run != nil {
		run()
	}
	if err := h.notRun(ctx, command); err != nil {
		return nil, err
	}
	if h.cancelled[command] > 0 {
		h.cancelled[command]--
		h.commands = append(h.commands, command)
		return []byte("Job for anas-assistant@alice.service canceled."), errors.New("exit status 1")
	}
	return h.fakeHost.Run(ctx, name, args, stdin)
}

func (h credsHost) Output(ctx context.Context, name string, args []string, stdin string) ([]byte, error) {
	if err := h.notRun(ctx, name+" "+strings.Join(args, " ")); err != nil {
		return nil, err
	}
	switch {
	case name == "systemd-creds":
		h.commands = append(h.commands, name+" "+strings.Join(args, " "))
		return []byte("encrypted:" + stdin), nil
	case name == "systemctl" && args[0] == "show":
		h.commands = append(h.commands, name+" "+strings.Join(args, " "))
		return []byte("active\n"), nil
	}
	return h.fakeHost.Output(ctx, name, args, stdin)
}

// modelGateway stands in for anas-assistant-gateway.service on its socket: what DeepSeek
// answers GET /v1/models with the key it holds is status. onAsk, when set, runs as it is asked,
// before it answers.
type modelGateway struct {
	socket string
	status atomic.Int32
	asked  atomic.Int32
	onAsk  atomic.Pointer[func()]
}

func newModelGateway(t *testing.T, status int) *modelGateway {
	t.Helper()
	// A socket's path is short: a test's own directory may be too long for one.
	dir, err := os.MkdirTemp("", "gw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	gateway := &modelGateway{socket: filepath.Join(dir, "model.sock")}
	gateway.status.Store(int32(status))
	listener, err := net.Listen("unix", gateway.socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		gateway.asked.Add(1)
		if onAsk := gateway.onAsk.Load(); onAsk != nil {
			(*onAsk)()
		}
		w.WriteHeader(int(gateway.status.Load()))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return gateway
}

// Each change of the key is on disk before anything goes on from it. A power cut must not
// bring back the key before a save DeepSeek accepted (the next start would put it back over
// the accepted key), a first key DeepSeek refused, nor a key the administrator deleted.
func TestTheKeysChangesReachTheDiskFirst(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	gateway := newModelGateway(t, http.StatusUnauthorized)
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data"),
		AssistantGateway: gateway.socket})
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	waker := "systemctl start --no-block anas-assistant-cron-waker.service"
	// What the credential's directory held at each sync of it.
	var synced []string
	defer linux.SetSyncDir(func(dir string) error {
		if dir == filepath.Dir(credential) {
			_, keyErr := os.Stat(credential)
			_, beforeErr := os.Stat(credential + ".before")
			synced = append(synced, fmt.Sprintf("key=%t before=%t", keyErr == nil, beforeErr == nil))
			if host.ran(waker) {
				synced = append(synced, "waker started")
			}
		}
		return nil
	})()
	first, second := "sk-0123456789abcdef0123456789abcdef", "sk-fedcba9876543210fedcba9876543210"
	if state, err := executor.SetAssistantKey(context.Background(), first); err != nil || state.Check != assistantkey.Refused {
		t.Fatalf("SetAssistantKey(refused, no key before) = %+v, %v", state, err)
	}
	if !slices.Contains(synced, "key=false before=false") {
		t.Errorf("the refused key's removal was not synced: %q", synced)
	}

	gateway.status.Store(http.StatusOK)
	if _, err := executor.SetAssistantKey(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	host.commands, synced = nil, nil
	if state, err := executor.SetAssistantKey(context.Background(), second); err != nil || state.Check != assistantkey.Accepted {
		t.Fatalf("SetAssistantKey(accepted) = %+v, %v", state, err)
	}
	// Synced before the waker starts: nothing after it goes on from a key that might yet revert.
	if i := slices.Index(synced, "key=true before=false"); i < 0 || slices.Contains(synced[:i], "waker started") {
		t.Errorf("the key before's removal was not synced before the waker started: %q", synced)
	}

	synced = nil
	if _, err := executor.DeleteAssistantKey(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(synced, "key=false before=false") {
		t.Errorf("the key's deletion was not synced: %q", synced)
	}
}

// Putting the key before back as the Host Agent starts runs to its end even when the Host
// Agent is told to stop meanwhile: once the key before is in place, nothing else would
// restart the gateway with it.
func TestRecoveringTheKeyOutlivesAStop(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	if err := os.MkdirAll(filepath.Dir(credential), 0o700); err != nil {
		t.Fatal(err)
	}
	// A save cut short after the new key was written.
	for name, contents := range map[string]string{credential + ".before": "encrypted:before", credential: "encrypted:new"} {
		if err := os.WriteFile(name, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	stopping, stop := context.WithCancel(context.Background())
	stop()
	if err := executor.RecoverAssistantKey(stopping); err != nil {
		t.Fatal(err)
	}
	if contents, _ := os.ReadFile(credential); string(contents) != "encrypted:before" {
		t.Fatalf("credential %q: the key before is not back", contents)
	}
	if !host.ran("systemctl restart --no-block anas-assistant-gateway.service") {
		t.Errorf("the gateway was not restarted with the key before:\n%s", strings.Join(host.commands, "\n"))
	}
}

func TestTheAssistantKeyTurnsEveryAssistantOnAndOff(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	gateway := newModelGateway(t, http.StatusOK)
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data"),
		AssistantGateway: gateway.socket})
	ctx := context.Background()
	if err := executor.SyncIdentities(ctx, []accounts.Identity{
		{Username: "alice", UID: 20100, Role: accounts.RoleMember, Enabled: true},
		{Username: "bob", UID: 20101, Role: accounts.RoleMember},
	}); err != nil {
		t.Fatal(err)
	}
	if host.ran("systemctl enable --now --quiet anas-assistant-api@alice.socket anas-assistant-planapi@alice.socket anas-assistant-curator@alice.timer") {
		t.Fatal("without a key no assistant is turned on")
	}
	state, err := executor.AssistantKey(ctx)
	if err != nil || state.Configured {
		t.Fatalf("AssistantKey() = %+v, %v", state, err)
	}
	if _, err := executor.SetAssistantKey(ctx, "sk-short"); err == nil {
		t.Fatal("a key that cannot be DeepSeek's was saved")
	}
	key := "sk-0123456789abcdef0123456789abcdef"
	state, err = executor.SetAssistantKey(ctx, key)
	if err != nil || !state.Configured || state.Gateway != "running" || state.Check != assistantkey.Accepted || gateway.asked.Load() != 1 {
		t.Fatalf("SetAssistantKey() = %+v, %v; the gateway asked %d times", state, err, gateway.asked.Load())
	}
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	contents, err := os.ReadFile(credential)
	if err != nil || string(contents) != "encrypted:"+key {
		t.Fatalf("credential %q, %v", contents, err)
	}
	if info, _ := os.Stat(credential); info.Mode().Perm() != 0o600 {
		t.Fatalf("credential mode %v", info.Mode())
	}
	for _, command := range []string{
		"systemd-creds encrypt --name=a-nas-assistant-deepseek --with-key=host - -",
		"systemctl restart anas-assistant-gateway.service",
		"systemctl start --no-block anas-assistant-cron-waker.service",
		"systemctl start --no-block anas-montage-planner.service",
		"systemctl enable --now --quiet anas-assistant-api@alice.socket anas-assistant-planapi@alice.socket anas-assistant-curator@alice.timer",
	} {
		if !host.ran(command) {
			t.Errorf("did not run %q:\n%s", command, strings.Join(host.commands, "\n"))
		}
	}
	for _, command := range host.commands {
		if strings.Contains(command, key) {
			t.Fatalf("the key is on a command line: %s", command)
		}
	}
	// A start queued while alice's assistant stops (立即运行, her socket) replaces the stop
	// job once; without the key it runs nothing, and stopping again finds it stopped.
	stopAlice := "systemctl stop anas-assistant@alice.service anas-assistant-api@alice.service anas-assistant-cron@alice.service anas-assistant-curator@alice.service " +
		"anas-assistant-plan@alice.service anas-assistant-planapi@alice.service anas-assistant-net@alice.service"
	host.cancelled[stopAlice] = 1
	state, err = executor.DeleteAssistantKey(ctx)
	if err != nil || state.Configured {
		t.Fatalf("DeleteAssistantKey() = %+v, %v", state, err)
	}
	if _, err := os.Stat(credential); !os.IsNotExist(err) {
		t.Fatalf("the credential is still there: %v", err)
	}
	for _, command := range []string{
		"systemctl stop anas-assistant-cron-waker.service anas-montage-planner.service anas-assistant-gateway.service",
		"systemctl disable --now --quiet anas-assistant-api@alice.socket anas-assistant-planapi@alice.socket anas-assistant-curator@alice.timer",
		stopAlice,
	} {
		if !host.ran(command) {
			t.Errorf("did not run %q:\n%s", command, strings.Join(host.commands, "\n"))
		}
	}
	stops := 0
	for _, command := range host.commands {
		if command == stopAlice {
			stops++
		}
	}
	if stops != 2 {
		t.Errorf("alice's assistant was stopped %d times, want again after the cancelled stop", stops)
	}
	for _, command := range host.commands {
		if strings.Contains(command, "@bob.") && !strings.HasPrefix(command, "systemctl disable anas-") && !strings.HasPrefix(command, "systemctl mask") {
			t.Errorf("a disabled member's assistant was touched: %s", command)
		}
	}
}

// A key DeepSeek refuses (401, asked through the restarted gateway) is not kept: with
// none saved before it is deleted and the gateway stopped, and no assistant is turned on;
// replacing one, the key before is put back. A key it could not be asked about is kept
// (#952 P0-9).
func TestAKeyDeepSeekRefusesIsNotKept(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	gateway := newModelGateway(t, http.StatusUnauthorized)
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data"),
		AssistantGateway: gateway.socket})
	ctx := context.Background()
	if err := executor.SyncIdentities(ctx, []accounts.Identity{{Username: "alice", UID: 20100, Role: accounts.RoleMember, Enabled: true}}); err != nil {
		t.Fatal(err)
	}
	host.commands = nil
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	first, second := "sk-0123456789abcdef0123456789abcdef", "sk-fedcba9876543210fedcba9876543210"

	state, err := executor.SetAssistantKey(ctx, first)
	if err != nil || state.Configured || state.Check != assistantkey.Refused {
		t.Fatalf("SetAssistantKey(refused) = %+v, %v", state, err)
	}
	if _, err := os.Stat(credential); !os.IsNotExist(err) {
		t.Fatalf("the refused key is kept: %v", err)
	}
	if !host.ran("systemctl stop anas-assistant-gateway.service") {
		t.Errorf("the gateway was not stopped:\n%s", strings.Join(host.commands, "\n"))
	}
	for _, command := range host.commands {
		if strings.Contains(command, "cron-waker") || strings.Contains(command, "montage-planner") || strings.Contains(command, "@alice.") {
			t.Errorf("a refused key turned something on: %s", command)
		}
	}

	gateway.status.Store(http.StatusOK)
	if state, err := executor.SetAssistantKey(ctx, first); err != nil || !state.Configured || state.Check != assistantkey.Accepted {
		t.Fatalf("SetAssistantKey(accepted) = %+v, %v", state, err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("the key before is left beside an accepted one: %v", err)
	}
	gateway.status.Store(http.StatusUnauthorized)
	host.commands = nil
	state, err = executor.SetAssistantKey(ctx, second)
	if err != nil || !state.Configured || state.Check != assistantkey.Refused {
		t.Fatalf("SetAssistantKey(refused replacement) = %+v, %v", state, err)
	}
	if contents, err := os.ReadFile(credential); err != nil || string(contents) != "encrypted:"+first {
		t.Fatalf("credential %q, %v: the key before is not back", contents, err)
	}
	if !host.ran("systemctl restart --no-block anas-assistant-gateway.service") {
		t.Errorf("the gateway was not restarted with the key before:\n%s", strings.Join(host.commands, "\n"))
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("the key before is left beside itself: %v", err)
	}

	// The page's state asks again: the key saved is refused now.
	if state, err := executor.CheckAssistantKey(ctx); err != nil || state.Check != assistantkey.Refused {
		t.Fatalf("CheckAssistantKey() = %+v, %v", state, err)
	}
	// DeepSeek not reached (the gateway's 502): the key is kept, unverified.
	gateway.status.Store(http.StatusBadGateway)
	state, err = executor.SetAssistantKey(ctx, second)
	if err != nil || !state.Configured || state.Check != assistantkey.Unverified {
		t.Fatalf("SetAssistantKey(unverified) = %+v, %v", state, err)
	}
	if contents, _ := os.ReadFile(credential); string(contents) != "encrypted:"+second {
		t.Fatalf("credential %q: the unverified key is not kept", contents)
	}
	// A 403 may come from a proxy or firewall on the way, not from DeepSeek's judgement of
	// the key: the key is kept, unverified.
	gateway.status.Store(http.StatusForbidden)
	state, err = executor.SetAssistantKey(ctx, first)
	if err != nil || !state.Configured || state.Check != assistantkey.Unverified {
		t.Fatalf("SetAssistantKey(403) = %+v, %v", state, err)
	}
	if contents, _ := os.ReadFile(credential); string(contents) != "encrypted:"+first {
		t.Fatalf("credential %q: the key answered 403 is not kept", contents)
	}
}

// Saving the key runs to its end when the request goes away while DeepSeek is being asked (the
// page closed or reloaded, the connection lost): a refused key is not kept and the key before
// is back, and a key DeepSeek accepts turns the assistants on (#1346).
func TestSavingTheKeyOutlivesItsRequest(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	gateway := newModelGateway(t, http.StatusOK)
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data"),
		AssistantGateway: gateway.socket})
	if err := executor.SyncIdentities(context.Background(), []accounts.Identity{{Username: "alice", UID: 20100, Role: accounts.RoleMember, Enabled: true}}); err != nil {
		t.Fatal(err)
	}
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	first, second := "sk-0123456789abcdef0123456789abcdef", "sk-fedcba9876543210fedcba9876543210"
	if state, err := executor.SetAssistantKey(context.Background(), first); err != nil || state.Check != assistantkey.Accepted {
		t.Fatalf("SetAssistantKey(accepted) = %+v, %v", state, err)
	}
	// askedThenGone is a request that goes away while DeepSeek is asked about its key.
	askedThenGone := func() context.Context {
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		gone := func() {
			cancel()
			// Long enough for a client that follows the request to give up before the answer.
			time.Sleep(50 * time.Millisecond)
		}
		gateway.onAsk.Store(&gone)
		return ctx
	}
	defer gateway.onAsk.Store(nil)

	gateway.status.Store(http.StatusUnauthorized)
	host.commands = nil
	state, err := executor.SetAssistantKey(askedThenGone(), second)
	if err != nil || !state.Configured || state.Check != assistantkey.Refused {
		t.Fatalf("SetAssistantKey(refused, request gone) = %+v, %v", state, err)
	}
	if contents, err := os.ReadFile(credential); err != nil || string(contents) != "encrypted:"+first {
		t.Fatalf("credential %q, %v: the key before is not back", contents, err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("the key before is left beside itself: %v", err)
	}
	if !host.ran("systemctl restart --no-block anas-assistant-gateway.service") {
		t.Errorf("the gateway was not restarted with the key before:\n%s", strings.Join(host.commands, "\n"))
	}

	gateway.status.Store(http.StatusOK)
	host.commands = nil
	state, err = executor.SetAssistantKey(askedThenGone(), second)
	if err != nil || !state.Configured || state.Check != assistantkey.Accepted {
		t.Fatalf("SetAssistantKey(accepted, request gone) = %+v, %v", state, err)
	}
	if contents, _ := os.ReadFile(credential); string(contents) != "encrypted:"+second {
		t.Fatalf("credential %q: the accepted key is not kept", contents)
	}
	for _, command := range []string{
		"systemctl start --no-block anas-assistant-cron-waker.service",
		"systemctl start --no-block anas-montage-planner.service",
		"systemctl enable --now --quiet anas-assistant-api@alice.socket anas-assistant-planapi@alice.socket anas-assistant-curator@alice.timer",
	} {
		if !host.ran(command) {
			t.Errorf("did not run %q:\n%s", command, strings.Join(host.commands, "\n"))
		}
	}

	// A save that the Host Agent's exit cut short after writing the new key: as it starts, the
	// key before is put back and the gateway restarted with it.
	if err := os.Rename(credential, credential+".before"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credential, []byte("encrypted:"+first), 0o600); err != nil {
		t.Fatal(err)
	}
	host.commands = nil
	if err := executor.RecoverAssistantKey(context.Background()); err != nil {
		t.Fatal(err)
	}
	if contents, err := os.ReadFile(credential); err != nil || string(contents) != "encrypted:"+second {
		t.Fatalf("credential %q, %v: the key before an unfinished save is not back", contents, err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("the key before is left beside itself: %v", err)
	}
	if !host.ran("systemctl restart --no-block anas-assistant-gateway.service") {
		t.Errorf("the gateway was not restarted with the key before:\n%s", strings.Join(host.commands, "\n"))
	}
	// Cut short before the new key was written: the second name is the key itself, and goes.
	if err := os.Link(credential, credential+".before"); err != nil {
		t.Fatal(err)
	}
	host.commands = nil
	if err := executor.RecoverAssistantKey(context.Background()); err != nil {
		t.Fatal(err)
	}
	if contents, _ := os.ReadFile(credential); string(contents) != "encrypted:"+second {
		t.Fatalf("credential %q: the key changed", contents)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) || len(host.commands) != 0 {
		t.Fatalf("the second name stays (%v), or the gateway was touched: %v", err, host.commands)
	}

	// Deleting the key, its request gone once the files are, still stops the gateway that holds
	// it and every member's assistant.
	gone, cancel := context.WithCancel(context.Background())
	stopAll := "systemctl stop anas-assistant-cron-waker.service anas-montage-planner.service anas-assistant-gateway.service"
	host.onRun[stopAll] = cancel
	defer delete(host.onRun, stopAll)
	host.commands = nil
	if state, err := executor.DeleteAssistantKey(gone); err != nil || state.Configured {
		t.Fatalf("DeleteAssistantKey(request gone) = %+v, %v", state, err)
	}
	for _, command := range []string{stopAll, "systemctl disable --now --quiet anas-assistant-api@alice.socket anas-assistant-planapi@alice.socket anas-assistant-curator@alice.timer"} {
		if !host.ran(command) {
			t.Errorf("did not run %q:\n%s", command, strings.Join(host.commands, "\n"))
		}
	}
	// A request given up while it waited changes nothing.
	if _, err := executor.SetAssistantKey(gone, first); !errors.Is(err, context.Canceled) {
		t.Fatalf("SetAssistantKey(given up) = %v", err)
	}
	if _, err := os.Stat(credential); !os.IsNotExist(err) {
		t.Fatalf("a save given up wrote the key: %v", err)
	}
}

// A refused key whose gateway does not restart with the key before still leaves that key on
// disk, and says what failed (#952 P0-9).
func TestARefusedKeyIsTakenBackWhenTheGatewayDoesNotRestart(t *testing.T) {
	root := installedAssistant(t)
	host := newCredsHost()
	gateway := newModelGateway(t, http.StatusOK)
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data"),
		AssistantGateway: gateway.socket})
	ctx := context.Background()
	credential := filepath.Join(root, "etc", "credstore.encrypted", "a-nas-assistant-deepseek")
	first, second := "sk-0123456789abcdef0123456789abcdef", "sk-fedcba9876543210fedcba9876543210"
	if _, err := executor.SetAssistantKey(ctx, first); err != nil {
		t.Fatal(err)
	}
	gateway.status.Store(http.StatusUnauthorized)
	host.cancelled["systemctl restart --no-block anas-assistant-gateway.service"] = 1
	if _, err := executor.SetAssistantKey(ctx, second); err == nil || !strings.Contains(err.Error(), "with the key before") {
		t.Fatalf("SetAssistantKey(refused, no restart) = %v; want the failed restart said", err)
	}
	if contents, err := os.ReadFile(credential); err != nil || string(contents) != "encrypted:"+first {
		t.Fatalf("credential %q, %v: the key before is not back", contents, err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("the key before is left beside itself: %v", err)
	}
	// A save that stopped halfway left its copy: the next save and deleting the key clear it.
	if err := os.WriteFile(credential+".before", []byte("encrypted:old"), 0o600); err != nil {
		t.Fatal(err)
	}
	gateway.status.Store(http.StatusOK)
	if state, err := executor.SetAssistantKey(ctx, second); err != nil || state.Check != assistantkey.Accepted {
		t.Fatalf("SetAssistantKey(accepted) = %+v, %v", state, err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("a save left the copy before it: %v", err)
	}
	if err := os.WriteFile(credential+".before", []byte("encrypted:old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := executor.DeleteAssistantKey(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(credential + ".before"); !os.IsNotExist(err) {
		t.Fatalf("deleting the key left a copy of one: %v", err)
	}
}

func TestPackagedAssistantUnitsAreFound(t *testing.T) {
	root := t.TempDir()
	units := filepath.Join(root, "usr", "lib", "systemd", "system")
	if err := os.MkdirAll(units, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(units, "anas-assistant-api@.socket"), []byte("[Socket]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	host := newFakeHost()
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
	if err := executor.DisableCredential(context.Background(), "alice"); err != nil {
		t.Fatal(err)
	}
	if !host.ran("systemctl mask --now anas-assistant-api@alice.socket") {
		t.Fatalf("commands: %v", host.commands)
	}
}

// Masking a running socket unit replaces its configuration, so its RemoveOnStop= does not
// apply when the mask stops it: disabling removes the socket file it left, and nothing else.
func TestDisablingRemovesTheSocketTheMaskLeft(t *testing.T) {
	root := installedAssistant(t)
	sockets := filepath.Join(root, "run", "a-nas-assistant")
	if err := os.MkdirAll(sockets, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mknod(filepath.Join(sockets, "alice.sock"), unix.S_IFSOCK|0o600, 0); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sockets, "bob.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	host := newFakeHost()
	executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
	for _, username := range []string{"alice", "bob"} {
		if err := executor.DisableCredential(context.Background(), username); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Lstat(filepath.Join(sockets, "alice.sock")); !os.IsNotExist(err) {
		t.Fatalf("alice's socket after disabling her: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(sockets, "bob.sock")); err != nil {
		t.Fatalf("a file that is no socket was removed: %v", err)
	}
}

// A planning grant for the montage center is the member's own, left while they were signed
// in: closing the account removes it, so the waker starts no round of planning for it, and a
// later account of the same name does not inherit it. Nobody else's is touched, and it goes
// even where no assistant unit is installed.
func TestDisablingAnAccountRemovesItsPlanningGrant(t *testing.T) {
	for _, installed := range []bool{true, false} {
		root := t.TempDir()
		if installed {
			root = installedAssistant(t)
		}
		host := newFakeHost()
		executor := linux.NewExecutor(nil, host, linux.Options{SystemRoot: root, MountPoint: filepath.Join(t.TempDir(), "data")})
		plans := executor.AssistantPlanDir()
		if want := filepath.Join(root, "var", "lib", "a-nas-host", "assistant", "plans"); plans != want {
			t.Fatalf("planning grants in %s, want the Host Agent's own %s", plans, want)
		}
		if err := os.MkdirAll(plans, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, username := range []string{"alice", "bob"} {
			if err := os.WriteFile(filepath.Join(plans, username), []byte(`{"issuedAt":"2026-11-18T10:00:00Z","rounds":5}`), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := executor.DisableCredential(context.Background(), "alice"); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(filepath.Join(plans, "alice")); !os.IsNotExist(err) {
			t.Fatalf("installed %v: alice's planning grant after closing her account: %v", installed, err)
		}
		if _, err := os.Lstat(filepath.Join(plans, "bob")); err != nil {
			t.Fatalf("installed %v: bob's planning grant: %v", installed, err)
		}
	}
}
