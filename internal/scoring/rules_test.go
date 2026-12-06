//go:build linux

package scoring

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// The tests in this file each hold one rule that could be taken out of the
// store on 2026-11-30 with every test still passing. Each fails without the
// rule its name says.

func TestABatchIsMadeOnlyOfAFolderInTheScoringFolder(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	write(t, filepath.Join(h.photos, "说明.txt"), []byte("not a folder"))
	for _, source := range []string{"没有这个文件夹", "说明.txt"} {
		_, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{Name: "一批", Source: source, Required: 1, Dimensions: []string{Overall}})
		if !errors.Is(err, ErrInvalid) {
			t.Errorf("a batch of %q: %v", source, err)
		}
	}
	var batches int
	if err := h.store.db.QueryRowContext(ctx, "SELECT count(*) FROM batches").Scan(&batches); err != nil || batches != 0 {
		t.Fatalf("the refused batches left %d rows: %v", batches, err)
	}
}

func TestDeletingABatchThatIsNotThereSaysSo(t *testing.T) {
	h := newHarness(t)
	if err := h.store.DeleteBatch(context.Background(), "batch_missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleting a batch that is not there: %v", err)
	}
}

func TestARaterIsAnAccountWithAName(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	for _, account := range []string{"", strings.Repeat("a", 129)} {
		if err := h.store.SetRater(ctx, account, "user:admin", true); !errors.Is(err, ErrInvalid) {
			t.Errorf("an account of %d characters as a rater: %v", len(account), err)
		}
	}
	longest := strings.Repeat("a", 128)
	if err := h.store.SetRater(ctx, longest, "user:admin", true); err != nil {
		t.Fatalf("an account of 128 characters as a rater: %v", err)
	}
	var raters int
	if err := h.store.db.QueryRowContext(ctx, "SELECT count(*) FROM raters").Scan(&raters); err != nil || raters != 1 {
		t.Fatalf("raters = %d, want the one that was accepted: %v", raters, err)
	}
}

func TestThereAreAtMostMaxCustomDimensions(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	for i := range maxCustomDimensions {
		if _, err := h.store.CreateDimension(ctx, "user:admin", fmt.Sprintf("打分项%03d", i), ""); err != nil {
			t.Fatalf("custom dimension %d: %v", i+1, err)
		}
	}
	if _, err := h.store.CreateDimension(ctx, "user:admin", "再多一个", ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("custom dimension %d: %v", maxCustomDimensions+1, err)
	}
}

func TestOnlyARaterReadsTheirRecentScores(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	batch := h.batchOf(t, 2, 1)
	h.raters(t, "user:alice")
	if _, err := h.store.RecentScores(ctx, batch.ID, "user:bob"); !errors.Is(err, ErrNotRater) {
		t.Fatalf("the recent scores of an account that is no rater: %v", err)
	}
	if recent, err := h.store.RecentScores(ctx, batch.ID, "user:alice"); err != nil || len(recent) != 0 {
		t.Fatalf("a rater's recent scores before any = %+v, %v", recent, err)
	}
}
