package family

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The account list comes from the Host Agent, which can take seconds to
// answer. Waiting for it must not hold family.db's one connection: another
// member's request goes on meanwhile.
func TestWaitingForTheAccountListHoldsNoConnection(t *testing.T) {
	f := newFixture(t)
	f.family(t)
	ctx := context.Background()
	asked, answer := make(chan struct{}), make(chan struct{})
	var answerOnce sync.Once
	release := func() { answerOnce.Do(func() { close(answer) }) }
	t.Cleanup(release)
	var slow atomic.Bool
	slow.Store(true)
	f.store.accounts = func(context.Context) (map[string]Account, error) {
		if slow.CompareAndSwap(true, false) {
			close(asked)
			<-answer
		}
		return f.accounts, nil
	}

	waiting := make(chan error, 1)
	go func() {
		_, err := f.store.Overview(ctx, dad)
		waiting <- err
	}()
	<-asked
	other := make(chan error, 1)
	go func() {
		_, err := f.store.Overview(ctx, grandma)
		other <- err
	}()
	select {
	case err := <-other:
		if err != nil {
			t.Fatalf("grandma's Overview() = %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("grandma's request waited for the account list dad's request asked for")
	}
	release()
	if err := <-waiting; err != nil {
		t.Fatalf("dad's Overview() = %v", err)
	}
}
