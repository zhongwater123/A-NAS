package systemupdate

import (
	"context"
	"errors"
	"testing"
	"time"
)

// The service in memory refuses a request while an operation runs, as the
// real one does. Through the Product Service this check could be taken out
// on 2026-11-30 with every test still passing: the module in front of it
// refuses first.
func TestMemoryRefusesARequestWhileAnOperationRuns(t *testing.T) {
	ctx := context.Background()
	// The install takes an hour: it is still running when the test ends.
	m := NewMemory("1.0.1", "1.0.2", time.Hour, false)
	status, err := m.RequestSystemUpdate(ctx, Request{Kind: RequestInstall, By: "owner"})
	if err != nil || !status.Running || status.Phase != PhaseInstalling {
		t.Fatalf("install = %+v, %v", status, err)
	}
	if _, err := m.RequestSystemUpdate(ctx, Request{Kind: RequestRevert, By: "alice"}); !errors.Is(err, ErrBusy) {
		t.Fatalf("a request during the install = %v, want ErrBusy", err)
	}
	// The install goes on as it was asked for.
	status, err = m.SystemUpdate(ctx)
	if err != nil || !status.Running || status.Phase != PhaseInstalling || status.Target != "1.0.2" || status.By != "owner" {
		t.Fatalf("the install after the refused request = %+v, %v", status, err)
	}
}
