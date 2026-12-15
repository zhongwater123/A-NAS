package transfers

import (
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func openTransferListStore(t testing.TB) *store {
	t.Helper()
	db, err := openStore(filepath.Join(t.TempDir(), "transfers.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.close() })
	return db
}

func TestTransferListOmitsArchiveSelectionsWithoutChangingSummaries(t *testing.T) {
	db := openTransferListStore(t)
	ctx := t.Context()
	start := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
	finished := start.Add(time.Minute)
	recent := finished.Add(time.Minute)
	selection := []string{"first", "照片", "last"}
	row := Transfer{
		Direction: Download, Kind: KindArchive, Name: "照片.zip",
		Location:   Location{SpaceID: "space", SpaceKind: accounts.SpaceKindShared},
		TotalBytes: 30, TransferredBytes: 12, Skipped: 1,
		CreatedAt: start, UpdatedAt: start, entries: selection,
	}
	pending, latest, older, other := row, row, row, row
	pending.ID, pending.State, pending.CreatedAt = "pending", StatePending, start.Add(3*time.Second)
	latest.ID, latest.State, latest.FinishedAt = "latest", StateFailed, &recent
	latest.CreatedAt = start.Add(2 * time.Second)
	latest.Error = &Failure{Code: "interrupted", Message: "the connection dropped"}
	older.ID, older.State, older.FinishedAt = "older", StateCompleted, &finished
	older.CreatedAt = start.Add(time.Second)
	other.ID, other.State = "other", StatePending
	for _, tr := range []Transfer{pending, latest, older} {
		if err := db.save(ctx, "owner", tr); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.save(ctx, "other-owner", other); err != nil {
		t.Fatal(err)
	}

	summaries, err := db.list(ctx, "owner", 1)
	if err != nil || len(summaries) != 2 {
		t.Fatalf("owner's summaries = %+v, %v", summaries, err)
	}
	if summaries[0].ID != pending.ID || summaries[1].ID != latest.ID {
		t.Fatalf("unexpected summary order, finished selection, or owner: %+v", summaries)
	}
	for _, summary := range summaries {
		full, err := db.get(ctx, "owner", summary.ID)
		if err != nil || !slices.Equal(full.entries, selection) {
			t.Fatalf("download selection for %q = %v, %v", summary.ID, full.entries, err)
		}
		full.entries = nil
		if !reflect.DeepEqual(summary, full) {
			t.Fatalf("summary = %+v, want %+v", summary, full)
		}
	}
}

func BenchmarkTransferListSummaries(b *testing.B) {
	for _, c := range []struct {
		name           string
		records, files int
	}{
		{"20_uploads", 20, 0},
		{"80_archives_250_files", 80, 250},
		{"500_archives_1000_files", 500, 1000},
	} {
		b.Run(c.name, func(b *testing.B) {
			db := openTransferListStore(b)
			owner := accounts.User{ID: "owner"}
			service := &Service{store: db, now: time.Now}
			base := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
			for i := range c.records {
				at := base.Add(time.Duration(i) * time.Second)
				row := Transfer{
					ID: fmt.Sprintf("transfer-%d", i), Direction: Upload, Kind: KindFile,
					Name: "example.jpg", State: StateCompleted, FinishedAt: &at,
					Location:  Location{SpaceID: "space", SpaceKind: accounts.SpaceKindShared},
					CreatedAt: at, UpdatedAt: at,
				}
				if c.files > 0 {
					row.Direction, row.Kind, row.Name = Download, KindArchive, "example.zip"
					row.entries = make([]string, c.files)
					for j := range row.entries {
						row.entries[j] = fmt.Sprintf("entry-%08d-%016x", i, j)
					}
				}
				if err := db.save(b.Context(), owner.ID, row); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportAllocs()
			for b.Loop() {
				got, err := service.List(b.Context(), owner)
				if err != nil || len(got) != c.records {
					b.Fatalf("listed %d records: %v", len(got), err)
				}
			}
		})
	}
}
