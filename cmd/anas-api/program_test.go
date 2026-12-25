package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/webui"
)

// runProgram, when set, makes the test binary this program: a test starts it
// as a process of its own without building it again.
const runProgram = "TEST_RUN_ANAS_API"

func TestMain(m *testing.M) {
	if os.Getenv(runProgram) != "" {
		main()
		return
	}
	os.Exit(m.Run())
}

// The program starts the work that no request asks for, and only starting the
// program shows that it does: what the services do once started has tests of
// its own. Here an account's deletion is due and a snapshot schedule has come
// round when the program starts, as after a night switched off.
func TestTheProgramDeletesDueAccountsAndTakesScheduledSnapshots(t *testing.T) {
	if _, err := webui.NewWithOptions(http.NotFoundHandler(), webui.Options{}); err != nil {
		// As in make race-test. make test builds the Web UI first, and the
		// tests of internal/webui fail there without it, so this one is not
		// skipped there unnoticed.
		t.Skipf("the program needs the Web UI, which make test builds: %v", err)
	}
	ctx := t.Context()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	state := t.TempDir()
	volume := filepath.Join(state, "volume")
	accountStore, err := accounts.OpenSQLite(filepath.Join(state, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = accountStore.Close() }()
	users := accounts.NewService(accountStore, &developmentOperations{volume: volume}, accounts.Options{
		DeletionDelay: time.Millisecond, PasswordCost: accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1},
	})
	const password = "owner strong password"
	owner, err := users.SetupAdministrator(ctx, "owner", password)
	if err != nil {
		t.Fatal(err)
	}
	// The shared space has had its default schedule, a snapshot a day, for
	// ten days, and no snapshot yet. The member comes later, so that nothing
	// is due in their space: a deletion that meets a snapshot of it is put
	// off for longer than this test waits.
	fileStore, err := files.OpenSQLite(filepath.Join(state, "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fileStore.Close() }()
	tenDaysAgo := time.Now().AddDate(0, 0, -10)
	fileService := files.NewLocalService(fileStore, volume, users, files.Options{
		AllowUnverifiedVolume: true, Now: func() time.Time { return tenDaysAgo },
	})
	if err := fileService.RunDueSnapshots(ctx, users, logger); err != nil {
		t.Fatal(err)
	}
	member, err := users.CreateMember(ctx, owner, "member", "initial member password")
	if err != nil {
		t.Fatal(err)
	}

	// The member is in the family.
	accountsOfFamily := func(context.Context) (map[string]family.Account, error) {
		return map[string]family.Account{
			owner.ID: {ID: owner.ID, Username: "owner"}, member.ID: {ID: member.ID, Username: "member"},
		}, nil
	}
	familyRoot := filepath.Join(volume, "family")
	if err := os.MkdirAll(familyRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	inFamily := func() family.Status {
		t.Helper()
		store, err := family.Open(familyRoot, family.Options{Accounts: accountsOfFamily})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = store.Close() }()
		overview, err := store.Overview(ctx, family.Actor{AccountID: member.ID, Username: "member"})
		if err != nil {
			t.Fatal(err)
		}
		return overview.Me.Status
	}
	familyStore, err := family.Open(familyRoot, family.Options{Accounts: accountsOfFamily})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := familyStore.Join(ctx, family.Actor{AccountID: member.ID, Username: "member"}, "妈妈"); err != nil {
		t.Fatal(err)
	}
	if err := familyStore.Close(); err != nil {
		t.Fatal(err)
	}
	if status := inFamily(); status != family.StatusMember {
		t.Fatalf("the member's place in the family = %q before the deletion", status)
	}

	lastRun := func() *files.ScheduleRun {
		t.Helper()
		schedule, err := fileService.SnapshotSchedule(ctx, owner, "space:shared")
		if err != nil {
			t.Fatal(err)
		}
		return schedule.LastRun
	}
	if run := lastRun(); run != nil {
		t.Fatalf("the schedule ran before the program started: %+v", run)
	}

	if err := users.DisableUser(ctx, owner, member.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := users.ScheduleDeletion(ctx, owner, member.ID, accounts.DeletionRequest{
		Password: password, PersonalSpace: accounts.DeletionDelete, Library: accounts.DeletionDelete,
	}); err != nil {
		t.Fatal(err)
	}
	memberGone := func() bool {
		t.Helper()
		all, err := users.ListUsers(ctx, owner)
		if err != nil {
			t.Fatal(err)
		}
		return !slices.ContainsFunc(all, func(user accounts.User) bool { return user.ID == member.ID })
	}
	if memberGone() {
		t.Fatal("the account was deleted before the program started")
	}

	stop := startProgram(t, state, volume)
	deadline := time.Now().Add(time.Minute)
	for !memberGone() || lastRun() == nil {
		if time.Now().After(deadline) {
			t.Fatalf("a minute after the program started: the due account is deleted = %t, the schedule's last run = %+v", memberGone(), lastRun())
		}
		time.Sleep(50 * time.Millisecond)
	}
	stop()
	if run := lastRun(); run.Status != files.ScheduleRunSucceeded || run.SnapshotID == "" {
		t.Errorf("the schedule's last run = %+v, want a snapshot", run)
	}
	if status := inFamily(); status != family.StatusNone {
		t.Errorf("the deleted account's place in the family = %q, want none", status)
	}
}

// startProgram starts this program in development mode on the directories and
// returns how to stop it, which fails the test unless it ends cleanly.
func startProgram(t *testing.T, state, volume string) (stop func()) {
	t.Helper()
	log, err := os.Create(filepath.Join(t.TempDir(), "anas-api.log"))
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command(os.Args[0])
	// The settings of the machine's own A-NAS, if it has any, stay out.
	for _, setting := range os.Environ() {
		if !strings.HasPrefix(setting, "ANAS_") {
			command.Env = append(command.Env, setting)
		}
	}
	// TMPDIR because the app center's stand-in leaves its directory behind.
	command.Env = append(command.Env, runProgram+"=1", "ANAS_HOSTSTATE_MODE=fake", "ANAS_HTTP_ADDR=127.0.0.1:0",
		"ANAS_STATE_DIR="+state, "ANAS_DATA_MOUNT="+volume, "TMPDIR="+t.TempDir())
	command.Stdout, command.Stderr = log, log
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	var exit error
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		exit = command.Wait()
	}()
	t.Cleanup(func() {
		// Nothing to kill once it has stopped.
		_ = command.Process.Kill()
		<-ended
		_ = log.Close()
		if t.Failed() {
			if said, err := os.ReadFile(log.Name()); err == nil {
				t.Logf("the program said, at its end:\n%s", said[max(0, len(said)-4000):])
			}
		}
	})
	return func() {
		t.Helper()
		if err := command.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		select {
		case <-ended:
			if exit != nil {
				t.Errorf("the program ended with %v, want a clean stop", exit)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("the program did not stop")
		}
	}
}

// A part of A-NAS that keeps something of an account has a step here. The
// names are stored with a deletion in progress, and the order is what the
// steps need of each other (accountDeletionSteps).
func TestADeletedAccountLeavesEveryPartInOrder(t *testing.T) {
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	var asked []string
	forget := func(part string) func(context.Context, string) error {
		return func(_ context.Context, userID string) error {
			asked = append(asked, part+" "+userID)
			return nil
		}
	}
	steps := accountDeletionSteps(Config{Mode: ModeFake}, accounts.NewService(store, &developmentOperations{}, accounts.Options{}), nil, nil,
		forget("shares"), forget("family"), forget("montage"), forget("workspace"), nil, nil, nil, nil)
	var names []string
	for _, step := range steps {
		names = append(names, step.Name)
		if !slices.Contains([]string{"shares", "family", "montage", "workspace"}, step.Name) {
			continue
		}
		if _, err := step.Remove(t.Context(), accounts.Removal{UserID: "user:bob"}); err != nil {
			t.Errorf("%s: %v", step.Name, err)
		}
	}
	if want := []string{"photos", "files", "host", "shares", "family", "montage", "music", "media", "transfers", "cloak", "workspace"}; !slices.Equal(names, want) {
		t.Errorf("steps = %v, want %v", names, want)
	}
	if want := []string{"shares user:bob", "family user:bob", "montage user:bob", "workspace user:bob"}; !slices.Equal(asked, want) {
		t.Errorf("asked to forget the account: %v, want %v", asked, want)
	}
}
