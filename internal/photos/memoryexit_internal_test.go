package photos

import (
	"testing"
	"time"
)

// The reminder's quota (memories_controls.PushBudget): fewer than two in
// any seven days, three days apart.
func TestTheReminderQuota(t *testing.T) {
	today := time.Date(2026, 10, 8, 0, 0, 0, 0, time.UTC)
	ago := func(days ...int) []string {
		var out []string
		for _, d := range days {
			out = append(out, today.AddDate(0, 0, -d).Format(dayLayout))
		}
		return out
	}
	for _, c := range []struct {
		sent []int
		want bool
	}{
		{nil, true},
		{[]int{1}, false},
		{[]int{2}, false},
		{[]int{3}, true},
		{[]int{6, 3}, false}, // two in the last seven days
		{[]int{7, 3}, true},  // a week ago no longer counts
		{[]int{8, 4}, true},
		{[]int{10, 7}, true},
		{[]int{0}, false}, // already today
	} {
		if got := reminderAllowed(today, ago(c.sent...)); got != c.want {
			t.Errorf("sent %v days ago: allowed %v, want %v", c.sent, got, c.want)
		}
	}
}

// The public screens see the libraries put on them and nothing else, no
// videos, change nothing, and are no member: no viewing grant, no memories
// of their own.
func TestTheScreensSeeOnlyTheLibrariesPutOnThem(t *testing.T) {
	now := time.Date(2026, 10, 8, 12, 0, 0, 0, time.UTC)
	on := library{id: "on", kind: LibraryKindPrivate, ownerUserID: "alice"}
	shared := library{id: "shared", kind: LibraryKindShared}
	p := Principal{UserID: screenPrincipal, Screen: true, Admin: true, screenLibraries: []string{on.id},
		Viewing: []ViewingGrant{{OwnerUserID: "bob", ExpiresAt: now.Add(time.Hour)}}}
	if !canView(p, on, now) || canView(p, shared, now) || canView(p, library{id: "bob", kind: LibraryKindPrivate, ownerUserID: "bob"}, now) {
		t.Error("the screens see a library not put on them, or not the one put on them")
	}
	for _, lib := range []library{on, shared} {
		if canAdd(p, lib) || canImport(p, lib) || canChange(p, lib, screenPrincipal) || canChange(p, lib, "alice") {
			t.Errorf("the screens may change %s", lib.id)
		}
	}
	if seesAsset(p, assetRecord{Video: &Video{}}) || !seesAsset(p, assetRecord{}) {
		t.Error("the screens see a video, or no photo")
	}
	if memoryReader(p) {
		t.Error("the screens read memories as a member")
	}
}
