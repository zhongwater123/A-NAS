package db

import (
	"context"
	"database/sql"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// DatabaseName is the store's database file.
const DatabaseName = "videocut.db"

// schema grows a step per change (sqlitedb.Schema); every step has a Down,
// so that an older release takes the database back.
var schema = sqlitedb.Schema{
	Name:     DatabaseName,
	Baseline: func(context.Context, *sql.DB) error { return nil },
	Steps: []sqlitedb.Step{
		// 1: projects, the batches that brought their videos, the videos
		// fixed to their content, and grants waiting to be revoked. A batch
		// keeps what its request asked for, so that its request key repeats
		// that request alone, and stays registering until its videos are in
		// the project.
		{Up: `
CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    grant_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('registering', 'ready')),
    ask TEXT NOT NULL DEFAULT '',
    chronological INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX projects_by_owner ON projects(owner_user_id, created_at, id);

CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'add')),
    asset_ids TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('registering', 'done')),
    created_at TEXT NOT NULL,
    UNIQUE (owner_user_id, request_key)
);
CREATE INDEX batches_unfinished ON batches(owner_user_id) WHERE state = 'registering';

CREATE TABLE project_assets (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL,
    PRIMARY KEY (project_id, asset_id)
);

CREATE TABLE revocations (
    grant_id TEXT PRIMARY KEY,
    next_try TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
);
`, Down: `
DROP TABLE revocations;
DROP TABLE project_assets;
DROP TABLE batches;
DROP TABLE projects;
`},
		// 2: the songs members chose, with their analysis, and each
		// project's song and the excerpt's start (docs/specs/videocut-center.md,
		// 配乐). A song row is a member's; its copy, songs/<sha256>/audio,
		// is shared by content.
		{Up: `
CREATE TABLE songs (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    title TEXT NOT NULL,
    duration REAL NOT NULL,
    content_type TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('analyzing', 'ready', 'unusable')),
    reason TEXT NOT NULL DEFAULT '',
    waiting TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try TEXT,
    analysis_version TEXT NOT NULL DEFAULT '',
    analysis_json TEXT,
    loudness BLOB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (owner_user_id, sha256)
);
CREATE INDEX songs_by_content ON songs(sha256, state);
ALTER TABLE projects ADD COLUMN song_id TEXT;
ALTER TABLE projects ADD COLUMN song_start REAL;
ALTER TABLE projects ADD COLUMN song_selection TEXT;
`, Down: `
ALTER TABLE projects DROP COLUMN song_selection;
ALTER TABLE projects DROP COLUMN song_start;
ALTER TABLE projects DROP COLUMN song_id;
DROP TABLE songs;
`},
		// 3: jobs, the videos they started with, each step's input key and
		// result, the plans and the planning rounds (M9), and the versions
		// saved into the photo library (docs/architecture/videocut-center.md,
		// 持久任务).
		{Up: `
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'needs_input', 'done', 'failed', 'cancelled')),
    step TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before TEXT NOT NULL,
    lease_until TEXT,
    heartbeat_at TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    wait_reason TEXT NOT NULL DEFAULT '',
    error_class TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    missing_json TEXT,
    plan_rejections INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE (owner_user_id, request_key)
);
CREATE INDEX jobs_by_state ON jobs(state, not_before);
CREATE INDEX jobs_by_project ON jobs(project_id, created_at);

CREATE TABLE job_assets (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    PRIMARY KEY (job_id, asset_id)
);

CREATE TABLE steps (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    input_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'done')),
    result_json TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    PRIMARY KEY (job_id, name)
);

CREATE TABLE rounds (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    owner_user_id TEXT NOT NULL,
    attempt_token TEXT NOT NULL,
    run_ref TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('claimed', 'started', 'ended', 'abandoned')),
    claimed_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    reported_at TEXT,
    outcome TEXT NOT NULL DEFAULT ''
);

CREATE TABLE plans (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    step TEXT NOT NULL CHECK (step IN ('pick', 'shots')),
    round_id TEXT,
    catalog_key TEXT NOT NULL,
    answer_json TEXT NOT NULL,
    accepted_at TEXT NOT NULL,
    voided_at TEXT
);
CREATE INDEX plans_by_job ON plans(job_id, step, voided_at);

CREATE TABLE versions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    job_id TEXT NOT NULL UNIQUE,
    version_key TEXT NOT NULL UNIQUE,
    film_asset_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, number)
);
`, Down: `
DROP TABLE versions;
DROP TABLE plans;
DROP TABLE rounds;
DROP TABLE steps;
DROP TABLE job_assets;
DROP TABLE jobs;
`},
		{Up: "ALTER TABLE jobs ADD COLUMN save_started INTEGER NOT NULL DEFAULT 0", Down: "ALTER TABLE jobs DROP COLUMN save_started"},
		// 5: planning by the member's VNAS (docs/architecture/videocut-center.md,
		// 规划). plan_grants: when each member last registered a planning
		// grant, and under which name the waker knows them. jobs: which want
		// a round and since when, and their epoch, which replanning raises.
		// rounds: the epoch and the pick step's input key a round plans for,
		// its template, and when its model first called a tool. plan_answers:
		// the first answer taken for a step's input key, which the job's step
		// then takes into plans. plan_briefs: the brief built for a step's
		// input key.
		{Up: `
CREATE TABLE plan_grants (
    owner_user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    registered_at TEXT NOT NULL
);
ALTER TABLE jobs ADD COLUMN plan_wanted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN plan_wanted_at TEXT;
ALTER TABLE jobs ADD COLUMN plan_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rounds ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rounds ADD COLUMN template TEXT NOT NULL DEFAULT '';
ALTER TABLE rounds ADD COLUMN input_key TEXT NOT NULL DEFAULT '';
ALTER TABLE rounds ADD COLUMN called_at TEXT;
CREATE INDEX rounds_by_job ON rounds(job_id, claimed_at);
CREATE INDEX rounds_by_owner ON rounds(owner_user_id, reported_at);

CREATE TABLE plan_answers (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    step TEXT NOT NULL CHECK (step IN ('pick', 'shots')),
    input_key TEXT NOT NULL,
    round_id TEXT NOT NULL,
    answer_json TEXT NOT NULL,
    accepted_at TEXT NOT NULL,
    PRIMARY KEY (job_id, step, input_key)
);

CREATE TABLE plan_briefs (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    step TEXT NOT NULL CHECK (step IN ('pick', 'shots')),
    input_key TEXT NOT NULL,
    brief_json TEXT NOT NULL,
    PRIMARY KEY (job_id, step, input_key)
);
`, Down: `
DROP TABLE plan_briefs;
DROP TABLE plan_answers;
DROP INDEX rounds_by_owner;
DROP INDEX rounds_by_job;
ALTER TABLE rounds DROP COLUMN called_at;
ALTER TABLE rounds DROP COLUMN input_key;
ALTER TABLE rounds DROP COLUMN template;
ALTER TABLE rounds DROP COLUMN epoch;
ALTER TABLE jobs DROP COLUMN plan_epoch;
ALTER TABLE jobs DROP COLUMN plan_wanted_at;
ALTER TABLE jobs DROP COLUMN plan_wanted;
DROP TABLE plan_grants;
`},
		// 6: a job makes two films to choose from, as the prototype's 方案
		// (docs/specs/videocut-center.md, 两个方案): each plan the job took
		// and each version says which of the job's 方案 it is, and a job how
		// many it makes: one for the jobs from before this step, which go on
		// as they started. The answers and briefs of step 5 need nothing: a
		// later 方案's input keys are its own. A project also keeps which
		// track of the music library its song was copied from, for the page
		// to mark that track and no other of the same title.
		{Up: `
ALTER TABLE projects ADD COLUMN song_track TEXT;
ALTER TABLE jobs ADD COLUMN plans INTEGER NOT NULL DEFAULT 1;
ALTER TABLE plans ADD COLUMN plan INTEGER NOT NULL DEFAULT 1;
DROP INDEX plans_by_job;
CREATE INDEX plans_by_job ON plans(job_id, plan, step, voided_at);
CREATE TABLE versions_new (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    job_id TEXT NOT NULL,
    plan INTEGER NOT NULL DEFAULT 1,
    version_key TEXT NOT NULL UNIQUE,
    film_asset_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, number),
    UNIQUE (job_id, plan)
);
INSERT INTO versions_new(id, project_id, number, job_id, plan, version_key, film_asset_id, created_at)
    SELECT id, project_id, number, job_id, 1, version_key, film_asset_id, created_at FROM versions;
DROP TABLE versions;
ALTER TABLE versions_new RENAME TO versions;
`, Down: `
CREATE TABLE versions_old (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    job_id TEXT NOT NULL UNIQUE,
    version_key TEXT NOT NULL UNIQUE,
    film_asset_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, number)
);
INSERT INTO versions_old(id, project_id, number, job_id, version_key, film_asset_id, created_at)
    SELECT id, project_id, number, job_id, version_key, film_asset_id, created_at FROM versions WHERE plan = 1;
DROP TABLE versions;
ALTER TABLE versions_old RENAME TO versions;
DROP INDEX plans_by_job;
DELETE FROM plans WHERE plan <> 1;
ALTER TABLE plans DROP COLUMN plan;
CREATE INDEX plans_by_job ON plans(job_id, step, voided_at);
ALTER TABLE jobs DROP COLUMN plans;
ALTER TABLE projects DROP COLUMN song_track;
`},
		// 7: planning is a conversation of the member's planning instance
		// (docs/architecture/videocut-planning-session.md): why a round
		// stopped short of the model's planning, which says when the job
		// asks again (retryWait).
		{Up: "ALTER TABLE rounds ADD COLUMN failure TEXT NOT NULL DEFAULT ''", Down: "ALTER TABLE rounds DROP COLUMN failure"},
		// 8: editing a film after it was made (#596, ADR 0039). A project
		// keeps the version its member chose; a version its timeline, which
		// the save writes and a version from before is given from its job's
		// fill. A draft is a member's edit of one version: its shots over the
		// version's slots, which the version's timeline holds and a draft does
		// not keep; each step is a revision, the last hundred kept, and back is
		// the revision undoing it goes to.
		{Up: `
ALTER TABLE projects ADD COLUMN chosen_version_id TEXT;
ALTER TABLE versions ADD COLUMN timeline_json TEXT;
CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    base_version_id TEXT NOT NULL UNIQUE REFERENCES versions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    shots_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE draft_revisions (
    draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    op TEXT NOT NULL,
    seed INTEGER,
    back INTEGER,
    shots_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (draft_id, revision)
);
`, Down: `
DROP TABLE draft_revisions;
DROP TABLE drafts;
ALTER TABLE versions DROP COLUMN timeline_json;
ALTER TABLE projects DROP COLUMN chosen_version_id;
`},
		// 9: jobs of three kinds (#596): generate, as before; edit, which
		// renders a draft as a new version; recut. An edit or recut job and
		// the version it saves name the version they came from, and an edit
		// the draft's revision. A release from before knows neither: going
		// back forgets them, while their films stay in the photo library.
		// Foreign keys are off while a step goes back, so the Down takes
		// away itself what hangs on those jobs and versions.
		{Up: `
ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'generate' CHECK (kind IN ('generate', 'edit', 'recut'));
ALTER TABLE jobs ADD COLUMN source_version_id TEXT;
ALTER TABLE jobs ADD COLUMN draft_id TEXT;
ALTER TABLE jobs ADD COLUMN draft_revision INTEGER;
ALTER TABLE versions ADD COLUMN kind TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'edit', 'recut'));
ALTER TABLE versions ADD COLUMN source_version_id TEXT;
ALTER TABLE versions ADD COLUMN draft_revision INTEGER;
`, Down: `
UPDATE projects SET chosen_version_id = NULL WHERE chosen_version_id IN (SELECT id FROM versions WHERE kind <> 'plan');
DELETE FROM draft_revisions WHERE draft_id IN (SELECT id FROM drafts WHERE base_version_id IN (SELECT id FROM versions WHERE kind <> 'plan'));
DELETE FROM drafts WHERE base_version_id IN (SELECT id FROM versions WHERE kind <> 'plan');
DELETE FROM versions WHERE kind <> 'plan';
DELETE FROM job_assets WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM steps WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM rounds WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM plans WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM plan_answers WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM plan_briefs WHERE job_id IN (SELECT id FROM jobs WHERE kind <> 'generate');
DELETE FROM jobs WHERE kind <> 'generate';
ALTER TABLE versions DROP COLUMN draft_revision;
ALTER TABLE versions DROP COLUMN source_version_id;
ALTER TABLE versions DROP COLUMN kind;
ALTER TABLE jobs DROP COLUMN draft_revision;
ALTER TABLE jobs DROP COLUMN draft_id;
ALTER TABLE jobs DROP COLUMN source_version_id;
ALTER TABLE jobs DROP COLUMN kind;
`},
		// 10: Venus's projects (docs/specs/venus.md, ADR 0041): the list of
		// files the browser read, told by name, size and modification time,
		// and the state machine; the request keys of creating and
		// generating. reported_at is the last 报到 or request that counts as
		// one. The first release's projects and batches stay until Venus
		// serves everything.
		{Up: `
CREATE TABLE venus_projects (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('importing', 'pending', 'uploading', 'upload_interrupted', 'queued',
        'generating', 'ready', 'exporting', 'exported', 'failed')),
    settings_json TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX venus_projects_by_owner ON venus_projects(owner_user_id, updated_at);
CREATE INDEX venus_projects_reporting ON venus_projects(reported_at) WHERE state IN ('importing', 'pending', 'uploading');

CREATE TABLE venus_files (
    project_id TEXT NOT NULL REFERENCES venus_projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified_at TEXT NOT NULL,
    read INTEGER NOT NULL CHECK (read IN (0, 1)),
    read_failed INTEGER NOT NULL CHECK (read_failed IN (0, 1)),
    duration REAL,
    width INTEGER,
    height INTEGER,
    taken_at TEXT NOT NULL DEFAULT '',
    selected INTEGER NOT NULL CHECK (selected IN (0, 1)),
    starred INTEGER NOT NULL CHECK (starred IN (0, 1)),
    asset_id TEXT NOT NULL DEFAULT '',
    analysis TEXT NOT NULL DEFAULT 'none' CHECK (analysis IN ('none', 'running', 'done', 'skipped')),
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, name, size, modified_at)
);

CREATE TABLE venus_requests (
    owner_user_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    request TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES venus_projects(id) ON DELETE CASCADE,
    PRIMARY KEY (owner_user_id, request_key)
);
`, Down: `
DROP TABLE venus_requests;
DROP TABLE venus_files;
DROP TABLE venus_projects;
`},
		// Venus's uploads (#780): a project's photo grant, registered as its
		// first video arrives and added to with each, and when each file's
		// video was given to the project.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN grant_id TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_files ADD COLUMN asset_added_at TEXT NOT NULL DEFAULT '';
`, Down: `
ALTER TABLE venus_files DROP COLUMN asset_added_at;
ALTER TABLE venus_projects DROP COLUMN grant_id;
`},
		// The members who deleted Venus's sample (#771): every member
		// shares the one sample, so deleting it only takes it out of that
		// member's list. A release from before lists it for them again.
		{Up: `
CREATE TABLE venus_hidden_samples (
    owner_user_id TEXT PRIMARY KEY,
    hidden_at TEXT NOT NULL
);
`, Down: "DROP TABLE venus_hidden_samples"},
		// Venus's videos as generating takes them (#852, docs/architecture/
		// venus-generate.md, J1 and J2): the content the photo library gave
		// each, which a job's snapshot names it by; when its analysis ended,
		// as the sweep reads it from the library; and whether a failed
		// analysis was asked for again, once. A release from before keeps
		// the files and forgets these.
		{Up: `
ALTER TABLE venus_files ADD COLUMN object_id TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_files ADD COLUMN analysed_at TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_files ADD COLUMN analysis_retried INTEGER NOT NULL DEFAULT 0;
`, Down: `
ALTER TABLE venus_files DROP COLUMN analysis_retried;
ALTER TABLE venus_files DROP COLUMN analysed_at;
ALTER TABLE venus_files DROP COLUMN object_id;
`},
		// Venus generates by a job (#852, docs/architecture/venus-generate.md,
		// 决策 1): a job is for a first-release project or a Venus one, never
		// both, of a fourth kind; how long a Venus job waited for VNAS and for
		// the photo library, and since when it waits now. A Venus project keeps when it was queued,
		// which the queue goes by, why it failed and how often it was tried
		// again, and since when the photo library could not be asked for its
		// old videos' content (J1). Going back forgets the Venus jobs and
		// everything that hangs on them.
		{Up: `
CREATE TABLE jobs_new (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'needs_input', 'done', 'failed', 'cancelled')),
    step TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before TEXT NOT NULL,
    lease_until TEXT,
    heartbeat_at TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    wait_reason TEXT NOT NULL DEFAULT '',
    error_class TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    missing_json TEXT,
    plan_rejections INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    save_started INTEGER NOT NULL DEFAULT 0,
    plan_wanted INTEGER NOT NULL DEFAULT 0,
    plan_wanted_at TEXT,
    plan_epoch INTEGER NOT NULL DEFAULT 0,
    plans INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'generate' CHECK (kind IN ('generate', 'edit', 'recut', 'venus')),
    source_version_id TEXT,
    draft_id TEXT,
    draft_revision INTEGER,
    venus_project_id TEXT REFERENCES venus_projects(id) ON DELETE CASCADE,
    vnas_waited REAL NOT NULL DEFAULT 0,
    vnas_since TEXT,
    photos_waited REAL NOT NULL DEFAULT 0,
    photos_since TEXT,
    UNIQUE (owner_user_id, request_key),
    CHECK ((project_id IS NULL) <> (venus_project_id IS NULL))
);
INSERT INTO jobs_new(id, owner_user_id, project_id, request_key, settings_json, state, step, attempts, not_before, lease_until,
    heartbeat_at, cancel_requested, wait_reason, error_class, error, missing_json, plan_rejections, created_at, updated_at,
    finished_at, save_started, plan_wanted, plan_wanted_at, plan_epoch, plans, kind, source_version_id, draft_id, draft_revision)
SELECT id, owner_user_id, project_id, request_key, settings_json, state, step, attempts, not_before, lease_until,
    heartbeat_at, cancel_requested, wait_reason, error_class, error, missing_json, plan_rejections, created_at, updated_at,
    finished_at, save_started, plan_wanted, plan_wanted_at, plan_epoch, plans, kind, source_version_id, draft_id, draft_revision
FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX jobs_by_state ON jobs(state, not_before);
CREATE INDEX jobs_by_project ON jobs(project_id, created_at);
CREATE INDEX jobs_by_venus_project ON jobs(venus_project_id, created_at);
ALTER TABLE venus_projects ADD COLUMN queued_at TEXT;
ALTER TABLE venus_projects ADD COLUMN failure_step TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_projects ADD COLUMN failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_projects ADD COLUMN failure_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE venus_projects ADD COLUMN backfill_failing_since TEXT;
UPDATE venus_projects SET queued_at = updated_at WHERE state = 'queued';
`, Down: `
ALTER TABLE venus_projects DROP COLUMN backfill_failing_since;
ALTER TABLE venus_projects DROP COLUMN failure_retries;
ALTER TABLE venus_projects DROP COLUMN failure_reason;
ALTER TABLE venus_projects DROP COLUMN failure_step;
ALTER TABLE venus_projects DROP COLUMN queued_at;
DELETE FROM job_assets WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM steps WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM rounds WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM plans WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM plan_answers WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM plan_briefs WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'venus');
DELETE FROM jobs WHERE kind = 'venus';
CREATE TABLE jobs_old (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'needs_input', 'done', 'failed', 'cancelled')),
    step TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before TEXT NOT NULL,
    lease_until TEXT,
    heartbeat_at TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    wait_reason TEXT NOT NULL DEFAULT '',
    error_class TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    missing_json TEXT,
    plan_rejections INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    save_started INTEGER NOT NULL DEFAULT 0,
    plan_wanted INTEGER NOT NULL DEFAULT 0,
    plan_wanted_at TEXT,
    plan_epoch INTEGER NOT NULL DEFAULT 0,
    plans INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'generate' CHECK (kind IN ('generate', 'edit', 'recut')),
    source_version_id TEXT,
    draft_id TEXT,
    draft_revision INTEGER,
    UNIQUE (owner_user_id, request_key)
);
INSERT INTO jobs_old(id, owner_user_id, project_id, request_key, settings_json, state, step, attempts, not_before, lease_until,
    heartbeat_at, cancel_requested, wait_reason, error_class, error, missing_json, plan_rejections, created_at, updated_at,
    finished_at, save_started, plan_wanted, plan_wanted_at, plan_epoch, plans, kind, source_version_id, draft_id, draft_revision)
SELECT id, owner_user_id, project_id, request_key, settings_json, state, step, attempts, not_before, lease_until,
    heartbeat_at, cancel_requested, wait_reason, error_class, error, missing_json, plan_rejections, created_at, updated_at,
    finished_at, save_started, plan_wanted, plan_wanted_at, plan_epoch, plans, kind, source_version_id, draft_id, draft_revision
FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_old RENAME TO jobs;
CREATE INDEX jobs_by_state ON jobs(state, not_before);
CREATE INDEX jobs_by_project ON jobs(project_id, created_at);
`},
		// A Venus film's timeline (#852, docs/architecture/venus-generate.md,
		// 决策 4 and 7): the first revision, which arranging writes; and on
		// the project, how many slots arranging filled of how many, whether
		// its clips were few, and how many starred videos it could not take.
		// The cut page's edits add their revisions later.
		{Up: `
CREATE TABLE venus_timelines (
    project_id TEXT PRIMARY KEY REFERENCES venus_projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    timeline_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
ALTER TABLE venus_projects ADD COLUMN filled_slots INTEGER;
ALTER TABLE venus_projects ADD COLUMN total_slots INTEGER;
ALTER TABLE venus_projects ADD COLUMN few_assets INTEGER NOT NULL DEFAULT 0;
ALTER TABLE venus_projects ADD COLUMN starred_left_out INTEGER NOT NULL DEFAULT 0;
`, Down: `
ALTER TABLE venus_projects DROP COLUMN starred_left_out;
ALTER TABLE venus_projects DROP COLUMN few_assets;
ALTER TABLE venus_projects DROP COLUMN total_slots;
ALTER TABLE venus_projects DROP COLUMN filled_slots;
DROP TABLE venus_timelines;
`},
		// How long a Venus project still takes (#852, G8, 决策 7): when it
		// began uploading, and the estimate the sweep last gave and when, with
		// the first and when, which 比预计慢 is judged against.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN upload_started_at TEXT;
ALTER TABLE venus_projects ADD COLUMN estimate_seconds INTEGER;
ALTER TABLE venus_projects ADD COLUMN estimate_at TEXT;
ALTER TABLE venus_projects ADD COLUMN estimate_first INTEGER;
ALTER TABLE venus_projects ADD COLUMN estimate_started_at TEXT;
`, Down: `
ALTER TABLE venus_projects DROP COLUMN estimate_started_at;
ALTER TABLE venus_projects DROP COLUMN estimate_first;
ALTER TABLE venus_projects DROP COLUMN estimate_at;
ALTER TABLE venus_projects DROP COLUMN estimate_seconds;
ALTER TABLE venus_projects DROP COLUMN upload_started_at;
`},
		// {标签} of a Venus film's assistant (#852, G6, M8-1): the noun most
		// often in its descriptions, worked out once when the film is made;
		// '' before.
		{Up: "ALTER TABLE venus_projects ADD COLUMN tag TEXT NOT NULL DEFAULT ''", Down: "ALTER TABLE venus_projects DROP COLUMN tag"},
		// When a failed Venus project's job last went on, tried again (#852,
		// G8): a step it goes on with keeps when it first started, which the
		// estimate must not count from. NULL for one never tried again.
		{Up: "ALTER TABLE venus_projects ADD COLUMN resumed_at TEXT", Down: "ALTER TABLE venus_projects DROP COLUMN resumed_at"},
		// The film page's events (#877, docs/specs/venus.md#埋点): each as
		// the page sent it, in a batch kept once by its request key. Which of
		// the work's exports an export's events are is counted as they are
		// read (EachVenusEvent), as batches arrive out of order. The sample is every member's, so its
		// events are told apart by their member and have no row to hang on;
		// a project's go with it by the trigger, whichever way it is deleted.
		// A release from before forgets them.
		{Up: `
CREATE TABLE venus_events (
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    at TEXT NOT NULL,
    data_json TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, project_id, request_key, position)
);
CREATE INDEX venus_events_by_name ON venus_events(project_id, owner_user_id, name, at);
CREATE TRIGGER venus_events_go_with_their_project AFTER DELETE ON venus_projects BEGIN
    DELETE FROM venus_events WHERE project_id = OLD.id;
END;
`, Down: `
DROP TRIGGER venus_events_go_with_their_project;
DROP TABLE venus_events;
`},
		// The film page's assistant (#887, docs/architecture/venus-assistant.md,
		// 决策 5): a row a sentence, registered as its round starts and kept
		// with its reply, why the model could not be used and the versions it
		// ran with once the round ends; and the latest 赞 or 踩 of a reply. The
		// round's token is kept as its SHA-256 alone. The sample is no row of
		// venus_projects, so a project's sentences go with it by a trigger;
		// owner_user_id lets a member's sentences on the sample go with their
		// account. Going back forgets them.
		{Up: `
CREATE TABLE assistant_messages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    text TEXT NOT NULL,
    slot INTEGER,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    rejections INTEGER NOT NULL DEFAULT 0,
    ended_at TEXT,
    intent TEXT NOT NULL DEFAULT '',
    reply_json TEXT,
    query TEXT NOT NULL DEFAULT '',
    result_count INTEGER,
    error TEXT NOT NULL DEFAULT '',
    unavailable_reason TEXT NOT NULL DEFAULT '',
    versions_json TEXT NOT NULL DEFAULT '{}',
    duration_ms INTEGER,
    created_at TEXT NOT NULL
);
CREATE INDEX assistant_messages_by_project ON assistant_messages(project_id, created_at);
CREATE INDEX assistant_messages_by_owner ON assistant_messages(owner_user_id);
CREATE INDEX assistant_messages_open ON assistant_messages(expires_at) WHERE ended_at IS NULL;
CREATE TABLE assistant_ratings (
    message_id TEXT PRIMARY KEY REFERENCES assistant_messages(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
    reasons_json TEXT NOT NULL DEFAULT '[]',
    text TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
CREATE TRIGGER assistant_messages_go_with_projects AFTER DELETE ON venus_projects BEGIN
    DELETE FROM assistant_messages WHERE project_id = OLD.id;
END;
`, Down: `
DROP TRIGGER assistant_messages_go_with_projects;
DROP TABLE assistant_ratings;
DROP TABLE assistant_messages;
`},
		// A Venus film's export (#886, docs/architecture/venus-cut.md, 决策
		// 6): when it was asked for, which the exports wait in the order of,
		// and when rendering it started; how many of its shots are rendered
		// of how many; why the last one failed, when, and how many failed in
		// a row; and the film the last one made. Going back leaves no
		// project exporting.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN export_requested_at TEXT;
ALTER TABLE venus_projects ADD COLUMN export_started_at TEXT;
ALTER TABLE venus_projects ADD COLUMN export_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE venus_projects ADD COLUMN export_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE venus_projects ADD COLUMN export_failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE venus_projects ADD COLUMN export_failed_at TEXT;
ALTER TABLE venus_projects ADD COLUMN export_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE venus_projects ADD COLUMN exported_at TEXT;
ALTER TABLE venus_projects ADD COLUMN film_size INTEGER;
ALTER TABLE venus_projects ADD COLUMN film_duration REAL;
`, Down: `
UPDATE venus_projects SET state = 'ready' WHERE state = 'exporting';
ALTER TABLE venus_projects DROP COLUMN film_duration;
ALTER TABLE venus_projects DROP COLUMN film_size;
ALTER TABLE venus_projects DROP COLUMN exported_at;
ALTER TABLE venus_projects DROP COLUMN export_failures;
ALTER TABLE venus_projects DROP COLUMN export_failed_at;
ALTER TABLE venus_projects DROP COLUMN export_failure_reason;
ALTER TABLE venus_projects DROP COLUMN export_total;
ALTER TABLE venus_projects DROP COLUMN export_done;
ALTER TABLE venus_projects DROP COLUMN export_started_at;
ALTER TABLE venus_projects DROP COLUMN export_requested_at;
`},
		// Editing a Venus film (#884, docs/architecture/venus-cut.md 9b):
		// the timeline as it was before the last edit, to undo it, and as it
		// was before the last undo, to redo it; one step each (M6-5). The
		// revision column is the timeline's revision: an edit is kept only on
		// the revision it was made on.
		{Up: `
ALTER TABLE venus_timelines ADD COLUMN undo_json TEXT;
ALTER TABLE venus_timelines ADD COLUMN redo_json TEXT;
`, Down: `
ALTER TABLE venus_timelines DROP COLUMN redo_json;
ALTER TABLE venus_timelines DROP COLUMN undo_json;
`},
		// A video added on the film page (M7-4 本机文件, #880): a row of
		// the project's files that is not of the list it was imported with,
		// never selected, so that generating leaves it out. Going back drops
		// those rows: their videos stay in the library and in the grant.
		{Up: `
ALTER TABLE venus_files ADD COLUMN added_on_cut INTEGER NOT NULL DEFAULT 0 CHECK (added_on_cut IN (0, 1));
`, Down: `
DELETE FROM venus_files WHERE added_on_cut;
ALTER TABLE venus_files DROP COLUMN added_on_cut;
`},
		// Venus's preview proxies (#934, docs/architecture/venus-preview-proxy.md,
		// 决策 2): a row a video of a project, however many of its files
		// were given it, so that each is made once. It is not kept with the
		// project's files, which are written whole and would put an old state
		// back. The content it was given as ('' for one given before #852
		// J1), and when; how its proxy stands and why it failed; how often
		// the worker failed it, when it is tried next, when the film page last
		// asked for its project (wanted_at) and for it alone (asked_at, so
		// that the shot watched stays ahead of its project's others), and
		// when an export last took its turn. The videos
		// given before this step wait for theirs. The sample has none: its
		// proxies are installed with it. Going back forgets them; the files
		// on disk go with their project.
		{Up: `
CREATE TABLE venus_proxies (
    project_id TEXT NOT NULL REFERENCES venus_projects(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL,
    object_id TEXT NOT NULL DEFAULT '',
    added_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'failed')),
    reason TEXT NOT NULL DEFAULT '' CHECK (reason IN ('', 'unreadable', 'source_gone', 'worker_failed')),
    tries INTEGER NOT NULL DEFAULT 0,
    due_at TEXT,
    wanted_at TEXT,
    asked_at TEXT,
    yielded_at TEXT,
    PRIMARY KEY (project_id, asset_id)
);
CREATE INDEX venus_proxies_pending ON venus_proxies(added_at) WHERE state = 'pending';
INSERT INTO venus_proxies(project_id, asset_id, object_id, added_at)
    SELECT project_id, asset_id, MAX(object_id), COALESCE(MIN(NULLIF(asset_added_at, '')), '') FROM venus_files WHERE asset_id <> ''
    GROUP BY project_id, asset_id;
`, Down: `
DROP TABLE venus_proxies;
`},
		// The film page's assistant on the member's planning instance (#887
		// 12e): when each part of a round happened, as milliseconds after it
		// was registered (timings_json, kept once it ends: AssistantTimings),
		// and every tool call of a round, with its arguments without the
		// token, what it answered and when it came and went. Phoenix is not
		// used (the user's decision of 12-07); these stand in for it. A
		// sentence's calls go with it. Going back forgets them.
		{Up: `
ALTER TABLE assistant_messages ADD COLUMN timings_json TEXT NOT NULL DEFAULT '{}';
CREATE TABLE assistant_tool_calls (
    message_id TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    arguments_json TEXT NOT NULL,
    status TEXT NOT NULL,
    final INTEGER NOT NULL CHECK (final IN (0, 1)),
    arrived_at TEXT NOT NULL,
    returned_at TEXT NOT NULL,
    PRIMARY KEY (message_id, seq)
);
`, Down: `
DROP TABLE assistant_tool_calls;
ALTER TABLE assistant_messages DROP COLUMN timings_json;
`},
		// The film page's openings (#887 12e, 决策 9): which conversation of
		// the member's planning instance anas-api keeps for an opening the
		// page named (its conversationId, opaque, scoped to the member and the
		// project), and when it was last used, so that one a restart forgot,
		// or one left unused, is removed at the member's next sentence
		// (ADR 0024 decision 10: anas-api reaches the instance only with the
		// member's session). Kept by the member's account, not the project:
		// the conversation is the member's, and goes with the account.
		// Going back forgets them.
		{Up: `
CREATE TABLE assistant_conversations (
    owner_user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    stored_session_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    used_at TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, project_id, conversation_id)
);
CREATE INDEX assistant_conversations_by_owner ON assistant_conversations(owner_user_id, used_at);
`, Down: `
DROP TABLE assistant_conversations;
`},
		// When the page left an opening whose conversation could not be
		// removed then (the member signed out, the instance held it): the
		// member's next sentence removes it, however recently it was used
		// (#945 review). Going back forgets it.
		{Up: `
ALTER TABLE assistant_conversations ADD COLUMN left_at TEXT;
`, Down: `
ALTER TABLE assistant_conversations DROP COLUMN left_at;
`},
		// Every acquisition of the Venus upload slot names a new attempt.
		// A late browser message must never interrupt a resumed attempt.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN upload_attempt INTEGER NOT NULL DEFAULT 0;
`, Down: `
ALTER TABLE venus_projects DROP COLUMN upload_attempt;
`},
		// A file skipped at resume remains in the list, distinct from a
		// file whose metadata the browser could not read.
		{Up: `
ALTER TABLE venus_files ADD COLUMN missing_on_resume INTEGER NOT NULL DEFAULT 0 CHECK (missing_on_resume IN (0, 1));
`, Down: `
ALTER TABLE venus_files DROP COLUMN missing_on_resume;
`},
		// M2-2 first-frame thumbnails go with their files, including a skip,
		// a lapsed import, project deletion and deletion of the account.
		{Up: `
CREATE TABLE venus_file_thumbnails (
    project_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    jpeg BLOB NOT NULL,
    PRIMARY KEY (project_id, file_id),
    FOREIGN KEY (project_id, file_id) REFERENCES venus_files(project_id, id) ON DELETE CASCADE
);
`, Down: `
DROP TABLE venus_file_thumbnails;
`},
		// Workflow telemetry numbers a member's projects even after deletion.
		{Up: `
ALTER TABLE venus_files ADD COLUMN analysis_started_at TEXT NOT NULL DEFAULT '';
CREATE TABLE venus_workflow_counters (
    owner_user_id TEXT PRIMARY KEY,
    creations INTEGER NOT NULL
);
INSERT INTO venus_workflow_counters(owner_user_id, creations)
    SELECT owner_user_id, COUNT(*) FROM venus_projects GROUP BY owner_user_id;
CREATE TABLE venus_import_drafts (
    owner_user_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, draft_id)
);
`, Down: "DROP TABLE venus_import_drafts; DROP TABLE venus_workflow_counters; ALTER TABLE venus_files DROP COLUMN analysis_started_at"},
		// The renderer that made a project's film: an unchanged project's
		// export downloads that film again only when it is the renderer
		// there is now (the user's decision of 12-11). A film made before
		// has none, and renders again. Going back forgets it.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN film_render TEXT NOT NULL DEFAULT '';
`, Down: `
ALTER TABLE venus_projects DROP COLUMN film_render;
`},
		// The projects VideoCut made: reconciling revokes a grant no project
		// holds only when it was one of these, and leaves the photo grants of
		// the montage center from before the rename to its projects, which a
		// release going back still opens. Every project kept so far is one;
		// a project goes from here only with its member.
		{Up: `
CREATE TABLE own_projects (
    owner_user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, id)
) WITHOUT ROWID;
INSERT INTO own_projects(owner_user_id, id)
    SELECT owner_user_id, id FROM projects UNION SELECT owner_user_id, id FROM venus_projects;
`, Down: `
DROP TABLE own_projects;
`},
		// What the model answered of a project's pictures
		// (docs/specs/venus-pick-by-pictures.md): their scores and which of
		// them repeat, each once for the pictures, the prompt and the model
		// its key is of, so that another song, length or style asks neither
		// again. They go with the project. Going back forgets them.
		{Up: `
CREATE TABLE venus_picture_answers (
    project_id TEXT NOT NULL REFERENCES venus_projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    step TEXT NOT NULL CHECK (step IN ('score', 'dedup')),
    model TEXT NOT NULL,
    answer TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, key)
);
`, Down: `
DROP TABLE venus_picture_answers;
`},
		// What a film picked by its pictures tells once made: it is shorter
		// than the length asked for, or has pictures scored below the line.
		// A Venus job has no shots step any more: one on its way, queued or
		// half planned when VideoCut was upgraded, plans again under its new
		// pick key, and the row nothing would take away goes here. Going back
		// makes the job plan both steps again.
		{Up: `
ALTER TABLE venus_projects ADD COLUMN shortened INTEGER NOT NULL DEFAULT 0 CHECK (shortened IN (0, 1));
ALTER TABLE venus_projects ADD COLUMN few_good_pictures INTEGER NOT NULL DEFAULT 0 CHECK (few_good_pictures IN (0, 1));
DELETE FROM steps WHERE name = 'shots' AND job_id IN (SELECT id FROM jobs WHERE kind = 'venus' AND state <> 'done');
`, Down: `
ALTER TABLE venus_projects DROP COLUMN few_good_pictures;
ALTER TABLE venus_projects DROP COLUMN shortened;
`},
		// The suggested tags of a work's footage (docs/specs/
		// venus-candidate-tags.md): which beats show what each tag is of, as
		// the photo library's search found them, and the videos it could not
		// search then. The key is of the catalog and the words they were
		// made from; another makes them again. They go with the project.
		// Going back forgets them.
		{Up: `
CREATE TABLE venus_tags (
    project_id TEXT PRIMARY KEY REFERENCES venus_projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
`, Down: `
DROP TABLE venus_tags;
`},
	},
}
