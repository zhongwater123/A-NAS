package httpapi_test

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

const snapshotsPath = "/api/v1/snapshots"

func spacePath(id string) string { return "/api/v1/spaces/" + id }

// 备份中心: a file that left its folder over SMB, for another one, is found
// among the removed items and restored to where it was.
func TestAFileIsRestoredFromASnapshot(t *testing.T) {
	now := time.Date(2026, 10, 12, 10, 30, 0, 0, time.UTC)
	p := newContentProduct(t, files.Options{Now: func() time.Time { return now }, Location: time.UTC}, nil)
	docs, err := p.files.CreateDirectory(t.Context(), p.ownerUser, p.private.ID, "", "Docs")
	if err != nil {
		t.Fatal(err)
	}
	plan, err := p.files.Upload(t.Context(), p.ownerUser, p.private.ID, docs.ID, "plan.txt", strings.NewReader("the plan"))
	if err != nil {
		t.Fatal(err)
	}
	space := filepath.Join(p.volume, "spaces", "private", "owner")
	written := now.Add(-time.Hour)
	stamp := func(name string, at time.Time) {
		t.Helper()
		if err := os.Chtimes(filepath.Join(space, name), at, at); err != nil {
			t.Fatal(err)
		}
	}
	stamp("Docs/plan.txt", written)
	holds := func(name, want string) {
		t.Helper()
		if got, err := os.ReadFile(filepath.Join(space, name)); err != nil || string(got) != want {
			t.Fatalf("%s holds %q, %v; want %q", name, got, err, want)
		}
	}

	snapshots := spacePath(p.private.ID) + "/snapshots"
	p.owner.refused(http.MethodPost, snapshots, `{"name":" "}`, http.StatusUnprocessableEntity, "validation_failed")
	var snapshot files.Snapshot
	decode(t, p.owner.do(http.MethodPost, snapshots, `{"name":"before"}`, nil, http.StatusCreated).Body, &snapshot)
	if want := (files.Snapshot{ID: snapshot.ID, SpaceID: p.private.ID, Name: "before", Origin: files.SnapshotOriginManual, CreatedBy: p.ownerUser.ID,
		CreatedAt: now, FileCount: 1, SizeBytes: 8}); snapshot.ID == "" || snapshot != want {
		t.Fatalf("snapshot = %+v, want %+v", snapshot, want)
	}
	path := snapshotsPath + "/" + snapshot.ID
	entry := func(parentID, name string, change files.SnapshotChange) string {
		t.Helper()
		var list struct {
			Items []files.SnapshotEntry `json:"items"`
		}
		decode(t, p.owner.do(http.MethodGet, path+"/entries?parentId="+parentID, "", nil, http.StatusOK).Body, &list)
		if len(list.Items) != 1 || list.Items[0].Name != name || list.Items[0].Change != change || list.Items[0].ModifiedAt.IsZero() {
			t.Fatalf("entries of the snapshot = %+v, want %s, %q", list.Items, name, change)
		}
		return list.Items[0].ID
	}
	folder := entry("", "Docs", "")
	saved := entry(folder, "plan.txt", "")
	savedPath := path + "/entries/" + saved
	content := p.owner.do(http.MethodGet, savedPath+"/content", "", nil, http.StatusOK)
	if content.Body.String() != "the plan" || !strings.Contains(content.Header().Get("Content-Disposition"), "plan.txt") {
		t.Fatalf("download from the snapshot = %q %v", content.Body, content.Header())
	}
	p.owner.refused(http.MethodGet, path+"/entries/"+folder+"/content", "", http.StatusUnprocessableEntity, "validation_failed")
	var found struct {
		Items     []files.SnapshotMatch `json:"items"`
		Truncated bool                  `json:"truncated"`
	}
	search := spacePath(p.private.ID) + "/snapshot-search?q="
	decode(t, p.owner.do(http.MethodGet, search+"plan", "", nil, http.StatusOK).Body, &found)
	if len(found.Items) != 1 || found.Items[0].Path != "Docs/plan.txt" || !found.Items[0].InSpace || found.Truncated {
		t.Fatalf("search = %+v", found)
	}
	p.owner.refused(http.MethodGet, search+"%20", "", http.StatusUnprocessableEntity, "validation_failed")

	removed := func(want ...files.RemovedEntry) {
		t.Helper()
		var list struct {
			Items     []files.RemovedEntry `json:"items"`
			Truncated bool                 `json:"truncated"`
		}
		decode(t, p.owner.do(http.MethodGet, spacePath(p.private.ID)+"/removed-entries", "", nil, http.StatusOK).Body, &list)
		if len(list.Items)+len(want) > 0 && !reflect.DeepEqual(list.Items, want) || list.Truncated {
			t.Fatalf("removed entries = %+v, want %+v", list, want)
		}
	}
	removed()
	// The list must follow what happens over SMB by itself: any other
	// question asked first would do that for it.
	if err := os.Rename(filepath.Join(space, "Docs", "plan.txt"), filepath.Join(space, "moved.txt")); err != nil {
		t.Fatal(err)
	}
	p.write(t, "private/owner/moved.txt", []byte("a newer plan"))
	stamp("moved.txt", written.Add(time.Minute))
	removed(files.RemovedEntry{Path: "Docs/plan.txt", Name: "plan.txt", Kind: files.EntryKindFile, SizeBytes: 8, FileCount: 1, ModifiedAt: written,
		SnapshotID: snapshot.ID, SnapshotName: "before", Origin: files.SnapshotOriginManual, EntryID: saved, LastSeenAt: now})
	entry(folder, "plan.txt", files.ChangeRemoved)

	restore := func(from, body, parentID, name string) files.Entry {
		t.Helper()
		var restored files.Entry
		decode(t, p.owner.do(http.MethodPost, from+"/restore", body, nil, http.StatusCreated).Body, &restored)
		if restored.ID == "" || restored.Name != name || restored.ParentID != parentID {
			t.Fatalf("restored = %+v", restored)
		}
		return restored
	}
	back := `{"parentId":"` + docs.ID + `","name":"plan.txt"}`
	restored := restore(savedPath, back, docs.ID, "plan.txt")
	p.owner.refused(http.MethodPost, savedPath+"/restore", back, http.StatusConflict, "name_conflict")
	holds("Docs/plan.txt", "the plan")
	holds("moved.txt", "a newer plan")
	removed()
	entries, err := p.files.List(t.Context(), p.ownerUser, p.private.ID, "")
	if err != nil || len(entries) != 2 {
		t.Fatalf("entries = %+v, %v", entries, err)
	}
	for _, entry := range entries {
		if entry.Name == "moved.txt" && entry.ID != plan.ID || restored.ID == plan.ID || !restored.ModifiedAt.Equal(written) {
			t.Fatalf("moved file = %+v, restored = %+v; was %+v", entry, restored, plan)
		}
	}

	// The restored file has the snapshot's version, which can be put back
	// over a later one.
	var versions files.SnapshotMatch
	decode(t, p.owner.do(http.MethodGet, "/api/v1/files/"+restored.ID+"/versions", "", nil, http.StatusOK).Body, &versions)
	if versions.Path != "Docs/plan.txt" || len(versions.Versions) != 1 || versions.Versions[0].SnapshotID != snapshot.ID || versions.Versions[0].EntryID != saved || !versions.Versions[0].Current {
		t.Fatalf("versions = %+v", versions)
	}
	p.alice.refused(http.MethodGet, "/api/v1/files/"+restored.ID+"/versions", "", http.StatusForbidden, "forbidden")
	p.write(t, "private/owner/Docs/plan.txt", []byte("spoiled"))
	if replaced := restore(savedPath, strings.TrimSuffix(back, "}")+`,"replace":true}`, docs.ID, "plan.txt"); replaced.ID == restored.ID {
		t.Fatalf("replaced = %+v", replaced)
	}
	holds("Docs/plan.txt", "the plan")
	const all, whole = "before 的全部文件", `{"name":"before 的全部文件"}`
	restore(path, whole, "", all)
	holds(all+"/Docs/plan.txt", "the plan")
	p.owner.refused(http.MethodPost, path+"/restore", whole, http.StatusConflict, "name_conflict")
}

func TestSnapshotsAreTakenOnASchedule(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 10, 12, 10, 30, 0, 0, time.UTC)
	p := newContentProduct(t, files.Options{Now: func() time.Time { mu.Lock(); defer mu.Unlock(); return now }, Location: time.UTC}, nil)
	p.write(t, "private/owner/plan.txt", []byte("the plan"))
	schedule := spacePath(p.private.ID) + "/snapshot-schedule"
	current := func(client contentClient, path string) files.SnapshotSchedule {
		t.Helper()
		var answer files.SnapshotSchedule
		decode(t, client.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &answer)
		return answer
	}
	if got := current(p.owner, schedule); !got.Enabled || !got.CanManage || got.Keep != 14 || got.Time != "03:00" {
		t.Fatalf("default schedule = %+v", got)
	}
	body := func(settings files.SnapshotScheduleSettings) string {
		encoded, _ := json.Marshal(settings)
		return string(encoded)
	}
	tiered := files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyDaily, Time: "03:00", Keep: 14,
		Retention: files.RetentionTiered, Tiers: files.RetentionTiers{Daily: 7, Weekly: 4, Monthly: 6}}
	var saved files.SnapshotSchedule
	decode(t, p.owner.do(http.MethodPut, schedule, body(tiered), nil, http.StatusOK).Body, &saved)
	hoursOfADay, monthly := tiered, tiered
	hoursOfADay.Tiers.Hourly, monthly.Frequency = 24, "monthly"
	p.owner.refused(http.MethodPut, schedule, body(hoursOfADay), http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPut, schedule, body(monthly), http.StatusUnprocessableEntity, "validation_failed")
	if got := current(p.owner, schedule); saved.SnapshotScheduleSettings != tiered || got.SnapshotScheduleSettings != tiered {
		t.Fatalf("schedule = %+v, answered %+v; want %+v", got, saved, tiered)
	}
	hourly := body(files.SnapshotScheduleSettings{Enabled: true, Frequency: files.FrequencyHourly, Time: "00:00", Keep: 24, Retention: files.RetentionCount})
	decode(t, p.owner.do(http.MethodPut, schedule, hourly, nil, http.StatusOK).Body, &saved)
	if !saved.NextRunAt.Equal(time.Date(2026, 10, 12, 11, 0, 0, 0, time.UTC)) {
		t.Fatalf("hourly schedule = %+v", saved)
	}

	mu.Lock()
	now = time.Date(2026, 10, 12, 11, 1, 0, 0, time.UTC)
	mu.Unlock()
	if err := p.files.RunDueSnapshots(t.Context(), p.accounts, slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}
	var list struct {
		Items []files.Snapshot `json:"items"`
	}
	decode(t, p.owner.do(http.MethodGet, spacePath(p.private.ID)+"/snapshots", "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 1 || list.Items[0].Origin != files.SnapshotOriginScheduled || list.Items[0].CreatedBy != "system" {
		t.Fatalf("snapshots after the schedule ran = %+v", list.Items)
	}
	// Keeping it makes it one the schedule never deletes.
	kept, want := files.Snapshot{}, list.Items[0]
	want.Origin = files.SnapshotOriginManual
	decode(t, p.owner.do(http.MethodPost, snapshotsPath+"/"+want.ID+"/keep", "", nil, http.StatusOK).Body, &kept)
	if kept != want {
		t.Fatalf("kept = %+v, want %+v", kept, want)
	}

	// Another member reaches nothing of the space, and only looks at the
	// shared one's schedule. An administrator viewing a member's space only
	// looks too.
	owners, shared, alices := spacePath(p.private.ID), spacePath(p.shared.ID), spacePath(p.alicePrivate.ID)
	p.owner.do(http.MethodPost, "/api/v1/users/"+p.aliceUser.ID+"/viewing", `{"password":"`+contentPassword+`","reason":"help alice find a file","scope":"space"}`, nil, http.StatusCreated)
	p.owner.do(http.MethodGet, alices+"/snapshots", "", nil, http.StatusOK)
	if current(p.alice, shared+"/snapshot-schedule").CanManage || current(p.owner, alices+"/snapshot-schedule").CanManage {
		t.Error("someone who may only look at a schedule is told they can change it")
	}
	const mine, missing = `{"name":"mine"}`, snapshotsPath + "/snapshot:missing"
	for _, c := range []struct {
		client             contentClient
		method, path, body string
	}{
		{p.alice, http.MethodGet, owners + "/snapshots", ""},
		{p.alice, http.MethodGet, owners + "/snapshot-search?q=plan", ""},
		{p.alice, http.MethodGet, owners + "/removed-entries", ""},
		{p.alice, http.MethodPost, shared + "/snapshots", mine},
		{p.alice, http.MethodPut, shared + "/snapshot-schedule", hourly},
		{p.owner, http.MethodPost, alices + "/snapshots", mine},
		{p.owner, http.MethodPut, alices + "/snapshot-schedule", hourly},
	} {
		c.client.refused(c.method, c.path, c.body, http.StatusForbidden, "forbidden")
	}
	// A page may still show a snapshot that is gone.
	for _, c := range []struct{ method, path, body string }{
		{http.MethodDelete, missing, ""},
		{http.MethodPost, missing + "/keep", ""},
		{http.MethodPost, missing + "/restore", mine},
		{http.MethodGet, missing + "/entries", ""},
		{http.MethodPost, missing + "/entries/entry:missing/restore", mine},
	} {
		p.owner.refused(c.method, c.path, c.body, http.StatusNotFound, "not_found")
	}
}
