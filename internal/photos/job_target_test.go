package photos

import (
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClaimSamePhotoKeepsDueTimeAndOtherJobs(t *testing.T) {
	ctx := t.Context()
	db, err := openCatalog(filepath.Join(t.TempDir(), "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	now := time.Date(2026, time.December, 13, 0, 0, 0, 0, time.UTC)
	s := &Service{db: db, now: func() time.Time { return now }}

	id := func(n int) string { return fmt.Sprintf("%064x", n) }
	earlier, target, exhausted, future := id(1), id(2), id(3), id(4)
	for _, object := range []string{earlier, target, exhausted, future} {
		if _, err := db.ExecContext(ctx,
			"INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,1,'image/jpeg',?)",
			object, formatTime(now)); err != nil {
			t.Fatal(err)
		}
	}
	past, due, later := formatTime(now.Add(-time.Minute)), formatTime(now), formatTime(now.Add(time.Minute))
	for _, job := range []struct {
		object, derivation, state, notBefore string
		lease                                any
		attempts                             int
	}{
		{earlier, facesDerivation, "pending", past, nil, 0},
		{target, facesDerivation, "running", due, due, 1},
		{target, petsDerivation, "pending", later, nil, 0},
		{exhausted, facesDerivation, "running", past, past, jobMaxAttempts},
		{future, facesDerivation, "pending", later, nil, 0},
	} {
		if _, err := db.ExecContext(ctx, `
INSERT INTO jobs(object_id,derivation,state,not_before,lease_until,attempts,created_at) VALUES(?,?,?,?,?,?,?)`,
			job.object, job.derivation, job.state, job.notBefore, job.lease, job.attempts, due); err != nil {
			t.Fatal(err)
		}
	}

	got, err := s.claimObjectJob(ctx, facesDerivation, target)
	if err != nil || got.objectID != target || got.attempts != 2 {
		t.Fatalf("same-photo face claim = %+v, %v; want the target at attempt 2", got, err)
	}
	if _, err := s.claimObjectJob(ctx, petsDerivation, target); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("same-photo pet claim = %v; want not yet due", err)
	}
	if _, err := s.claimObjectJob(ctx, facesDerivation, future); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("future target claim = %v; want not yet due", err)
	}
	if err := s.returnJob(ctx, got); err != nil {
		t.Fatal(err)
	}
	got, err = s.claimObjectJob(ctx, facesDerivation, target)
	if err != nil || got.objectID != target || got.attempts != 2 {
		t.Fatalf("same-photo claim after return = %+v, %v; want the target again without spending an extra attempt", got, err)
	}
	first, err := s.claimJob(ctx, facesDerivation)
	if err != nil || first.objectID != earlier || first.attempts != 1 {
		t.Fatalf("next unrestricted claim = %+v, %v; want the earlier original at attempt 1", first, err)
	}
	var state, class string
	if err := db.QueryRowContext(ctx, "SELECT state, error_class FROM jobs WHERE object_id = ? AND derivation = ?",
		exhausted, facesDerivation).Scan(&state, &class); err != nil || state != "failed" || class != jobErrorInterrupted {
		t.Fatalf("exhausted lease = %q/%q, %v; want failed/interrupted", state, class, err)
	}
}

// An import queues a job per photo and claims them one at a time, so a claim
// must not read the queue: SQLite walks jobs_ready from the job due first.
func TestClaimingAJobDoesNotSortTheQueue(t *testing.T) {
	db, err := openCatalog(filepath.Join(t.TempDir(), "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	rows, err := db.QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+claimQuery(false, jobReadyOrder, "TRUE"), thumbnailDerivation, formatTime(time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(plan, "; ")
	// Only jobs due at the same instant are sorted, by object.
	if !strings.Contains(joined, "SEARCH j USING INDEX jobs_ready (state=? AND not_before<?)") ||
		!strings.Contains(joined, "USE TEMP B-TREE FOR LAST TERM OF ORDER BY") {
		t.Fatalf("plan = %s; want a walk of jobs_ready in due order", joined)
	}
}

// Expired leases and pending jobs are read apart, and still leave in the order
// they came due.
func TestClaimsFollowTheDueOrderAcrossStates(t *testing.T) {
	ctx := t.Context()
	db, err := openCatalog(filepath.Join(t.TempDir(), "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	now := time.Date(2026, time.December, 16, 0, 0, 0, 0, time.UTC)
	s := &Service{db: db, now: func() time.Time { return now }}
	at := func(minutes int) string { return formatTime(now.Add(time.Duration(minutes) * time.Minute)) }
	for i, job := range []struct {
		state, notBefore string
		lease            any
	}{
		{"pending", at(-3), nil},
		{"running", at(-4), at(-1)},
		{"running", at(-2), at(-1)},
		{"pending", at(-1), nil},
		{"running", at(-9), at(1)},
		{"pending", at(1), nil},
	} {
		object := fmt.Sprintf("%064x", i)
		if _, err := db.ExecContext(ctx, "INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,1,'image/jpeg','')", object); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, "INSERT INTO jobs(object_id,derivation,state,not_before,lease_until,created_at) VALUES(?,?,?,?,?,'')",
			object, thumbnailDerivation, job.state, job.notBefore, job.lease); err != nil {
			t.Fatal(err)
		}
	}
	var order []string
	for {
		job, err := s.claimJob(ctx, thumbnailDerivation)
		if errors.Is(err, sql.ErrNoRows) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		order = append(order, strings.TrimLeft(job.objectID, "0"))
	}
	if got := strings.Join(order, ","); got != "1,,2,3" {
		t.Fatalf("claimed %q; want the expired and pending jobs in due order, 1,0,2,3", got)
	}
}
