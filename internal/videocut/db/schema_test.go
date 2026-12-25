package db

import (
	"database/sql"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

func TestDatabaseStepsHaveWorkingDowns(t *testing.T) {
	sqlitedbtest.CheckReversible(t, schema, func(path string) (*sql.DB, error) {
		return sqlitedb.Open(path, sqlitedb.Options{})
	})
}

// A build from before the kinds of job (step 9) opens a database in which a
// draft was saved as a version and a version recut: the edit and recut
// jobs go with everything that hangs on them, the versions they saved with
// their drafts, and the project forgets it chose one of them. Foreign keys
// are off while a step goes back, so nothing cascades; sqlitedb.Migrate
// refuses a Down that leaves rows referring to rows no longer there.
func TestGoingBackBeforeJobKindsForgetsEditsAndRecuts(t *testing.T) {
	ctx := t.Context()
	db, err := sqlitedb.Open(t.TempDir()+"/videocut.db", sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	at := "2026-11-20T08:00:00.000000000Z"
	for _, statement := range []string{
		`INSERT INTO projects(id, owner_user_id, name, grant_id, state, created_at, updated_at, chosen_version_id)
			VALUES('project:1', 'user:alice', '海边', 'grant:1', 'ready', '` + at + `', '` + at + `', 'version:3')`,
		`INSERT INTO jobs(id, owner_user_id, project_id, request_key, settings_json, state, not_before, created_at, updated_at, plans, kind, source_version_id)
			VALUES('job:1', 'user:alice', 'project:1', 'k1', '{}', 'done', '` + at + `', '` + at + `', '` + at + `', 1, 'generate', NULL),
				('job:2', 'user:alice', 'project:1', 'k2', '{}', 'done', '` + at + `', '` + at + `', '` + at + `', 1, 'edit', 'version:1'),
				('job:3', 'user:alice', 'project:1', 'k3', '{}', 'done', '` + at + `', '` + at + `', '` + at + `', 1, 'recut', 'version:1')`,
		`INSERT INTO job_assets(job_id, asset_id, object_id) VALUES('job:1', 'asset:a', 'object:a'), ('job:2', 'asset:a', 'object:a'), ('job:3', 'asset:a', 'object:a')`,
		`INSERT INTO steps(job_id, name, input_key, state, started_at) VALUES('job:1', 'fill', 'k', 'done', '` + at + `'),
			('job:2', 'fill', 'k', 'done', '` + at + `'), ('job:3', 'fill', 'k', 'done', '` + at + `')`,
		`INSERT INTO rounds(id, job_id, owner_user_id, attempt_token, state, claimed_at, epoch, template, input_key)
			VALUES('round:1', 'job:3', 'user:alice', 'token', 'ended', '` + at + `', 0, 'plan-v3', 'k')`,
		`INSERT INTO versions(id, project_id, number, job_id, plan, version_key, film_asset_id, created_at, kind, source_version_id, draft_revision)
			VALUES('version:1', 'project:1', 1, 'job:1', 1, 'v1', 'asset:film1', '` + at + `', 'plan', NULL, NULL),
				('version:2', 'project:1', 2, 'job:2', 1, 'v2', 'asset:film2', '` + at + `', 'edit', 'version:1', 1),
				('version:3', 'project:1', 3, 'job:3', 1, 'v3', 'asset:film3', '` + at + `', 'recut', 'version:1', NULL)`,
		`INSERT INTO drafts(id, owner_user_id, project_id, base_version_id, revision, shots_json, updated_at)
			VALUES('draft:1', 'user:alice', 'project:1', 'version:1', 1, '{}', '` + at + `'), ('draft:2', 'user:alice', 'project:1', 'version:2', 0, '{}', '` + at + `')`,
		`INSERT INTO draft_revisions(draft_id, revision, op, shots_json, created_at) VALUES('draft:1', 0, 'create', '{}', '` + at + `'),
			('draft:2', 0, 'create', '{}', '` + at + `')`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	before := schema
	before.Steps = schema.Steps[:8]
	if err := sqlitedb.Migrate(ctx, db, before); err != nil {
		t.Fatalf("going back before the kinds of job: %v", err)
	}
	for query, want := range map[string]int{
		"SELECT COUNT(*) FROM jobs":                                     1,
		"SELECT COUNT(*) FROM versions":                                 1,
		"SELECT COUNT(*) FROM steps":                                    1,
		"SELECT COUNT(*) FROM job_assets":                               1,
		"SELECT COUNT(*) FROM rounds":                                   0,
		"SELECT COUNT(*) FROM drafts":                                   1,
		"SELECT COUNT(*) FROM draft_revisions":                          1,
		"SELECT COUNT(*) FROM projects WHERE chosen_version_id IS NULL": 1,
	} {
		var got int
		if err := db.QueryRowContext(ctx, query).Scan(&got); err != nil || got != want {
			t.Errorf("%s = %d, %v; want %d", query, got, err, want)
		}
	}
}

// The step that ties jobs to Venus projects (#852) keeps the first
// release's jobs as they were and queues the projects queued by when they
// last changed; going back forgets the Venus jobs and what hangs on them,
// and keeps the rest.
func TestVenusJobsComeAndGoWithTheirStep(t *testing.T) {
	ctx := t.Context()
	db, err := sqlitedb.Open(t.TempDir()+"/videocut.db", sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	exec := func(statements ...string) {
		t.Helper()
		for _, statement := range statements {
			if _, err := db.ExecContext(ctx, statement); err != nil {
				t.Fatalf("%s: %v", statement, err)
			}
		}
	}
	count := func(query string) int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, query).Scan(&n); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		return n
	}
	before := schema
	before.Steps = schema.Steps[:13]
	if err := sqlitedb.Migrate(ctx, db, before); err != nil {
		t.Fatal(err)
	}
	at := "2026-12-01T08:00:00Z"
	exec(`INSERT INTO projects(id, owner_user_id, name, grant_id, state, created_at, updated_at) VALUES('project:1', 'user:alice', '海边', 'grant:1', 'ready', '`+at+`', '`+at+`')`,
		`INSERT INTO jobs(id, owner_user_id, project_id, request_key, settings_json, state, not_before, created_at, updated_at)
			VALUES('job:1', 'user:alice', 'project:1', 'k1', '{}', 'done', '`+at+`', '`+at+`', '`+at+`')`,
		`INSERT INTO steps(job_id, name, input_key, state, started_at) VALUES('job:1', 'fill', 'k', 'done', '`+at+`')`,
		`INSERT INTO venus_projects(id, owner_user_id, name, state, settings_json, reported_at, created_at, updated_at)
			VALUES('venus:1', 'user:alice', '11-02·1天', 'queued', '{}', '`+at+`', '`+at+`', '`+at+`'),
			('venus:2', 'user:alice', '11-03·1天', 'generating', '{}', '`+at+`', '`+at+`', '`+at+`')`)
	if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	if count("SELECT COUNT(*) FROM jobs WHERE id = 'job:1' AND project_id = 'project:1' AND venus_project_id IS NULL AND kind = 'generate'") != 1 ||
		count("SELECT COUNT(*) FROM steps WHERE job_id = 'job:1'") != 1 {
		t.Fatal("the first release's job did not stay")
	}
	if count("SELECT COUNT(*) FROM venus_projects WHERE queued_at = '"+at+"'") != 1 || count("SELECT COUNT(*) FROM venus_projects WHERE queued_at IS NULL") != 1 {
		t.Fatal("queued_at is not the queued project's updated_at")
	}
	// A job is for one project or the other, never both nor neither.
	for _, bad := range []string{"'project:1', 'venus:2'", "NULL, NULL"} {
		if _, err := db.ExecContext(ctx, `INSERT INTO jobs(id, owner_user_id, project_id, venus_project_id, request_key, settings_json, state, not_before, created_at, updated_at, kind)
			VALUES('job:x', 'user:alice', `+bad+`, 'kx', '{}', 'queued', '`+at+`', '`+at+`', '`+at+`', 'venus')`); err == nil {
			t.Fatalf("a job for %s was taken", bad)
		}
	}
	exec(`INSERT INTO jobs(id, owner_user_id, venus_project_id, request_key, settings_json, state, not_before, created_at, updated_at, kind)
			VALUES('job:2', 'user:alice', 'venus:2', 'k2', '{}', 'running', '`+at+`', '`+at+`', '`+at+`', 'venus')`,
		`INSERT INTO job_assets(job_id, asset_id, object_id) VALUES('job:2', 'asset:a', 'object:a')`,
		`INSERT INTO steps(job_id, name, input_key, state, started_at) VALUES('job:2', 'analysis', 'k', 'done', '`+at+`')`,
		`INSERT INTO rounds(id, job_id, owner_user_id, attempt_token, state, claimed_at) VALUES('round:1', 'job:2', 'user:alice', 't', 'ended', '`+at+`')`)
	if err := sqlitedb.Migrate(ctx, db, before); err != nil {
		t.Fatalf("going back: %v", err)
	}
	for query, want := range map[string]int{
		"SELECT COUNT(*) FROM jobs":                    1,
		"SELECT COUNT(*) FROM steps":                   1,
		"SELECT COUNT(*) FROM job_assets":              0,
		"SELECT COUNT(*) FROM rounds":                  0,
		"SELECT COUNT(*) FROM venus_projects":          2,
		"SELECT COUNT(*) FROM jobs WHERE id = 'job:1'": 1,
	} {
		if got := count(query); got != want {
			t.Errorf("%s = %d, want %d", query, got, want)
		}
	}
}

// A build from before the hidden sample (#771) drops who deleted it, and
// lists the sample for them again; the step applied again starts empty.
func TestGoingBackBeforeTheHiddenSampleListsItAgain(t *testing.T) {
	ctx := t.Context()
	d, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	if err := d.HideVenusSample(ctx, "user:alice", at); err != nil {
		t.Fatal(err)
	}
	if hidden, err := d.VenusSampleHidden(ctx, "user:alice"); err != nil || !hidden {
		t.Fatalf("hidden = %v, %v", hidden, err)
	}
	// The hidden sample is step 12: the steps after it go back with it.
	before := schema
	before.Steps = schema.Steps[:11]
	if err := sqlitedb.Migrate(ctx, d.SQLForTests(), before); err != nil {
		t.Fatalf("going back: %v", err)
	}
	if err := sqlitedb.Migrate(ctx, d.SQLForTests(), schema); err != nil {
		t.Fatalf("going forward again: %v", err)
	}
	if hidden, err := d.VenusSampleHidden(ctx, "user:alice"); err != nil || hidden {
		t.Fatalf("hidden after going back and forward = %v, %v", hidden, err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
}

// The videos given before the proxies (#934) wait for theirs once the step
// is applied: one row a video, however many files were given it; files not
// given one have none. Going back forgets them, and a row added after is
// kept once.
func TestVideosGivenBeforeTheProxiesWaitForThem(t *testing.T) {
	ctx := t.Context()
	d, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	goBackBefore(t, d, "CREATE TABLE venus_proxies")
	at := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	when := sqlitedb.FormatTime(at)
	// Seed with the columns available before the proxy migration.
	if _, err := d.SQLForTests().ExecContext(ctx, `INSERT INTO venus_projects
			(id, owner_user_id, name, state, settings_json, reported_at, created_at, updated_at)
			VALUES ('p', 'user:alice', 'p', 'uploading', '{}', ?, ?, ?)`, when, when, when); err != nil {
		t.Fatal(err)
	}
	for i, file := range [][3]string{{"a", "asset:1", "object:1"}, {"b", "asset:1", "object:1"}, {"c", "asset:2", ""}, {"d", "", ""}} {
		if _, err := d.SQLForTests().ExecContext(ctx, `INSERT INTO venus_files
				(project_id, id, position, name, size, modified_at, read, read_failed, selected, starred, asset_id, object_id, asset_added_at)
				VALUES ('p', ?, ?, ?, 1, ?, 1, 0, 1, 0, ?, ?, ?)`, file[0], i, file[0], when, file[1], file[2], when); err != nil {
			t.Fatal(err)
		}
	}
	if err := sqlitedb.Migrate(ctx, d.SQLForTests(), schema); err != nil {
		t.Fatalf("going forward: %v", err)
	}
	states, err := d.VenusProxyStates(ctx, "p")
	if err != nil || len(states) != 2 || states["asset:1"] != ProxyPending || states["asset:2"] != ProxyPending {
		t.Fatalf("states = %v, %v", states, err)
	}
	if proxy, err := d.VenusProxy(ctx, "p", "asset:1"); err != nil || proxy.ObjectID != "object:1" || !proxy.Added.Equal(at) {
		t.Fatalf("asset:1 = %+v, %v", proxy, err)
	}
	// Given again, it stands as it did.
	if ok, err := d.SetVenusProxy(ctx, "p", "asset:1", ProxyReady, ""); err != nil || !ok {
		t.Fatalf("set %v %v", ok, err)
	}
	if err := d.Update(ctx, func(tx *Tx) error { return tx.AddVenusProxy(ctx, "p", "asset:1", "object:1", at.Add(time.Hour)) }); err != nil {
		t.Fatal(err)
	}
	if proxy, err := d.VenusProxy(ctx, "p", "asset:1"); err != nil || proxy.State != ProxyReady || !proxy.Added.Equal(at) {
		t.Fatalf("given again = %+v, %v", proxy, err)
	}
	// They go with their project.
	if err := d.Update(ctx, func(tx *Tx) error { return tx.DeleteVenusProject(ctx, "p") }); err != nil {
		t.Fatal(err)
	}
	if states, err := d.VenusProxyStates(ctx, "p"); err != nil || len(states) != 0 {
		t.Fatalf("after deleting = %v, %v", states, err)
	}
	if ok, err := d.SetVenusProxy(ctx, "p", "asset:1", ProxyReady, ""); err != nil || ok {
		t.Fatalf("set after deleting %v %v", ok, err)
	}
}

// A Venus job on its way when its films became picked by their pictures
// loses its second planning step, which nothing would run again; a film made
// and a first-release job keep theirs.
func TestAVenusJobOnItsWayLosesItsSecondPlanningStep(t *testing.T) {
	ctx := t.Context()
	d, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	goBackBefore(t, d, "ADD COLUMN few_good_pictures")
	db := d.SQLForTests()
	const at = "2026-12-24T08:00:00Z"
	for _, statement := range []string{
		`INSERT INTO projects(id, owner_user_id, name, grant_id, state, created_at, updated_at) VALUES('p', 'user:alice', '海边', 'grant:1', 'ready', '` + at + `', '` + at + `')`,
		`INSERT INTO venus_projects(id, owner_user_id, name, state, settings_json, reported_at, created_at, updated_at)
			VALUES('v1', 'user:alice', '一', 'generating', '{}', '` + at + `', '` + at + `', '` + at + `'), ('v2', 'user:alice', '二', 'ready', '{}', '` + at + `', '` + at + `', '` + at + `')`,
		`INSERT INTO jobs(id, owner_user_id, project_id, venus_project_id, request_key, settings_json, state, not_before, created_at, updated_at, kind)
			VALUES('first', 'user:alice', 'p', NULL, 'k1', '{}', 'waiting', '` + at + `', '` + at + `', '` + at + `', 'generate'),
			('going', 'user:alice', NULL, 'v1', 'k2', '{}', 'waiting', '` + at + `', '` + at + `', '` + at + `', 'venus'),
			('made', 'user:alice', NULL, 'v2', 'k3', '{}', 'done', '` + at + `', '` + at + `', '` + at + `', 'venus')`,
		`INSERT INTO steps(job_id, name, input_key, state, started_at) SELECT id, name, 'k', 'done', '` + at + `' FROM jobs, (SELECT 'pick' AS name UNION SELECT 'shots')`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	if err := sqlitedb.Migrate(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	var left string
	if err := db.QueryRowContext(ctx, "SELECT group_concat(step, ' ') FROM (SELECT job_id || ':' || name AS step FROM steps ORDER BY step)").Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != "first:pick first:shots going:pick made:pick made:shots" {
		t.Fatalf("steps left: %s", left)
	}
	goBackBefore(t, d, "ADD COLUMN few_good_pictures")
}

// The step that records the projects VideoCut made counts every project it
// keeps already, Venus's too: reconciling revokes their stray grants as
// before, and none of a project the montage center made.
func TestTheProjectsKeptBeforeAreVideoCutsOwn(t *testing.T) {
	ctx := t.Context()
	d, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	goBackBefore(t, d, "CREATE TABLE own_projects")
	when := sqlitedb.FormatTime(time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC))
	for _, statement := range []string{
		`INSERT INTO projects(id, owner_user_id, name, state, created_at, updated_at)
			VALUES('project:cut', 'user:alice', '海边', 'ready', '` + when + `', '` + when + `')`,
		`INSERT INTO venus_projects(id, owner_user_id, name, state, settings_json, reported_at, created_at, updated_at)
			VALUES('project:venus', 'user:bob', '旅行', 'uploading', '{}', '` + when + `', '` + when + `', '` + when + `')`,
	} {
		if _, err := d.SQLForTests().ExecContext(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	if err := sqlitedb.Migrate(ctx, d.SQLForTests(), schema); err != nil {
		t.Fatalf("going forward: %v", err)
	}
	for owner, want := range map[string]string{"user:alice": "project:cut", "user:bob": "project:venus"} {
		own, err := d.OwnProjects(ctx, owner)
		if err != nil || len(own) != 1 || !own[want] {
			t.Fatalf("projects of %s VideoCut made = %v, %v", owner, own, err)
		}
	}
}

// goBackBefore takes d back to before the step whose Up contains what. The
// step is found by what it does, so steps added after it do not move it.
func goBackBefore(t *testing.T, d *DB, what string) {
	t.Helper()
	step := slices.IndexFunc(schema.Steps, func(s sqlitedb.Step) bool { return strings.Contains(s.Up, what) })
	if step < 0 {
		t.Fatalf("no step does %q", what)
	}
	before := schema
	before.Steps = schema.Steps[:step]
	if err := sqlitedb.Migrate(t.Context(), d.SQLForTests(), before); err != nil {
		t.Fatalf("going back: %v", err)
	}
}
