package enginetest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/appstore"
	"github.com/zhongwater123/A-NAS/internal/appstore/engine"
)

// UninstallProbe delays only the Containers answer HoldContainers selects,
// after the underlying inspector took it. The runner still runs the same
// commands.
type UninstallProbe struct {
	engine.Inspector
	engine.Runner
	downs atomic.Int64
}

type heldContainersKey struct{}

type heldContainers struct {
	taken   chan []engine.ContainerInfo
	release chan struct{}
	used    atomic.Bool
}

// HoldContainers returns a context whose first Containers call, through an
// UninstallProbe, returns what the inspector answered only after release.
// taken receives that answer as soon as it was read, empty if it failed.
func HoldContainers(ctx context.Context) (held context.Context, taken <-chan []engine.ContainerInfo, release func()) {
	hold := &heldContainers{taken: make(chan []engine.ContainerInfo, 1), release: make(chan struct{})}
	return context.WithValue(ctx, heldContainersKey{}, hold), hold.taken, sync.OnceFunc(func() { close(hold.release) })
}

func (p *UninstallProbe) Containers(ctx context.Context) ([]engine.ContainerInfo, error) {
	containers, err := p.Inspector.Containers(ctx)
	if held, ok := ctx.Value(heldContainersKey{}).(*heldContainers); ok && held.used.CompareAndSwap(false, true) {
		held.taken <- slices.Clone(containers)
		select {
		case <-held.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return containers, err
}

func (p *UninstallProbe) Run(ctx context.Context, args []string, output io.Writer) error {
	if slices.Contains(args, "down") {
		p.downs.Add(1)
	}
	return p.Runner.Run(ctx, args, output)
}

// CheckUninstallAfterReinstall checks the stale admission boundary shared by
// simulated and real Compose. The named test app is already running; replace
// uninstalls it and waits for its reinstall to complete.
func (p *UninstallProbe) CheckUninstallAfterReinstall(t *testing.T, store *engine.Store, stateDir, id string, replace func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	held, taken, release := HoldContainers(ctx)
	result := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, err := store.Uninstall(held, id)
		result <- err
	}()
	// Finish the old request and any job it accepted before fixture cleanup.
	defer func() { release(); <-done; store.Wait() }()
	select {
	case containers := <-taken:
		if !slices.ContainsFunc(containers, func(c engine.ContainerInfo) bool { return c.AppID == id && c.Running }) {
			t.Fatal("old uninstall did not inspect our running test app")
		}
	case <-ctx.Done():
		t.Fatalf("wait for uninstall inspection: %v", ctx.Err())
	}

	downsBefore := p.downs.Load()
	replace()
	installed := func() {
		t.Helper()
		apps, err := store.Apps(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, app := range apps {
			if app.ID != id {
				continue
			}
			if app.State != appstore.StateInstalled || app.Running == 0 || app.Job == nil ||
				app.Job.Action != appstore.JobInstall || app.Job.State != appstore.JobSucceeded {
				t.Errorf("app %s after reinstall: state=%s, running=%d, job=%+v; want running with successful install", id, app.State, app.Running, app.Job)
			}
			return
		}
		t.Fatalf("reinstalled app %s is not listed", id)
	}
	receipt := func() []byte {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(stateDir, "jobs", id+".json"))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	installed()
	if got := p.downs.Load(); got != downsBefore+1 {
		t.Fatalf("replacement ran %d Compose downs; want 1", got-downsBefore)
	}
	before := receipt()

	release()
	select {
	case err := <-result:
		if !errors.Is(err, appstore.ErrBusy) {
			t.Errorf("old uninstall = %v; want appstore.ErrBusy", err)
		}
	case <-ctx.Done():
		t.Fatalf("wait for stale uninstall: %v", ctx.Err())
	}
	store.Wait()
	if got := p.downs.Load(); got != downsBefore+1 {
		t.Errorf("stale uninstall ran %d extra Compose downs", got-downsBefore-1)
	}
	if got := receipt(); !bytes.Equal(got, before) {
		t.Errorf("stale uninstall overwrote the reinstall receipt: before %s, after %s", before, got)
	}
	installed()
}
