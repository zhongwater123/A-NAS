package photos

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func idleService(t *testing.T) *Service {
	t.Helper()
	service, err := Open(filepath.Join(t.TempDir(), "photos"), Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service
}

// A row written by this service or by another connection changes the state; a
// read does not.
func TestTheCatalogStateFollowsEveryWrite(t *testing.T) {
	ctx := context.Background()
	service := idleService(t)
	state := func() catalogState {
		t.Helper()
		state, err := service.catalogState(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return state
	}
	before := state()
	if before == (catalogState{}) {
		t.Fatal("a new Catalog has the zero state")
	}
	if _, err := service.Libraries(ctx, Principal{UserID: "user:alice"}); err != nil {
		t.Fatal(err)
	}
	before = state()
	if again := state(); again != before {
		t.Fatalf("state after reads = %+v, want %+v", again, before)
	}
	const insert = "INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES(?, 1, 'image/jpeg', '')"
	if _, err := service.db.ExecContext(ctx, insert, strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	after := state()
	if after == before {
		t.Fatal("the service's own write left the state as it was")
	}
	other, err := openCatalog(filepath.Join(service.rootPath, "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	if _, err := other.ExecContext(ctx, insert, strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}
	if state() == after {
		t.Fatal("another connection's write left the state as it was")
	}
}

// Open photo windows ask for the progress every 15 seconds: the library is
// counted once for each state of the Catalog.
func TestTheProgressIsCountedOncePerCatalogState(t *testing.T) {
	ctx := context.Background()
	service := idleService(t)
	alice := Principal{UserID: "user:alice"}
	status := func() AIStatus {
		t.Helper()
		status, err := service.AIStatus(ctx, alice)
		if err != nil {
			t.Fatal(err)
		}
		return status
	}
	status()
	if len(service.organised.counts) != 1 {
		t.Fatalf("counts = %v, want the one just counted", service.organised.counts)
	}
	for key := range service.organised.counts {
		service.organised.counts[key] = organisedCount{total: 7, ready: 5, failed: 1}
	}
	if got := status(); got.Ready != 5 || got.Failed != 1 || got.Pending != 1 {
		t.Fatalf("status = %+v, want the stored count", got)
	}
	if _, err := service.db.ExecContext(ctx, "INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES(?, 1, 'image/jpeg', '')", strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	if got := status(); got.Ready != 0 || got.Failed != 0 || got.Pending != 0 {
		t.Fatalf("status after a write = %+v, want a new count", got)
	}
}

// The idle runner asks every minute whether a face is left to place. Once none
// is, it does not read the faces again until a row changes.
func TestIdleClusteringWaitsForAChange(t *testing.T) {
	ctx := context.Background()
	service := idleService(t)
	if changed, err := service.clusterPeople(ctx); changed || err != nil {
		t.Fatalf("clusterPeople() = %v, %v", changed, err)
	}
	state, err := service.catalogState(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !service.ai.peopleSettled(state) {
		t.Fatal("clustering that found nothing to place did not settle")
	}
	// Without the table of faces the look itself would fail.
	if _, err := service.db.ExecContext(ctx, "ALTER TABLE occurrences RENAME TO occurrences_away"); err != nil {
		t.Fatal(err)
	}
	if state, err = service.catalogState(ctx); err != nil {
		t.Fatal(err)
	}
	service.ai.settlePeople(state)
	if _, err := service.clusterPeople(ctx); err != nil {
		t.Fatalf("a settled Catalog was read again: %v", err)
	}
	if _, err := service.db.ExecContext(ctx, "INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES(?, 1, 'image/jpeg', '')", strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	if _, err := service.clusterPeople(ctx); err == nil {
		t.Fatal("a changed Catalog was not looked at")
	}
}
