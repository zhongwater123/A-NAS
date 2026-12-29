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

// Ready jobs leave in the order they came due, whether they never ran or
// their lease ran out; a job for one photo alone leaves the others in place.
func TestClaimsFollowTheDueOrder(t *testing.T) {
	ctx := t.Context()
	db, err := openCatalog(filepath.Join(t.TempDir(), "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	now := time.Date(2026, time.December, 16, 0, 0, 0, 0, time.UTC)
	s := &Service{db: db, now: func() time.Time { return now }}
	id := func(n int) string { return fmt.Sprintf("%064x", n) }
	at := func(minutes int) string { return formatTime(now.Add(time.Duration(minutes) * time.Minute)) }
	// A photo's number is its place in the due order.
	for n, job := range map[int]struct {
		state, notBefore string
		lease            any
		attempts         int
	}{
		1: {"running", at(-4), at(-1), 1},
		2: {"pending", at(-3), nil, 0},
		3: {"running", at(-2), at(0), 1},
		4: {"pending", at(0), nil, 0},
		5: {"running", at(-9), at(1), 1},
		6: {"pending", at(1), nil, 0},
		7: {"running", at(-9), at(-9), jobMaxAttempts},
	} {
		_, objectErr := db.ExecContext(ctx, "INSERT INTO objects(id,size_bytes,media_type,created_at) VALUES(?,1,'image/jpeg','')", id(n))
		_, jobErr := db.ExecContext(ctx, `
INSERT INTO jobs(object_id,derivation,state,not_before,lease_until,attempts,created_at) VALUES(?,?,?,?,?,?,'')`,
			id(n), facesDerivation, job.state, job.notBefore, job.lease, job.attempts)
		if err := errors.Join(objectErr, jobErr); err != nil {
			t.Fatal(err)
		}
	}

	// The third photo's own job, twice: given back, it keeps its attempt.
	for range 2 {
		got, err := s.claimObjectJob(ctx, facesDerivation, id(3))
		if err != nil || got.objectID != id(3) || got.attempts != 2 {
			t.Fatalf("the claim for one photo = %+v, %v; want photo 3 at attempt 2", got, err)
		}
		if err := s.returnJob(ctx, got); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.claimObjectJob(ctx, facesDerivation, id(6)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("the claim for a photo not due = %v", err)
	}
	var claimed []string
	for {
		job, err := s.claimJob(ctx, facesDerivation)
		if errors.Is(err, sql.ErrNoRows) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		claimed = append(claimed, fmt.Sprintf("%s at %d", strings.TrimLeft(job.objectID, "0"), job.attempts))
	}
	if got := strings.Join(claimed, ", "); got != "1 at 2, 2 at 1, 3 at 2, 4 at 1" {
		t.Fatalf("claimed %s; want those due, in order", got)
	}
	var state, class string
	if err := db.QueryRowContext(ctx, "SELECT state, error_class FROM jobs WHERE object_id = ?", id(7)).Scan(&state, &class); err != nil ||
		state != "failed" || class != jobErrorInterrupted {
		t.Fatalf("a lease that ran out on the last attempt = %s/%s, %v; want failed as interrupted", state, class, err)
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
	var plan strings.Builder
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(detail + "; ")
	}
	// Only jobs due at the same instant are sorted, by object.
	if err := rows.Err(); err != nil || !strings.Contains(plan.String(), "SEARCH j USING INDEX jobs_ready (state=? AND not_before<?)") ||
		!strings.Contains(plan.String(), "USE TEMP B-TREE FOR LAST TERM OF ORDER BY") {
		t.Fatalf("plan = %s, %v; want a walk of jobs_ready in due order", &plan, err)
	}
}
