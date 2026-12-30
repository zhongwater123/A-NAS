package photos

import (
	"context"
	"database/sql"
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

func currentState(t *testing.T, service *Service) catalogState {
	t.Helper()
	state, err := service.catalogState(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return state
}

// addObject writes a row whose ID is all letter through db.
func addObject(t *testing.T, db *sql.DB, letter string) {
	t.Helper()
	if _, err := db.Exec("INSERT INTO objects(id, size_bytes, media_type, created_at) VALUES(?, 1, 'image/jpeg', '')",
		strings.Repeat(letter, 64)); err != nil {
		t.Fatal(err)
	}
}

// A row written by this service or by another connection changes the state; a
// read does not.
func TestTheCatalogStateFollowsEveryWrite(t *testing.T) {
	service := idleService(t)
	if _, err := service.Libraries(context.Background(), Principal{UserID: "user:alice"}); err != nil {
		t.Fatal(err)
	}
	before := currentState(t, service)
	if again := currentState(t, service); again != before || before == (catalogState{}) {
		t.Fatalf("state after a read = %+v, then %+v; want the same, and not the zero state", before, again)
	}
	other, err := openCatalog(filepath.Join(service.rootPath, "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	for letter, db := range map[string]*sql.DB{"a": service.db, "b": other} {
		addObject(t, db, letter)
		after := currentState(t, service)
		if after == before {
			t.Fatalf("the write of %s left the state as it was", letter)
		}
		before = after
	}
}

// Open photo windows ask for the progress every 15 seconds: the library is
// counted once for each state of the Catalog.
func TestTheProgressIsCountedOncePerCatalogState(t *testing.T) {
	service := idleService(t)
	status := func() AIStatus {
		t.Helper()
		status, err := service.AIStatus(context.Background(), Principal{UserID: "user:alice"})
		if err != nil {
			t.Fatal(err)
		}
		return status
	}
	status()
	// What was just counted is marked, to tell it from a new count.
	for key := range service.organised.counts {
		service.organised.counts[key] = organisedCount{total: 7, ready: 5, failed: 1}
	}
	if got := status(); got.Ready != 5 || got.Failed != 1 || got.Pending != 1 {
		t.Fatalf("status = %+v, want the stored count", got)
	}
	addObject(t, service.db, "a")
	if got := status(); got.Ready != 0 || got.Failed != 0 || got.Pending != 0 {
		t.Fatalf("status after a write = %+v, want a new count", got)
	}
}

// The idle runner asks every minute whether a face is left to place. Once none
// is, it does not read the faces again until a row changes.
func TestIdleClusteringWaitsForAChange(t *testing.T) {
	ctx := context.Background()
	service := idleService(t)
	if changed, err := service.clusterPeople(ctx); changed || err != nil || !service.ai.peopleSettled(currentState(t, service)) {
		t.Fatalf("clusterPeople() of nothing = %v, %v; want it settled", changed, err)
	}
	// Without the table of faces the look itself would fail.
	if _, err := service.db.ExecContext(ctx, "ALTER TABLE occurrences RENAME TO occurrences_away"); err != nil {
		t.Fatal(err)
	}
	service.ai.settlePeople(currentState(t, service))
	if _, err := service.clusterPeople(ctx); err != nil {
		t.Fatalf("a settled Catalog was read again: %v", err)
	}
	addObject(t, service.db, "a")
	if _, err := service.clusterPeople(ctx); err == nil {
		t.Fatal("a changed Catalog was not looked at")
	}
}
