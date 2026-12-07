package app

import (
	"context"
	"database/sql"
	"log/slog"
	"testing"
	"time"
)

// RunOnce runs the job due first, if one is, as RunJobs would.
func (s *Store) RunOnce(ctx context.Context) bool {
	if err := s.SweepRounds(ctx); err != nil {
		return false
	}
	job, found, err := s.claim(ctx)
	if err != nil || !found {
		return false
	}
	s.run(ctx, job)
	return true
}

// ExportOnce renders the Venus export due, if one is, as RunVenusExports
// would (#886).
func (s *Store) ExportOnce(ctx context.Context) bool {
	found, _ := s.exportOnce(ctx)
	return found
}

// RestartExports puts the Venus exports back to wait their turn, as the
// service starting does.
func (s *Store) RestartExports(ctx context.Context) error { return s.restartVenusExports(ctx) }

// SetEditing makes the store render with editing, as the real FFmpeg Worker.
func (s *Store) SetEditing(editing Editing) { s.editing = editing }

// FilmPath is where Venus project id's film is kept.
func (s *Store) FilmPath(id string) string { return s.venusFilmPath(id) }

// SweepFilms removes the films of projects no longer there, as the sweep
// does.
func (s *Store) SweepFilms(ctx context.Context) error { return s.removeOrphanFilms(ctx) }

// SetHeartbeat makes running jobs renew their lease, and look at their
// videos, more often.
func (s *Store) SetHeartbeat(every time.Duration) { s.beat = every }

// Claim marks the job due first running, as a run cut short by a crash
// leaves it.
func (s *Store) Claim(ctx context.Context) string {
	job, _, _ := s.claim(ctx)
	return job.id
}

// SetLogger makes the store log to logger.
func (s *Store) SetLogger(logger *slog.Logger) { s.logger = logger }

// KeepVenusEvents makes a work keep at most n of a member's events until
// the test ends.
func KeepVenusEvents(t interface{ Cleanup(func()) }, n int) {
	was := maxVenusEventsKept
	maxVenusEventsKept = n
	t.Cleanup(func() { maxVenusEventsKept = was })
}

// ShortenAssistantSearch makes 找片段 wait at most d for the photo
// library's search until the test ends.
func ShortenAssistantSearch(t interface{ Cleanup(func()) }, d time.Duration) {
	was := assistantSearchTimeout
	assistantSearchTimeout = d
	t.Cleanup(func() { assistantSearchTimeout = was })
}

// SetRoom makes the store see room, or none, for what it writes.
func (s *Store) SetRoom(room bool) {
	s.admits = func(string, int64) (bool, error) { return room, nil }
}

// UseMusic makes jobs take their songs from music rather than the store.
func (s *Store) UseMusic(music Music) { s.jobMusic = music }

// NextDue is how long RunJobs would sleep with no job to claim.
func (s *Store) NextDue(ctx context.Context) time.Duration { return s.nextDue(ctx) }

// Count is the number a query of one row and one column answers.
func (s *Store) Count(t testing.TB, query string, args ...any) int {
	t.Helper()
	var n int
	if err := s.db.SQLForTests().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Text is the text a query of one row and one column answers, "" for NULL.
func (s *Store) Text(t testing.TB, query string, args ...any) string {
	t.Helper()
	var text sql.NullString
	if err := s.db.SQLForTests().QueryRowContext(t.Context(), query, args...).Scan(&text); err != nil {
		t.Fatal(err)
	}
	return text.String
}

// Exec changes the database as no request does, for the states only a crash
// or an earlier release leaves behind.
func (s *Store) Exec(t testing.TB, query string, args ...any) {
	t.Helper()
	if _, err := s.db.SQLForTests().ExecContext(t.Context(), query, args...); err != nil {
		t.Fatal(err)
	}
}
