//go:build linux

package scoring

import (
	"context"
	"errors"
	"testing"
)

// A rater check that cannot read the database is no answer that the account
// is not a rater: the page would tell a rater an administrator has not chosen
// them.
func TestAFailedRaterCheckIsNotARefusal(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.store.db.ExecContext(ctx, "ALTER TABLE raters RENAME TO raters_away"); err != nil {
		t.Fatal(err)
	}
	for name, call := range map[string]func() error{
		"IsRater": func() error {
			_, err := h.store.IsRater(ctx, "user:alice")
			return err
		},
		"OpenBatches": func() error {
			_, err := h.store.OpenBatches(ctx, "user:alice")
			return err
		},
		"RecentScores": func() error {
			_, err := h.store.RecentScores(ctx, "batch", "user:alice")
			return err
		},
	} {
		if err := call(); err == nil || errors.Is(err, ErrNotRater) {
			t.Errorf("%s() while raters cannot be read = %v, want the read error", name, err)
		}
	}
}
