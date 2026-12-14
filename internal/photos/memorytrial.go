package photos

import (
	"context"
	"database/sql"
	"errors"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// Memories on trial (docs/architecture/photo-memories.md#目标与范围): people
// and pets, themes and the babies' memories wait for their owner review
// (gate ②) and stay out of memories.Product until each passes. A library's
// owner (an administrator for the shared library) may try them before:
// libraries.memory_trial turns them on in that library's daily pass and
// reads, and for the shared library in the babies' memories (SelectSpan).

// trialKinds are the daily pass's kinds on trial.
var trialKinds = []string{"person", "theme"}

func memoryTrialOn(ctx context.Context, q queryer, libraryID string) (bool, error) {
	var on bool
	err := q.QueryRowContext(ctx, "SELECT memory_trial FROM libraries WHERE id = ?", libraryID).Scan(&on)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	return on, err
}

// memoryOptions is how the library's memories are made: the product's, the
// trial's where the library tries the kinds on trial, with the learning on
// where the service was asked to.
func (s *Service) memoryOptions(ctx context.Context, library string) (memories.Options, error) {
	opts := memories.Product
	trial, err := memoryTrialOn(ctx, s.db, library)
	if err != nil {
		return opts, err
	}
	if trial {
		opts = memories.Trial()
	}
	opts.Learn = opts.Learn || s.memoryLearn
	return opts, nil
}

// switchMemoryTrial turns the trial on or off in a library. Its last run
// goes stale, so its memories are made again for today under the new
// setting at the next daily pass, within minutes (RunMemories), and the
// stories made show until then; those of the kinds on trial not while it
// is off (memoryFilter).
func (s *Service) switchMemoryTrial(ctx context.Context, tx *sql.Tx, p Principal, lib library, on bool) error {
	if was, err := memoryTrialOn(ctx, tx, lib.id); err != nil || was == on {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE libraries SET memory_trial = ? WHERE id = ?", on, lib.id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE memory_runs SET stale = 1 WHERE library_id = ?", lib.id); err != nil {
		return err
	}
	action := "library.memory_trial_on"
	if !on {
		action = "library.memory_trial_off"
	}
	return s.audit(ctx, tx, p.UserID, action, lib.id, "")
}
