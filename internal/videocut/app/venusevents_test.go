package app_test

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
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
func filmEventsCSV(t *testing.T, root string) []map[string]string {
	t.Helper()
	var events []map[string]string
	for _, row := range eventsCSV(t, root) {
		if !strings.HasPrefix(row["request_key"], "workflow") {
			events = append(events, row)
		}
	}
	return events
}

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
	rows := filmEventsCSV(t, root)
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
		"a server name":          {"k", []app.VenusEvent{event("upload.start", at, "")}},
		"an import with text":    {"k", []app.VenusEvent{event("import.start", at, `{"importBatch":"e894d58c-b838-498c-91a6-e34af0a27e22","files":1,"name":"private.mp4"}`)}},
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
	if rows := filmEventsCSV(t, root); len(rows) != 100 || rows[99]["data.query"] != strings.Repeat("海", 500) || rows[99]["data.failed"] != "false" {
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
	for _, row := range filmEventsCSV(t, root) {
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
// However they arrive, an end takes its start's number in the CSV
// (2026-12-02 决定 33). A reused export keeps the previous number (12-11).
func TestAnExportsNumberDoesNotDependOnTheOrderItsBatchesArrived(t *testing.T) {
	first := []app.VenusEvent{
		event("export.start", "2026-12-05T09:00:00Z", ""), event("export.done", "2026-12-05T09:02:00Z", ""),
		event("export.start", "2026-12-05T09:03:00Z", `{"reused":true}`),
		event("export.done", "2026-12-05T09:03:01Z", `{"reused":true}`),
	}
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
			for _, row := range filmEventsCSV(t, root) {
				got = append(got, row["name"]+" "+row["export_number"])
			}
			want := []string{"export.start 1", "export.done 1", "export.start 1", "export.done 1", "export.start 2", "export.fail 2", "page.leave "}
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
		for _, row := range filmEventsCSV(t, root) {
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

// What a member or a page wrote cannot run as a formula in a spreadsheet
// (CSV injection): text beginning as one is written after an apostrophe,
// numbers as they are.
func TestTheCSVWritesTextASpreadsheetDoesNotRun(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	project, _, err := store.CreateVenusProject(ctx, "user:alice", "k1", []domain.VenusLocalFile{localFile("a.mov", 2)})
	if err != nil {
		t.Fatal(err)
	}
	batch := []app.VenusEvent{event("assistant.search", "2026-12-05T09:00:00Z",
		`{"query":"=HYPERLINK(\"http://x\",\"点我\")","wide":"＝1+1","plain":"海边","sinceLast":-3}`)}
	if err := store.ReportVenusEvents(ctx, "user:alice", project.ID, "=1+1", batch); err != nil {
		t.Fatal(err)
	}
	rows := filmEventsCSV(t, root)
	if len(rows) != 1 {
		t.Fatalf("rows = %v", rows)
	}
	want := map[string]string{
		"request_key":    "'=1+1",
		"data.query":     `'=HYPERLINK("http://x","点我")`,
		"data.wide":      "'＝1+1",
		"data.plain":     "海边",
		"data.sinceLast": "-3",
	}
	for column, cell := range want {
		if rows[0][column] != cell {
			t.Errorf("%s = %q, want %q", column, rows[0][column], cell)
		}
	}
}

// A work keeps a bounded number of a member's events: a batch beyond it is
// answered as kept and is not, another member's events and another work's
// are still kept.
func TestAWorkKeepsABoundedNumberOfEvents(t *testing.T) {
	app.KeepVenusEvents(t, 3)
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	project, _, err := store.CreateVenusProject(ctx, "user:alice", "k1", []domain.VenusLocalFile{localFile("a.mov", 2)})
	if err != nil {
		t.Fatal(err)
	}
	two := []app.VenusEvent{event("heartbeat", "2026-12-05T09:00:00Z", ""), event("heartbeat", "2026-12-05T09:00:30Z", "")}
	for _, key := range []string{"b1", "b2"} {
		if err := store.ReportVenusEvents(ctx, "user:alice", project.ID, key, two); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.ReportVenusEvents(ctx, "user:alice", app.VenusSampleID, "b3", two); err != nil {
		t.Fatal(err)
	}
	rows := filmEventsCSV(t, root)
	kept := map[string]int{}
	for _, row := range rows {
		kept[row["project_id"]+" "+row["request_key"]]++
	}
	if len(rows) != 4 || kept[project.ID+" b1"] != 2 || kept[project.ID+" b2"] != 0 || kept[app.VenusSampleID+" b3"] != 2 {
		t.Fatalf("kept = %v", kept)
	}
}

func TestImportEventsKeepTheirDraftAndFollowItsWork(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root, newLibrary(), time.Now)
	ctx := t.Context()
	const owner = "user:alice"
	const draft = "import:d894d58c-b838-498c-91a6-e34af0a27e21"
	const at = "2026-12-05T09:00:00Z"
	const batch = "e894d58c-b838-498c-91a6-e34af0a27e22"
	start := event("import.start", at, `{"importBatch":"`+batch+`","files":2}`)
	done := event("import.done", at, `{"importBatch":"`+batch+`","files":2,"durationMs":1000,"footageSeconds":32,"failedFiles":1,"cancelledFiles":0}`)
	report := func(key string, value app.VenusEvent) {
		t.Helper()
		if err := store.ReportVenusEvents(ctx, owner, draft, key, []app.VenusEvent{value}); err != nil {
			t.Fatal(err)
		}
	}
	report("old", start)
	if rows := eventsCSV(t, root); len(rows) != 1 || rows[0]["project_id"] != draft {
		t.Fatalf("unmade work's events: %v", rows)
	}
	work, created, err := store.CreateVenusProjectWithImport(ctx, owner, "create", draft, "", []domain.VenusLocalFile{localFile("private.mov", 2)})
	if err != nil || !created {
		t.Fatalf("create: %v, created %t", err, created)
	}
	if _, _, err := store.CreateVenusProjectWithImport(ctx, owner, "another", draft, "", []domain.VenusLocalFile{localFile("private.mov", 2)}); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("create a second work from the same draft: %v", err)
	}
	if again, created, err := store.CreateVenusProjectWithImport(ctx, owner, "create", draft, "", []domain.VenusLocalFile{localFile("private.mov", 2)}); err != nil || created || again.ID != work.ID {
		t.Fatalf("same draft and request: %v created=%v err=%v", again.ID, created, err)
	}
	report("old", start) // same in-flight batch reaches the detached URL again
	report("late", done)
	rows := eventsCSV(t, root)
	if len(rows) != 3 {
		t.Fatalf("linked events: %v", rows)
	}
	for _, row := range rows {
		if row["project_id"] != work.ID || row["user_id"] != owner {
			t.Fatalf("linked event: %v", row)
		}
		switch row["name"] {
		case "import.start":
			if row["data.files"] != "2" || row["data.importBatch"] != batch {
				t.Fatalf("start: %v", row)
			}
		case "import.done":
			if row["data.failedFiles"] != "1" || row["data.footageSeconds"] != "32" || row["data.durationMs"] != "1000" {
				t.Fatalf("done: %v", row)
			}
		case "project.create":
			if row["data.projectNumber"] != "1" {
				t.Fatalf("create: %v", row)
			}
		default:
			t.Fatalf("unexpected event: %v", row)
		}
	}
	if err := store.DeleteVenusProject(ctx, owner, work.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.ReportVenusEvents(ctx, owner, draft, "late", []app.VenusEvent{done}); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("deleted work's late import: %v", err)
	}
	if _, _, err := store.CreateVenusProject(ctx, owner, "more", []domain.VenusLocalFile{localFile("else.mov", 2)}); err != nil {
		t.Fatal(err)
	}
	if rows := eventsCSV(t, root); len(rows) != 1 || rows[0]["data.projectNumber"] != "2" {
		t.Fatalf("after deletion and another create: %v", rows)
	}
}

func TestVenusWorkflowRecordsEachUploadAttemptInterruption(t *testing.T) {
	e := newVenusJobEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	project := e.create(owner, "upload", localFile("a.mov", 2))
	started, err := e.store.GenerateVenus(ctx, owner, project.ID, "start")
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := e.store.ReportVenusUpload(ctx, owner, project.ID, started.UploadAttempt, true); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.store.ResumeVenusWithKey(ctx, owner, project.ID, "resume-after-close"); err != nil {
		t.Fatal(err)
	}
	e.clock.advance(app.VenusUploadTimeout)
	for range 2 {
		if _, err := e.store.ResumeVenusWithKey(ctx, owner, project.ID, "resume-expired"); err != nil {
			t.Fatal(err)
		}
	}
	e.clock.advance(app.VenusUploadTimeout)
	next := e.create("user:bob", "waiting", localFile("b.mov", 2))
	if _, err := e.store.GenerateVenus(ctx, "user:bob", next.ID, "take-expired-slot"); err != nil {
		t.Fatal(err)
	}
	count := map[string]int{}
	reasons := map[string]int{}
	for _, row := range eventsCSV(t, e.root) {
		if row["project_id"] != project.ID {
			continue
		}
		count[row["name"]]++
		if row["name"] == "upload.fail" {
			reasons[row["data.reason"]]++
		}
	}
	if count["upload.start"] != 3 || count["upload.fail"] != 3 || reasons["lease_expired"] != 2 || reasons["interrupted"] != 1 {
		t.Fatalf("upload events = %v, reasons = %v", count, reasons)
	}
}

func TestVenusWorkflowRecordsStallSeparatelyFromAnExpiredLease(t *testing.T) {
	e := newVenusJobEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	project := e.create(owner, "upload", localFile("a.mov", 2))
	started, err := e.store.GenerateVenus(ctx, owner, project.ID, "start")
	if err != nil {
		t.Fatal(err)
	}
	const interval = 30 * time.Second
	for elapsed := time.Duration(0); elapsed <= app.VenusUploadStall; elapsed += interval {
		if err := e.store.ReportVenusUploadProgress(ctx, owner, project.ID, started.UploadAttempt, false, new(int64(0))); err != nil {
			t.Fatal(err)
		}
		e.clock.advance(interval)
	}
	next := e.create("user:bob", "waiting", localFile("b.mov", 2))
	if _, err := e.store.GenerateVenus(ctx, "user:bob", next.ID, "take-stalled-slot"); err != nil {
		t.Fatal(err)
	}
	if err := e.store.SweepVenus(ctx); err != nil {
		t.Fatal(err)
	}
	var reasons []string
	for _, row := range eventsCSV(t, e.root) {
		if row["project_id"] == project.ID && row["name"] == "upload.fail" {
			reasons = append(reasons, row["data.reason"])
		}
	}
	if len(reasons) != 1 || reasons[0] != "stalled" {
		t.Fatalf("upload failure reasons = %v, want [stalled]", reasons)
	}
}

func TestVenusWorkflowCSVReportsCommittedTransitions(t *testing.T) {
	e := newVenusJobEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	names := []string{"a.mov", "b.mov", "c.mov", "d.mov"}
	var files []domain.VenusLocalFile
	for _, name := range names {
		e.lib.add("asset:it:"+name, owner, "object:"+name, 2)
		files = append(files, localFile(name, 2))
	}
	project := e.create(owner, "it", files...)
	e.lib.measured = func(_ string, since time.Time) *photos.MontageAnalysisMetrics {
		// The last API call was still running when this analysis began.
		return &photos.MontageAnalysisMetrics{MeasuredSince: &since, LastCall: new(since.Add(time.Millisecond))}
	}
	e.clock.advance(time.Minute)
	preexisting := e.clock.now()
	e.clock.advance(time.Minute)
	e.lib.transfer = map[string]*photos.GrantedTransfer{
		"asset:it:a.mov": {Bytes: new(files[0].Size), ReceiptID: "receipt-a"},
		"asset:it:b.mov": {ImportedAt: preexisting, CoverageFrom: new(preexisting.Add(-time.Hour))},
		"asset:it:c.mov": {},
		"asset:it:d.mov": {Bytes: new(files[3].Size), ReceiptID: "receipt-d"},
	}
	if _, _, err := e.store.CreateVenusProject(ctx, owner, "it", files); err != nil {
		t.Fatal(err)
	}
	text := "private place name"
	for range 2 {
		if _, err := e.store.SetVenusSettings(ctx, owner, project.ID, app.VenusSettingsChange{StyleText: &text}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.store.GenerateVenus(ctx, owner, project.ID, "generate:it"); err != nil {
		t.Fatal(err)
	}
	give := func(i int, source string) {
		t.Helper()
		key := "file:" + names[i]
		if _, err := e.store.AddVenusAssetWithTransfer(ctx, owner, "alice", project.ID, key, "asset:it:"+names[i], project.Files[i].ID, source); err != nil {
			t.Fatal(err)
		}
	}
	give(0, "tus")
	give(0, "tus")
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	if got := e.project(owner, project.ID); got.State != domain.VenusUploadInterrupted {
		t.Fatalf("interruption: %v", got.State)
	}
	if _, err := e.store.ResumeVenus(ctx, owner, project.ID); err != nil {
		t.Fatal(err)
	}
	give(1, "album")
	give(2, "")
	give(3, "album") // a prior tus finished before its first attachment reached VideoCut
	// No sweep here. The generation job commits any terminal analysis it sees.
	if got := e.runVenus(project.ID); got.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", got.State, got.Failure)
	}
	at := e.clock.now().Format(time.RFC3339Nano)
	filmEvents := []app.VenusEvent{
		event("page.enter", at, `{"page":"cut","state":"ready"}`),
		event("shot.replace", at, `{"slot":2,"sinceLast":1.5}`),
		event("search", at, `{"query":"daytime","results":6,"rewrites":2}`),
		event("search.pick", at, `{"rank":3,"results":6,"slot":2}`),
		event("export.start", at, ""),
		event("export.done", at, `{"seconds":0.5,"bytes":4096}`),
		event("page.leave", at, `{"page":"cut","seconds":16}`),
	}
	if err := e.store.ReportVenusEvents(ctx, owner, project.ID, "film", filmEvents); err != nil {
		t.Fatal(err)
	}
	rows := eventsCSV(t, e.root)
	group := map[string][]map[string]string{}
	for _, row := range rows {
		if row["name"] == "analysis.file" && row["data.reused"] == "true" {
			t.Fatalf("in-flight call marked as cached: %v", row)
		}
		group[row["name"]] = append(group[row["name"]], row)
		for _, cell := range row {
			if cell == text || cell == names[0] {
				t.Fatalf("private field in CSV: %q", cell)
			}
		}
	}
	for name, want := range map[string]int{"project.create": 1, "settings.change": 1, "upload.start": 2,
		"upload.file": 4, "upload.fail": 1, "upload.done": 1, "analysis.file": 4, "analysis.done": 1, "generate.start": 1, "generate.done": 1,
		"page.enter": 1, "page.leave": 1, "shot.replace": 1, "search": 1, "search.pick": 1, "export.start": 1, "export.done": 1} {
		if len(group[name]) != want {
			t.Fatalf("%s = %v (wanted %d), all: %v", name, group[name], want, group)
		}
	}
	for name, want := range map[string]map[string]string{
		"settings.change": {"setting": "customStylePresent", "oldValue": "false", "newValue": "true", "finalValue": "true"},
		"upload.fail":     {"transferredFiles": "1", "reusedFiles": "0", "interruptions": "1", "failedFiles": "3"},
		"upload.done":     {"transferredFiles": "1", "reusedFiles": "1", "unknownTransferFiles": "1", "interruptions": "1", "failedFiles": "0"},
		"analysis.done":   {"files": "4", "skippedFiles": "0", "apiMeasuredFiles": "0", "apiMillis": ""},
		"generate.start":  {"customStylePresent": "true", "retry": "false"},
		"page.enter":      {"page": "cut", "state": "ready"},
		"page.leave":      {"page": "cut", "seconds": "16"},
		"shot.replace":    {"slot": "2", "sinceLast": "1.5"},
		"search":          {"query": "daytime", "results": "6", "rewrites": "2"},
		"search.pick":     {"rank": "3", "results": "6"},
		"export.done":     {"seconds": "0.5", "bytes": "4096"},
	} {
		for k, value := range want {
			if got := group[name][0]["data."+k]; got != value {
				t.Errorf("%s.%s = %q, wanted %q", name, k, got, value)
			}
		}
	}
	if group["export.done"][0]["export_number"] != "1" {
		t.Fatalf("export number: %v", group["export.done"])
	}
	start, done := group["generate.start"][0], group["generate.done"][0]
	if start["data.length"] == "" || start["data.lengthMode"] != "auto" || start["data.recommendedLength"] == "" ||
		done["data.length"] == "" || done["data.filmSeconds"] == "" || done["data.shortened"] == "" || done["data.goodPictures"] == "" {
		t.Fatalf("the lengths wanted %v, made %v", start, done)
	}
	if group["generate.done"][0]["data.slots"] == "" || group["generate.done"][0]["data.meanCandidates"] == "" {
		t.Fatalf("the completed film's counts: %v", group["generate.done"])
	}
}
