package photos

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// A photo imported while another request first loads the text route's query
// vectors: the import's transaction holds the Catalog's one connection and
// then asks for the route, while the other request waits for the connection.
// Neither may wait on the other; before the fix the second held the route's
// lock while it waited and the import waited on that lock for good.
func TestLoadingTheRouteDoesNotHoldItsLockWhileWaitingForTheCatalog(t *testing.T) {
	service := idleService(t)
	ctx := context.Background()
	inTransaction, enqueue := make(chan struct{}), make(chan struct{})
	imported := make(chan error, 1)
	go func() {
		imported <- service.withTx(ctx, func(tx *sql.Tx) error {
			close(inTransaction)
			<-enqueue
			return service.enqueueTextReading(ctx, tx, "object")
		})
	}()
	<-inTransaction

	// The bounded wait turns the deadlock into a failure instead of a hang.
	loadCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	loaded := make(chan error, 1)
	waitsBefore := service.db.Stats().WaitCount
	go func() {
		_, err := service.routeVectors(loadCtx)
		loaded <- err
	}()
	for service.db.Stats().WaitCount == waitsBefore {
		select {
		case err := <-loaded:
			t.Fatalf("routeVectors() returned %v without waiting for the connection the import holds", err)
		case <-time.After(time.Millisecond):
		}
	}
	close(enqueue)

	if err := <-imported; err != nil {
		t.Fatalf("the import's transaction: %v", err)
	}
	if err := <-loaded; err != nil {
		t.Fatalf("routeVectors() = %v, want the vectors once the import commits", err)
	}
}
