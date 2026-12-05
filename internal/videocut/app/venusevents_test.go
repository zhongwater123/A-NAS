package app_test

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// event is one event as the film page sends it, with data as JSON.
func event(name, at, data string) app.VenusEvent {
	return app.VenusEvent{Name: name, At: at, Data: json.RawMessage(data)}
}

// eventsCSV is the events table as the command writes it, as rows of cells
// by their column's name.
func eventsCSV(t *testing.T, root string) []map[string]string {
	t.Helper()
	var out bytes.Buffer
	if err := app.WriteCSV(t.Context(), root, "events", &out); err != nil {
		t.Fatal(err)
	}
	text, ok := strings.CutPrefix(out.String(), "\xef\xbb\xbf")
	if !ok {
		t.Fatalf("the CSV does not begin with the byte order mark: %q", out.String())
	}
	records, err := csv.NewReader(strings.NewReader(text)).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]string
	for _, record := range records[1:] {
		row := map[string]string{}
		for i, name := range records[0] {
			row[name] = record[i]
		}
		rows = append(rows, row)
	}
	return rows
}

// A batch is kept once whatever its key is sent again, in its order, with
// its fields as the page named them; another member's work is not found.
func TestTheFilmPageEventsAreKeptOncePerBatch(t *testing.T) {
	root := t.TempDir()
	c := &clock{at: time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)}
	store := openStore(t, root, newLibrary(), c.now)
	ctx := t.Context()
	project, _, err := store.CreateVenusProject(ctx, "user:alice", "k1", []domain.VenusLocalFile{localFile("a.mov", 2)})
	if err != nil {
		t.Fatal(err)
	}
	batch := []app.VenusEvent{
		event("page.enter", "2026-12-05T09:00:00.000Z", `{"page":"cut","state":"ready"}`),
		event("shot.replace", "2026-12-05T17:00:01.5+08:00", `{"slot":3,"beat":"card:a#1","sinceLast":1.5}`),
		event("heartbeat", "2026-12-05T09:00:30Z", ""),
	}
	for range 2 {
		if err := store.ReportVenusEvents(ctx, "user:alice", project.ID, "b1", batch); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.ReportVenusEvents(ctx, "user:bob", project.ID, "b2", batch); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member's work = %v", err)
	}
	if err := store.ReportVenusEvents(ctx, "user:alice", "venus:none", "b3", batch); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a work not there = %v", err)
	}
	rows := eventsCSV(t, root)
	if len(rows) != 3 {
		t.Fatalf("rows = %v", rows)
	}
	want := []map[string]string{
		{"name": "page.enter", "at": "2026-12-05T09:00:00.000000000Z", "data.page": "cut", "data.state": "ready", "data.slot": ""},
		{"name": "shot.replace", "at": "2026-12-05T09:00:01.500000000Z", "data.slot": "3", "data.beat": "card:a#1", "data.sinceLast": "1.5"},
		{"name": "heartbeat", "at": "2026-12-05T09:00:30.000000000Z", "data.page": ""},
	}
	for i, row := range rows {
		if row["project_id"] != project.ID || row["user_id"] != "user:alice" || row["request_key"] != "b1" ||
			row["received_at"] != "2026-12-05T09:00:00.000000000Z" || row["export_number"] != "" {
			t.Fatalf("row %d = %v", i, row)
		}
		for column, cell := range want[i] {
			if row[column] != cell {
				t.Errorf("row %d %s = %q, want %q", i, column, row[column], cell)
			}
		}
	}
}

// A batch the contract refuses is refused whole, and nothing of it is kept.
func TestABatchTheContractRefusesKeepsNothing(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	at := "2026-12-05T09:00:00Z"
	ok := event("heartbeat", at, `{"seconds":30}`)
	many := make([]app.VenusEvent, app.MaxVenusEvents+1)
	for i := range many {
		many[i] = ok
	}
	fields := map[string]any{}
	for i := range 21 {
		fields[string(rune('a'+i))] = i
	}
	tooMany, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		key    string
		events []app.VenusEvent
	}{
		"no key":                 {"", []app.VenusEvent{ok}},
		"a key with a space":     {"a b", []app.VenusEvent{ok}},
		"a key too long":         {strings.Repeat("k", 129), []app.VenusEvent{ok}},
		"no event":               {"k", nil},
		"101 events":             {"k", many},
		"a name in capitals":     {"k", []app.VenusEvent{ok, event("Page.enter", at, "")}},
		"a name too long":        {"k", []app.VenusEvent{event("p"+strings.Repeat("a", 64), at, "")}},
		"no time":                {"k", []app.VenusEvent{event("heartbeat", "", "")}},
		"a time without a zone":  {"k", []app.VenusEvent{event("heartbeat", "2026-12-05T09:00:00", "")}},
		"data that is a list":    {"k", []app.VenusEvent{event("heartbeat", at, `[1]`)}},
		"data that is null":      {"k", []app.VenusEvent{event("heartbeat", at, `null`)}},
		"21 fields":              {"k", []app.VenusEvent{event("heartbeat", at, string(tooMany))}},
		"a field name with dash": {"k", []app.VenusEvent{event("heartbeat", at, `{"since-last":1}`)}},
		"a field of null":        {"k", []app.VenusEvent{event("heartbeat", at, `{"seconds":null}`)}},
		"a field that is a list": {"k", []app.VenusEvent{event("heartbeat", at, `{"seconds":[1]}`)}},
		"501 characters":         {"k", []app.VenusEvent{event("search", at, `{"query":"`+strings.Repeat("海", 501)+`"}`)}},
	} {
		if err := store.ReportVenusEvents(ctx, "user:alice", app.VenusSampleID, test.key, test.events); !errors.Is(err, domain.ErrInvalid) {
			t.Errorf("%s: %v, want ErrInvalid", name, err)
		}
	}
	// 500 characters, 20 fields and 100 events are within it.
	fine := event("search", at, `{"query":"`+strings.Repeat("海", 500)+`","results":0,"failed":false}`)
	if err := store.ReportVenusEvents(ctx, "user:alice", app.VenusSampleID, "k", append(many[2:], fine)); err != nil {
		t.Fatal(err)
	}
	if rows := eventsCSV(t, root); len(rows) != 100 || rows[99]["data.query"] != strings.Repeat("海", 500) || rows[99]["data.failed"] != "false" {
		t.Fatalf("%d rows kept, the last %v", len(rows), rows[len(rows)-1])
	}
}

// Which of the work's exports an export's events are is counted over the
// work, by when they happened (2026-12-02 决定 32): a start is the next one,
// its end takes the start's number, whatever batch or opening sent them.
// The sample's are counted for each member apart.
func TestAnExportsEventsAreNumberedAmongTheWorksExports(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	report := func(owner, key string, events ...app.VenusEvent) {
		t.Helper()
		if err := store.ReportVenusEvents(ctx, owner, app.VenusSampleID, key, events); err != nil {
			t.Fatal(err)
		}
	}
	report("user:alice", "b1", event("export.done", "2026-12-05T08:00:00Z", ""),
		event("export.start", "2026-12-05T09:00:00Z", ""), event("export.fail", "2026-12-05T09:01:00Z", `{"reason":"busy"}`))
	// Another opening, later: the second export.
	report("user:alice", "b2", event("page.enter", "2026-12-05T10:00:00Z", ""), event("export.start", "2026-12-05T10:00:05Z", ""))
	report("user:alice", "b3", event("export.done", "2026-12-05T10:02:00Z", `{"bytes":1000}`))
	report("user:bob", "b1", event("export.start", "2026-12-05T11:00:00Z", ""))
	numbers := map[string]string{}
	for _, row := range eventsCSV(t, root) {
		numbers[row["user_id"]+" "+row["name"]+" "+row["at"][11:16]] = row["export_number"]
	}
	for event, want := range map[string]string{
		"user:alice export.done 08:00":  "",
		"user:alice export.start 09:00": "1",
		"user:alice export.fail 09:01":  "1",
		"user:alice page.enter 10:00":   "",
		"user:alice export.start 10:00": "2",
		"user:alice export.done 10:02":  "2",
		"user:bob export.start 11:00":   "1",
	} {
		if got, ok := numbers[event]; !ok || got != want {
			t.Errorf("%s: export_number %q (kept %v), want %q", event, got, ok, want)
		}
	}
}

// The page's batches arrive out of order (web/src/videocut/app/track.ts):
// sent together, the newest first as the page closes, and one that failed
// for the network or a busy server again with its key after later ones.
// However they arrive, each export has its own number and its end the
// start's, counted when the CSV is written (2026-12-02 决定 33).
func TestAnExportsNumberDoesNotDependOnTheOrderItsBatchesArrived(t *testing.T) {
	first := []app.VenusEvent{event("export.start", "2026-12-05T09:00:00Z", ""), event("export.done", "2026-12-05T09:02:00Z", "")}
	second := []app.VenusEvent{event("export.start", "2026-12-05T10:00:00Z", "")}
	secondEnd := []app.VenusEvent{event("export.fail", "2026-12-05T10:03:00Z", `{"reason":"busy"}`), event("page.leave", "2026-12-05T10:04:00Z", "")}
	type batch struct {
		key    string
		events []app.VenusEvent
	}
	for name, arrivals := range map[string][]batch{
		"in order": {{"b1", first}, {"b2", second}, {"b3", secondEnd}},
		// The first export's batch was refused as busy (429) and sent again
		// with its key after the second's, then once more.
		"a failed batch sent again later": {{"b2", second}, {"b3", secondEnd}, {"b1", first}, {"b1", first}},
		// Closing, the page sends its newest batch first: the end before
		// its start.
		"the newest first as the page closes": {{"b3", secondEnd}, {"b2", second}, {"b1", first}},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			store := openStore(t, root, newLibrary(), time.Now)
			project, _, err := store.CreateVenusProject(t.Context(), "user:alice", "k1", []domain.VenusLocalFile{localFile("a.mov", 2)})
			if err != nil {
				t.Fatal(err)
			}
			for _, arrival := range arrivals {
				if err := store.ReportVenusEvents(t.Context(), "user:alice", project.ID, arrival.key, arrival.events); err != nil {
					t.Fatal(err)
				}
			}
			var got []string
			for _, row := range eventsCSV(t, root) {
				got = append(got, row["name"]+" "+row["export_number"])
			}
			want := []string{"export.start 1", "export.done 1", "export.start 2", "export.fail 2", "page.leave "}
			if strings.Join(got, ", ") != strings.Join(want, ", ") {
				t.Fatalf("rows %q, want %q", got, want)
			}
		})
	}
}

// A work's events go with it, however it goes: deleted, its last file taken
// out, or its member's account removed. Deleting the sample takes that
// member's events of it alone.
func TestTheEventsGoWithTheirWork(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	create := func(owner, key string) domain.VenusProject {
		t.Helper()
		project, _, err := store.CreateVenusProject(ctx, owner, key, []domain.VenusLocalFile{localFile("a.mov", 2)})
		if err != nil {
			t.Fatal(err)
		}
		return project
	}
	report := func(owner, id string) {
		t.Helper()
		if err := store.ReportVenusEvents(ctx, owner, id, "b:"+id, []app.VenusEvent{event("page.enter", "2026-12-05T09:00:00Z", "")}); err != nil {
			t.Fatal(err)
		}
	}
	kept := func() map[string]bool {
		t.Helper()
		out := map[string]bool{}
		for _, row := range eventsCSV(t, root) {
			out[row["user_id"]+" "+row["project_id"]] = true
		}
		return out
	}
	deleted, emptied, other := create("user:alice", "k1"), create("user:alice", "k2"), create("user:bob", "k3")
	for _, id := range []string{deleted.ID, emptied.ID, app.VenusSampleID} {
		report("user:alice", id)
	}
	report("user:bob", other.ID)
	report("user:bob", app.VenusSampleID)

	if err := store.DeleteVenusProject(ctx, "user:alice", deleted.ID); err != nil {
		t.Fatal(err)
	}
	if _, dropped, err := store.RemoveVenusFile(ctx, "user:alice", emptied.ID, emptied.Files[0].ID); err != nil || !dropped {
		t.Fatalf("taking out the last file = %v, dropped %v", err, dropped)
	}
	if got := kept(); len(got) != 3 || !got["user:alice sample"] || !got["user:bob sample"] || !got["user:bob "+other.ID] {
		t.Fatalf("after deleting alice's works: %v", got)
	}
	if err := store.DeleteVenusProject(ctx, "user:alice", app.VenusSampleID); err != nil {
		t.Fatal(err)
	}
	if got := kept(); len(got) != 2 || got["user:alice sample"] {
		t.Fatalf("after alice deleted the sample: %v", got)
	}
	if err := store.RemoveAccount(ctx, "user:bob"); err != nil {
		t.Fatal(err)
	}
	if got := kept(); len(got) != 0 {
		t.Fatalf("after bob's account went: %v", got)
	}
}

// The export names the tables it writes; another is an error.
func TestTheCSVExportWritesOnlyTheTablesItHas(t *testing.T) {
	root := t.TempDir()
	openStore(t, root, newLibrary(), time.Now)
	if err := app.WriteCSV(t.Context(), root, "nothing", &bytes.Buffer{}); err == nil {
		t.Fatal("a table not there was written")
	}
	var out bytes.Buffer
	if err := app.WriteCSV(t.Context(), root, "events", &out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "\xef\xbb\xbfproject_id,user_id,request_key,position,name,at,received_at,export_number\n" {
		t.Fatalf("no events = %q", out.String())
	}
	if err := app.WriteCSV(t.Context(), t.TempDir(), "events", &bytes.Buffer{}); err == nil {
		t.Fatal("a store not there was read")
	}
}
