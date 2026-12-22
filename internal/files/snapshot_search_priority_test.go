package files

import (
	"fmt"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func TestExactFilenameWinsBeforeSnapshotSearchCaps(t *testing.T) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	for _, fixture := range []struct {
		name                                string
		partialPaths, copies, want, control int
	}{
		{"path-cap", 100, 1, 100, 100},
		{"history-row-cap", 50, 100, 51, 50},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			s := newSearchFixture(t, func(f searchFixture) {
				for i := range fixture.copies {
					id := fmt.Sprintf("partial-%03d", i)
					f.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES (?,?,?,'member',?)", id, snapshotSearchSpace, id, stamp)
					for p := range fixture.partialPaths {
						f.version(id, fmt.Sprintf("A-%03d/plan-old.txt", p), "file", stamp, 8)
					}
				}
				f.version("new", "Z/PLaN", "file", stamp, 8)
				f.version("old", "Z/PLaN", "file", stamp, 8)
				f.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES ('other','different-space','other','member',?)", stamp)
				f.version("other", "0/plan", "file", stamp, 8)
			})
			got, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "plan")
			if err != nil || !truncated || len(got) != fixture.want {
				t.Fatalf("matches=%d truncated=%v err=%v", len(got), truncated, err)
			}
			if got[0].Name != "PLaN" || len(got[0].Versions) != 1 ||
				got[0].Versions[0].SnapshotID != "new" || got[0].Versions[0].Snapshots != 2 {
				t.Fatalf("first exact match = %+v", got[0])
			}
			exact, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "plan-old.txt")
			if err != nil || len(exact) != fixture.control || truncated {
				t.Fatalf("control matches=%d truncated=%v err=%v", len(exact), truncated, err)
			}
		})
	}
}

func TestSnapshotSearchExactPriorityTreatsWildcardsAsLiteral(t *testing.T) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	s := newSearchFixture(t, func(f searchFixture) {
		f.version("new", "A/x%_.txt", "file", stamp, 8)
		f.version("new", "B/unrelated.txt", "file", stamp, 8)
		f.version("new", "Z/%_.TXT", "file", stamp, 8)
	})
	matches, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "%_.txt")
	if err != nil || truncated || len(matches) != 2 || matches[0].Path != "Z/%_.TXT" || matches[1].Path != "A/x%_.txt" {
		t.Fatalf("literal matches=%+v truncated=%v err=%v", matches, truncated, err)
	}
}

func TestSnapshotSearchKeepsPathOrderWhenExactMatchesFillTheBudget(t *testing.T) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	s := newSearchFixture(t, func(f searchFixture) {
		for p := range 200 {
			f.version("new", fmt.Sprintf("Z-%03d/PLaN", p), "file", stamp, 8)
		}
		f.version("new", "A/plan-old.txt", "file", stamp, 8)
	})
	got, truncated, err := s.SearchSnapshots(t.Context(), accounts.User{}, snapshotSearchSpace, "plan")
	if err != nil || !truncated || len(got) != 100 {
		t.Fatalf("matches=%d truncated=%v err=%v", len(got), truncated, err)
	}
	for i, match := range got {
		if want := fmt.Sprintf("Z-%03d/PLaN", i); match.Path != want {
			t.Fatalf("match[%d]=%q, want %q", i, match.Path, want)
		}
	}
}

func BenchmarkSnapshotSearchExactPriority(b *testing.B) {
	const stamp = "2026-01-02T00:00:00.000000000Z"
	for _, run := range []struct {
		label                string
		count, copies, exact int
		query                string
		want                 int
		more                 bool
	}{
		{"small/one-exact", 40, 4, 1, "plan", 40, false},
		{"100k/one-exact", 2000, 50, 1, "plan", 100, true},
		{"100k/200-exact", 2000, 50, 200, "plan", 100, true},
		{"100k/rare", 2000, 50, 1, "plan.cold", 1, false},
		{"100k/no-match", 2000, 50, 1, "missing", 0, false},
	} {
		b.Run(run.label, func(b *testing.B) {
			s := newSearchFixture(b, func(f searchFixture) {
				for i := range run.copies {
					id := fmt.Sprintf("history-%03d", i)
					f.exec("INSERT INTO snapshots(id,space_id,name,created_by,created_at) VALUES (?,?,?,'member',?)", id, snapshotSearchSpace, id, stamp)
					for p := range run.count {
						path := fmt.Sprintf("A-%04d/plan-old.txt", p)
						if p >= run.count-run.exact {
							path = fmt.Sprintf("Z-%04d/plan", p)
						}
						f.version(id, path, "file", stamp, 8)
					}
				}
				if run.query == "plan.cold" {
					f.version("new", "Z/plan.cold", "file", stamp, 8)
				}
			})
			b.ReportAllocs()
			for b.Loop() {
				got, truncated, err := s.SearchSnapshots(b.Context(), accounts.User{}, snapshotSearchSpace, run.query)
				if err != nil || truncated != run.more || len(got) != run.want {
					b.Fatalf("matches=%d truncated=%v err=%v", len(got), truncated, err)
				}
			}
		})
	}
}
