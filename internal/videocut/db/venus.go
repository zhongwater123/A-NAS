package db

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of Venus's projects (docs/specs/venus.md): a
// project, its list of files and the request keys that made or generated
// it.

// VenusProjectRow is a project as kept. Settings is its settings as JSON.
type VenusProjectRow struct {
	ID, Owner, Name, State, Settings string
	Reported, Created, Updated       time.Time
	// GrantID is the photo grant its videos are reached by, "" before the
	// first arrives.
	GrantID string
	// QueuedAt is when it last became queued, which the queue goes by; nil
	// before it ever was (#852).
	QueuedAt *time.Time
	// Why it failed and how often it was tried again (VideoCutFailure);
	// the server writes them alone, PutVenusProject never does.
	FailureStep, FailureReason string
	FailureRetries             int
	// LastRoundFailure is, while it is failed, why the latest planning
	// round of its latest job stopped short (rounds.failure) for the job's
	// current planning epoch; "" for none. Read, never written.
	LastRoundFailure string
	// LegacyBusyError is the last job's error for projects saved as busy
	// before a planning failure had its own reason.
	LegacyBusyError string
	// The current job step and the current planning epoch's latest round;
	// GeneratingConversation says that round opened its conversation.
	GeneratingStep, GeneratingWait, GeneratingRound string
	GeneratingConversation                          bool
	// BackfillFailingSince is since when the photo library could not be
	// asked for its old videos' content, while generating waits for it (J1).
	BackfillFailingSince *time.Time
	// FilledSlots of TotalSlots are how far arranging is, nil before it
	// starts (决策 7); FewAssets and StarredLeftOut what a film made before
	// it was picked by its pictures tells (决策 4). The server writes them
	// alone.
	FilledSlots, TotalSlots *int
	FewAssets               bool
	StarredLeftOut          int
	// Shortened and FewGoodPictures are what a film picked by its pictures
	// tells too: shorter than the length asked for, or with pictures scored
	// below the line.
	Shortened, FewGoodPictures bool
	// UploadStarted is when it began uploading; Estimate the estimate the
	// sweep last kept, nil for none (G8, 决策 7). The server writes them.
	UploadStarted *time.Time
	UploadAttempt int64
	Estimate      *VenusEstimateRow
	// Tag is {标签}, written when the film is made; "" before (G6).
	Tag string
	// Resumed is when its failed job last went on, tried again; nil for one
	// never tried again (G8).
	Resumed *time.Time
	// The export (#886), which the server writes alone: when it was asked
	// for and when rendering started (nil while it waits its turn); shots
	// rendered of how many; why the last one failed ("" when it did not),
	// when, and how many failed in a row; and the film the last one made,
	// nil before the first.
	ExportRequested, ExportStarted *time.Time
	ExportDone, ExportTotal        int
	ExportFailureReason            string
	ExportFailed                   *time.Time
	ExportFailures                 int
	Exported                       *time.Time
	FilmSize                       *int64
	FilmDuration                   *float64
	// FilmRender names the renderer that made the film ("" before the
	// first, after an edit, and for a film made before it was kept).
	FilmRender string
	// TimelineDuration is how long its timeline plays; nil before generating
	// wrote one.
	TimelineDuration *float64
	// CoverAssetID names the first shot's asset or the first ready import's asset.
	CoverAssetID string
	// CoverAt is the first shot's in point, nil before there is a shot.
	CoverAt *float64
	// CoverFileID names the earliest selected file if it has a thumbnail.
	CoverFileID string
}

// VenusEstimateRow is an estimate as kept: the seconds last given and when,
// and the first and when.
type VenusEstimateRow struct {
	Seconds int
	At      time.Time
	First   int
	Started time.Time
}

// VenusFileRow is a file of a project's list as kept. TakenAt keeps the
// offset the browser told it with; "" when it did not.
type VenusFileRow struct {
	ID                string
	Name              string
	Size              int64
	ModifiedAt        time.Time
	Read, ReadFailed  bool
	Duration          *float64
	Width, Height     *int
	TakenAt           string
	Selected, Starred bool
	AssetID, Analysis string
	// AssetAdded is when the video was given to the project.
	AssetAdded      time.Time
	AnalysisStarted time.Time
	// ObjectID is the content the photo library gave the video, "" for a
	// video given before it was kept (J1: the sweep fills it in).
	ObjectID string
	// Analysed is when its analysis ended, done or skipped; zero before.
	Analysed time.Time
	// AnalysisRetried says a failed analysis was asked for again (J2).
	AnalysisRetried bool
	// AddedOnCut says the video was added on the film page (M7-4, #880),
	// not imported: never selected, nor shown in the list.
	AddedOnCut bool
	// MissingOnResume is a selected file that could not be found on resume.
	MissingOnResume bool
	HasThumbnail    bool
}

// VenusCounts are what the list shows of a project's files.
type VenusCounts struct {
	Files, Read, Selected, Uploaded, Analysed, Skipped int
}

// VenusSummaryRow is a project in the list, with its counts.
type VenusSummaryRow struct {
	VenusProjectRow
	VenusCounts
}

// The first ready file in import order, independent of selection and capture time.
const venusCoverFile = ` FROM venus_files f
	WHERE f.project_id = p.id AND f.read AND NOT f.read_failed AND NOT f.added_on_cut
	ORDER BY f.position LIMIT 1`

const venusProjectColumns = "id, owner_user_id, name, state, settings_json, reported_at, created_at, updated_at, grant_id, queued_at, " +
	"failure_step, failure_reason, failure_retries, backfill_failing_since, filled_slots, total_slots, few_assets, starred_left_out, shortened, few_good_pictures, " +
	"upload_started_at, upload_attempt, estimate_seconds, estimate_at, estimate_first, estimate_started_at, tag, resumed_at, " +
	"export_requested_at, export_started_at, export_done, export_total, export_failure_reason, export_failed_at, export_failures, " +
	"exported_at, film_size, film_duration, film_render, " +
	// How long its timeline plays, once generating wrote one: the film's
	// length before any export and after an edit (VideoCutFilm, #842). The
	// bare id is the project's, as venus_timelines has none.
	"(SELECT json_extract(timeline_json, '$.duration') FROM venus_timelines WHERE project_id = id), " +
	// A legacy file with no browser thumbnail may already have an uploaded
	// asset. Use that same file's first frame as the draft cover fallback.
	"COALESCE((SELECT json_extract(timeline_json, '$.shots[0].assetId') FROM venus_timelines WHERE project_id = id), " +
	"(SELECT f.asset_id" + venusCoverFile + ")), " +
	"(SELECT json_extract(timeline_json, '$.shots[0].from') FROM venus_timelines WHERE project_id = id), " +
	"(SELECT CASE WHEN EXISTS (SELECT 1 FROM venus_file_thumbnails t WHERE t.project_id = f.project_id AND t.file_id = f.id) " +
	"THEN f.id END" + venusCoverFile + "), " +
	// Why the latest round of its latest job stopped short, while it is
	// failed (LastRoundFailure). The queries name the project p.
	"CASE WHEN p.state = 'failed' THEN (SELECT r.failure FROM rounds r JOIN jobs j ON j.id = r.job_id " +
	"WHERE j.id = (SELECT l.id FROM jobs l WHERE l.venus_project_id = p.id ORDER BY l.created_at DESC, l.id DESC LIMIT 1) " +
	"AND r.epoch = j.plan_epoch ORDER BY r.claimed_at DESC, r.id DESC LIMIT 1) END, " +
	"CASE WHEN p.state = 'failed' AND p.failure_step = 'generate' AND p.failure_reason = 'busy' THEN " +
	"(SELECT CASE WHEN j.state = 'failed' THEN j.error END FROM jobs j WHERE j.venus_project_id = p.id " +
	"ORDER BY j.created_at DESC, j.id DESC LIMIT 1) END, " +
	"CASE WHEN p.state = 'generating' THEN (SELECT j.step FROM jobs j WHERE j.venus_project_id = p.id AND j.state IN ('running', 'waiting') " +
	"ORDER BY j.created_at DESC, j.id DESC LIMIT 1) END, " +
	"CASE WHEN p.state = 'generating' THEN (SELECT j.wait_reason FROM jobs j " +
	"WHERE j.venus_project_id = p.id AND j.state IN ('running', 'waiting') ORDER BY j.created_at DESC, j.id DESC LIMIT 1) END, " +
	"CASE WHEN p.state = 'generating' THEN (SELECT r.state || ' ' || r.run_ref FROM rounds r JOIN jobs j ON j.id = r.job_id " +
	"JOIN steps k ON k.job_id = j.id AND k.name = 'pick' AND k.input_key = r.input_key " +
	"WHERE j.id = (SELECT l.id FROM jobs l WHERE l.venus_project_id = p.id AND l.state IN ('running', 'waiting') ORDER BY l.created_at DESC, l.id DESC LIMIT 1) " +
	"AND r.epoch = j.plan_epoch ORDER BY r.claimed_at DESC, r.id DESC LIMIT 1) END"

func scanVenusProject(scan func(...any) error, extra ...any) (VenusProjectRow, error) {
	var row VenusProjectRow
	var reported, created, updated string
	var queued, failing, uploadStarted, estimateAt, estimateStarted, resumed sql.NullString
	var requested, started, failed, exported sql.NullString
	var filled, slots, estimate, estimateFirst, size sql.NullInt64
	var duration, played, coverAt sql.NullFloat64
	var cover, coverFile sql.NullString
	var lastRound, legacyBusyError, generatingStep, generatingWait, generatingRound sql.NullString
	dest := append([]any{&row.ID, &row.Owner, &row.Name, &row.State, &row.Settings, &reported, &created, &updated, &row.GrantID,
		&queued, &row.FailureStep, &row.FailureReason, &row.FailureRetries, &failing, &filled, &slots, &row.FewAssets, &row.StarredLeftOut, &row.Shortened, &row.FewGoodPictures,
		&uploadStarted, &row.UploadAttempt, &estimate, &estimateAt, &estimateFirst, &estimateStarted, &row.Tag, &resumed,
		&requested, &started, &row.ExportDone, &row.ExportTotal, &row.ExportFailureReason, &failed, &row.ExportFailures,
		&exported, &size, &duration, &row.FilmRender, &played, &cover, &coverAt, &coverFile, &lastRound, &legacyBusyError, &generatingStep, &generatingWait, &generatingRound}, extra...)
	if err := scan(dest...); err != nil {
		return VenusProjectRow{}, err
	}
	row.UploadStarted, row.Resumed = timeOrNil(uploadStarted), timeOrNil(resumed)
	row.GeneratingStep, row.GeneratingWait = generatingStep.String, generatingWait.String
	var conversation string
	row.GeneratingRound, conversation, _ = strings.Cut(generatingRound.String, " ")
	row.GeneratingConversation = conversation != ""
	if estimate.Valid && estimateFirst.Valid && estimateAt.Valid && estimateStarted.Valid {
		row.Estimate = &VenusEstimateRow{Seconds: int(estimate.Int64), At: timeOrZero(estimateAt.String), First: int(estimateFirst.Int64),
			Started: timeOrZero(estimateStarted.String)}
	}
	row.ExportRequested, row.ExportStarted, row.ExportFailed, row.Exported = timeOrNil(requested), timeOrNil(started), timeOrNil(failed), timeOrNil(exported)
	if size.Valid {
		row.FilmSize = &size.Int64
	}
	if duration.Valid {
		row.FilmDuration = &duration.Float64
	}
	if played.Valid {
		row.TimelineDuration = &played.Float64
	}
	row.CoverAssetID, row.CoverFileID = cover.String, coverFile.String
	if coverAt.Valid {
		row.CoverAt = &coverAt.Float64
	}
	if filled.Valid && slots.Valid {
		f, s := int(filled.Int64), int(slots.Int64)
		row.FilledSlots, row.TotalSlots = &f, &s
	}
	row.LastRoundFailure = lastRound.String
	row.LegacyBusyError = legacyBusyError.String
	row.Reported, row.Created, row.Updated = timeOrZero(reported), timeOrZero(created), timeOrZero(updated)
	row.QueuedAt, row.BackfillFailingSince = timeOrNil(queued), timeOrNil(failing)
	return row, nil
}

// VenusProject is owner's project id and its files in their order;
// ErrNotFound when owner has none.
func (c *conn) VenusProject(ctx context.Context, owner, id string) (VenusProjectRow, []VenusFileRow, error) {
	row, err := scanVenusProject(queryRow(ctx, c.q, "SELECT "+venusProjectColumns+" FROM venus_projects p WHERE id = ? AND owner_user_id = ?", id, owner).Scan)
	if err != nil {
		return VenusProjectRow{}, nil, err
	}
	files, err := c.venusFiles(ctx, id)
	return row, files, err
}

// VenusProjectByID is project id, whoever's it is, without its files: what
// the server's own work reads; ErrNotFound when there is none.
func (c *conn) VenusProjectByID(ctx context.Context, id string) (VenusProjectRow, error) {
	return scanVenusProject(queryRow(ctx, c.q, "SELECT "+venusProjectColumns+" FROM venus_projects p WHERE id = ?", id).Scan)
}

func (c *conn) venusFiles(ctx context.Context, projectID string) ([]VenusFileRow, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT id, name, size, modified_at, read, read_failed, duration, width, height,
			taken_at, selected, starred, asset_id, analysis, asset_added_at, object_id, analysed_at, analysis_retried, added_on_cut, missing_on_resume, analysis_started_at,
			EXISTS (SELECT 1 FROM venus_file_thumbnails t WHERE t.project_id = f.project_id AND t.file_id = f.id)
			FROM venus_files f WHERE project_id = ? ORDER BY position`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	files := []VenusFileRow{}
	for rows.Next() {
		var file VenusFileRow
		var modified, added, analysed, analysisStarted string
		if err := rows.Scan(&file.ID, &file.Name, &file.Size, &modified, &file.Read, &file.ReadFailed, &file.Duration,
			&file.Width, &file.Height, &file.TakenAt, &file.Selected, &file.Starred, &file.AssetID, &file.Analysis, &added,
			&file.ObjectID, &analysed, &file.AnalysisRetried, &file.AddedOnCut, &file.MissingOnResume, &analysisStarted, &file.HasThumbnail); err != nil {
			return nil, err
		}
		file.AssetAdded, file.Analysed, file.AnalysisStarted = timeOrZero(added), timeOrZero(analysed), timeOrZero(analysisStarted)
		if file.ModifiedAt, err = time.Parse(time.RFC3339Nano, modified); err != nil {
			return nil, err
		}
		files = append(files, file)
	}
	return files, rows.Err()
}

// VenusProjects are owner's projects but those lapsed, the most recently
// changed first, at most limit of them.
func (c *conn) VenusProjects(ctx context.Context, owner string, limit int, lapsed time.Time) ([]VenusSummaryRow, error) {
	// The counts in one pass over owner's files, as countFile counts them.
	rows, err := c.q.QueryContext(ctx, `SELECT `+venusProjectColumns+`, COALESCE(c.files, 0), COALESCE(c.read_count, 0),
			COALESCE(c.selected_count, 0), COALESCE(c.uploaded, 0), COALESCE(c.analysed, 0), COALESCE(c.skipped, 0)
		FROM venus_projects p LEFT JOIN (
			SELECT project_id, COUNT(*) AS files, SUM(read) AS read_count, SUM(selected) AS selected_count,
				SUM(selected AND asset_id <> '') AS uploaded, SUM(selected AND analysis IN ('done', 'skipped')) AS analysed,
				SUM(selected AND analysis = 'skipped') AS skipped
			FROM venus_files WHERE NOT added_on_cut AND project_id IN (SELECT id FROM venus_projects WHERE owner_user_id = ?)
			GROUP BY project_id
		) c ON c.project_id = p.id
		WHERE p.owner_user_id = ? AND `+notLapsedJoin+` ORDER BY p.updated_at DESC, p.id LIMIT ?`,
		owner, owner, sqlitedb.FormatTime(lapsed), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VenusSummaryRow
	for rows.Next() {
		var row VenusSummaryRow
		counts := &row.VenusCounts
		project, err := scanVenusProject(rows.Scan, &counts.Files, &counts.Read, &counts.Selected, &counts.Uploaded, &counts.Analysed, &counts.Skipped)
		if err != nil {
			return nil, err
		}
		row.VenusProjectRow = project
		out = append(out, row)
	}
	return out, rows.Err()
}

// Before the sweep, an expired import is already gone unless a file is
// ready or starred. Keep the same predicate for queries that alias venus_projects p.
const (
	liveImport = `(state <> 'importing' OR reported_at > ? OR EXISTS (
        SELECT 1 FROM venus_files ready WHERE (ready.starred OR (ready.read AND NOT ready.read_failed))
            AND ready.project_id = `
	notLapsed     = liveImport + "venus_projects.id))"
	notLapsedJoin = liveImport + "p.id))"
)

// VenusNames is bounded by MaxVenusProjects. Match numbered suffixes in
// the domain so truncation and counting use the same character units.
func (c *conn) VenusNames(ctx context.Context, owner string, lapsed time.Time) (map[string]bool, error) {
	return set(column[string](ctx, c.q, "SELECT name FROM venus_projects WHERE owner_user_id = ? AND "+notLapsed,
		owner, sqlitedb.FormatTime(lapsed)))
}

// PutVenusProject keeps row and its files, in their order, in place of
// what was kept of it, kept: the files as they were read (nil for a new
// project). Only the files that changed, came or went are written, as one
// file is read, given or chosen at a time.
func (tx *Tx) PutVenusProject(ctx context.Context, row VenusProjectRow, kept, files []VenusFileRow) error {
	var queued any
	if row.QueuedAt != nil {
		queued = sqlitedb.FormatTime(*row.QueuedAt)
	}
	// The failure and the backfill's time are the server's alone to write.
	_, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_projects(id, owner_user_id, name, state, settings_json, reported_at, created_at,
			updated_at, grant_id, queued_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name = excluded.name, state = excluded.state, settings_json = excluded.settings_json,
			reported_at = excluded.reported_at, updated_at = excluded.updated_at, grant_id = excluded.grant_id, queued_at = excluded.queued_at`,
		row.ID, row.Owner, row.Name, row.State, row.Settings, sqlitedb.FormatTime(row.Reported), sqlitedb.FormatTime(row.Created),
		sqlitedb.FormatTime(row.Updated), row.GrantID, queued)
	if err != nil {
		return err
	}
	if err := tx.AddOwnProject(ctx, row.ID, row.Owner); err != nil {
		return err
	}
	type was struct {
		at   int
		file VenusFileRow
	}
	before := make(map[string]was, len(kept))
	for i, file := range kept {
		before[file.ID] = was{i, file}
	}
	now := make(map[string]bool, len(files))
	for _, file := range files {
		now[file.ID] = true
	}
	// Those gone first: one of the same name, size and time may come back.
	for _, file := range kept {
		if !now[file.ID] {
			if _, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_files WHERE project_id = ? AND id = ?", row.ID, file.ID); err != nil {
				return err
			}
		}
	}
	for i, file := range files {
		old, known := before[file.ID]
		if known && old.at == i && reflect.DeepEqual(old.file, file) {
			continue
		}
		_, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_files(project_id, id, position, name, size, modified_at, read, read_failed,
				duration, width, height, taken_at, selected, starred, asset_id, analysis, asset_added_at, object_id, analysed_at, analysis_retried, added_on_cut, missing_on_resume, analysis_started_at)
				VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(project_id, id) DO UPDATE SET position = excluded.position, read = excluded.read,
				read_failed = excluded.read_failed, duration = excluded.duration, width = excluded.width, height = excluded.height,
				taken_at = excluded.taken_at, selected = excluded.selected, starred = excluded.starred, asset_id = excluded.asset_id,
				analysis = excluded.analysis, asset_added_at = excluded.asset_added_at, object_id = excluded.object_id,
				analysed_at = excluded.analysed_at, analysis_retried = excluded.analysis_retried,
				missing_on_resume = excluded.missing_on_resume, analysis_started_at = excluded.analysis_started_at`,
			row.ID, file.ID, i, file.Name, file.Size, sqlitedb.FormatTime(file.ModifiedAt), file.Read, file.ReadFailed,
			file.Duration, file.Width, file.Height, file.TakenAt, file.Selected, file.Starred, file.AssetID, file.Analysis, addedAt(file.AssetAdded),
			file.ObjectID, addedAt(file.Analysed), file.AnalysisRetried, file.AddedOnCut, file.MissingOnResume, addedAt(file.AnalysisStarted))
		if err != nil {
			return err
		}
	}
	return nil
}

// ReportVenus keeps at as owner's project id's last 报到; ErrNotFound
// when owner has no such project, or an import with no ready files last reported
// at lapsed or before: such a one is dropped, and a late 报到 does not
// bring it back.
func (c *conn) ReportVenus(ctx context.Context, owner, id string, at, lapsed, uploadCutoff time.Time) error {
	result, err := c.q.ExecContext(ctx, `UPDATE venus_projects
		SET reported_at = CASE WHEN state = 'uploading' AND reported_at <= ? THEN reported_at ELSE ? END
		WHERE id = ? AND owner_user_id = ? AND `+notLapsed,
		sqlitedb.FormatTime(uploadCutoff), sqlitedb.FormatTime(at), id, owner, sqlitedb.FormatTime(lapsed))
	if err != nil {
		return err
	}
	if changed, err := result.RowsAffected(); err != nil {
		return err
	} else if changed == 0 {
		return ErrNotFound
	}
	return nil
}

// VenusProjectCount is how many projects owner has, but those lapsed.
func (c *conn) VenusProjectCount(ctx context.Context, owner string, lapsed time.Time) (int, error) {
	var count int
	err := queryRow(ctx, c.q, "SELECT COUNT(*) FROM venus_projects WHERE owner_user_id = ? AND "+notLapsed,
		owner, sqlitedb.FormatTime(lapsed)).Scan(&count)
	return count, err
}

// DeleteVenusProject forgets project id, its files and its request keys.
func (tx *Tx) DeleteVenusProject(ctx context.Context, id string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_projects WHERE id = ?", id)
	return err
}

// DeleteOwnerVenusProjects forgets every Venus project of owner.
func (tx *Tx) DeleteOwnerVenusProjects(ctx context.Context, owner string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_projects WHERE owner_user_id = ?", owner)
	return err
}

// HideVenusSample notes that owner deleted the sample, so that their list
// leaves it out; noted already, it stays as it was.
func (c *conn) HideVenusSample(ctx context.Context, owner string, at time.Time) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO venus_hidden_samples(owner_user_id, hidden_at) VALUES(?, ?)
		ON CONFLICT(owner_user_id) DO NOTHING`, owner, sqlitedb.FormatTime(at))
	return err
}

// VenusSampleHidden reports whether owner deleted the sample.
func (c *conn) VenusSampleHidden(ctx context.Context, owner string) (bool, error) {
	var hidden bool
	err := queryRow(ctx, c.q, "SELECT EXISTS (SELECT 1 FROM venus_hidden_samples WHERE owner_user_id = ?)", owner).Scan(&hidden)
	return hidden, err
}

// ForgetVenusSampleHidden forgets that owner deleted the sample: their
// account goes, and the name may be another member's later.
func (tx *Tx) ForgetVenusSampleHidden(ctx context.Context, owner string) error {
	_, err := tx.tx.ExecContext(ctx, "DELETE FROM venus_hidden_samples WHERE owner_user_id = ?", owner)
	return err
}

// VenusUnreported are the projects waiting for a 报到 whose last was at
// cutoff or before, as owner and id: importing ones and pending ones with
// a file not read yet. Uploads have their own deadline.
func (c *conn) VenusUnreported(ctx context.Context, cutoff time.Time) ([][2]string, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT owner_user_id, id FROM venus_projects p
		WHERE state IN ('importing', 'pending') AND reported_at <= ?
			AND (state <> 'pending' OR EXISTS (SELECT 1 FROM venus_files f WHERE f.project_id = p.id AND NOT f.read))
		ORDER BY reported_at`, sqlitedb.FormatTime(cutoff))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][2]string
	for rows.Next() {
		var pair [2]string
		if err := rows.Scan(&pair[0], &pair[1]); err != nil {
			return nil, err
		}
		out = append(out, pair)
	}
	return out, rows.Err()
}

// VenusRequest is what owner's requestKey asked for and the project it
// made or generated; ErrNotFound when the key is new.
func (c *conn) VenusRequest(ctx context.Context, owner, requestKey string) (request, projectID string, err error) {
	err = queryRow(ctx, c.q, "SELECT request, project_id FROM venus_requests WHERE owner_user_id = ? AND request_key = ?", owner, requestKey).
		Scan(&request, &projectID)
	return request, projectID, err
}

// AddVenusRequest keeps owner's requestKey as request, on projectID.
func (tx *Tx) AddVenusRequest(ctx context.Context, owner, requestKey, request, projectID string) error {
	_, err := tx.tx.ExecContext(ctx, "INSERT INTO venus_requests(owner_user_id, request_key, request, project_id) VALUES(?, ?, ?, ?)",
		owner, requestKey, request, projectID)
	return err
}

// addedAt is when a video was given, "" before one was.
func addedAt(at time.Time) string {
	if at.IsZero() {
		return ""
	}
	return sqlitedb.FormatTime(at)
}

// VenusUploading reports whether a different project holds the NAS's upload
// slot. Its owner's identity does not leave the database.
func (c *conn) VenusUploading(ctx context.Context, except string, cutoff time.Time) (bool, error) {
	var found bool
	err := queryRow(ctx, c.q, "SELECT EXISTS(SELECT 1 FROM venus_projects WHERE id <> ? AND state = 'uploading' AND reported_at > ?)",
		except, sqlitedb.FormatTime(cutoff)).Scan(&found)
	return found, err
}

// VenusGenerating reports whether a project other than except is
// generating, whoever's it is: the NAS makes one film at a time, and a
// project whose videos have all arrived waits for it (排队中).
func (c *conn) VenusGenerating(ctx context.Context, except string) (bool, error) {
	var found bool
	err := queryRow(ctx, c.q, "SELECT EXISTS(SELECT 1 FROM venus_projects WHERE id <> ? AND state = 'generating')",
		except).Scan(&found)
	return found, err
}

// StartQueuedVenus is 让位: once no project is generating, the one queued
// longest, whoever's it is, is (轮到; 上一条完成后自动开始): the NAS makes
// one film at a time. Queued projects wait in the order they were queued
// (queued_at; one from before it was kept by when it last changed, which
// the step that added it copied). It says which project it started, ""
// for none: app builds that one's job in the same transaction
// (docs/architecture/venus-generate.md, 决策 1). updatedAt stays: the
// server's progress is not the member's change.
func (tx *Tx) StartQueuedVenus(ctx context.Context) (string, error) {
	var started string
	err := queryRow(ctx, tx.tx, `UPDATE venus_projects SET state = 'generating' WHERE id = (
		SELECT id FROM venus_projects WHERE state = 'queued'
			AND NOT EXISTS (SELECT 1 FROM venus_projects WHERE state = 'generating')
		ORDER BY IFNULL(queued_at, updated_at), id LIMIT 1) RETURNING id`).Scan(&started)
	if errors.Is(err, ErrNotFound) {
		return "", nil
	}
	return started, err
}

// SetVenusGrant records grantID as Venus project id's grant.
func (d *DB) SetVenusGrant(ctx context.Context, id, grantID string) error {
	_, err := d.db.ExecContext(ctx, "UPDATE venus_projects SET grant_id = ? WHERE id = ?", grantID, id)
	return err
}

// VenusAnalysingFile is a video whose analysis the sweep reads (J2): the
// project it was given to, the project's grant and the file.
type VenusAnalysingFile struct {
	ProjectID, GrantID, FileID, AssetID string
	// ObjectID is "" for a video given before it was kept (J1).
	ObjectID string
	// Retried says its failed analysis was asked for again already.
	Retried bool
	Started time.Time
	// AddedOnCut says it was added on the film page (M7-4, #880): no job
	// waits on it.
	AddedOnCut bool
}

// VenusAnalysing are the videos, given to projects uploading, interrupted,
// queued or generating, or added on the film page of one made (M7-4, #880),
// whose analysis has not ended, project by project.
func (c *conn) VenusAnalysing(ctx context.Context) ([]VenusAnalysingFile, error) {
	return c.VenusProjectAnalysing(ctx, "")
}

// VenusProjectAnalysing narrows running analysis to projectID when supplied.
func (c *conn) VenusProjectAnalysing(ctx context.Context, projectID string) ([]VenusAnalysingFile, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT p.id, p.grant_id, f.id, f.asset_id, f.object_id, f.analysis_retried, f.added_on_cut, COALESCE(NULLIF(f.analysis_started_at, ''), f.asset_added_at)
		FROM venus_files f JOIN venus_projects p ON p.id = f.project_id
		WHERE (p.state IN ('uploading', 'upload_interrupted', 'queued', 'generating')
				OR f.added_on_cut AND p.state IN ('ready', 'exporting', 'exported')) AND p.grant_id <> ''
			AND f.analysis = 'running' AND f.asset_id <> '' AND (? = '' OR p.id = ?)
		ORDER BY p.id, f.position`, projectID, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VenusAnalysingFile
	for rows.Next() {
		var file VenusAnalysingFile
		var started string
		if err := rows.Scan(&file.ProjectID, &file.GrantID, &file.FileID, &file.AssetID, &file.ObjectID, &file.Retried, &file.AddedOnCut, &started); err != nil {
			return nil, err
		}
		file.Started = timeOrZero(started)
		out = append(out, file)
	}
	return out, rows.Err()
}

// EndVenusAnalysis ends the analysis of projectID's file fileID as analysis,
// done or skipped, at at, while it runs: one that ended meanwhile stays as
// it ended. The project's updatedAt stays: the server's progress is not the
// member's change.
func (tx *Tx) EndVenusAnalysis(ctx context.Context, projectID, fileID, analysis string, started, at time.Time) (bool, error) {
	result, err := tx.tx.ExecContext(ctx, `UPDATE venus_files SET analysis = ?, analysed_at = ? WHERE project_id = ? AND id = ? AND analysis = 'running'
        AND COALESCE(NULLIF(analysis_started_at, ''), asset_added_at) = ?`,
		analysis, sqlitedb.FormatTime(at), projectID, fileID, addedAt(started))
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	return count > 0, err
}

// MarkVenusAnalysisRetried notes that the failed analysis of projectID's file
// fileID was asked for again.
func (c *conn) MarkVenusAnalysisRetried(ctx context.Context, projectID, fileID string) error {
	_, err := c.q.ExecContext(ctx, "UPDATE venus_files SET analysis_retried = 1 WHERE project_id = ? AND id = ?", projectID, fileID)
	return err
}

// VenusImportedAfterGenerating are the projects, as owner and id, that
// asked to generate with an imported song and have no film yet: uploading,
// interrupted, queued, generating or failed. Whether the song is usable
// is the analysis's to say, read with the project.
func (c *conn) VenusImportedAfterGenerating(ctx context.Context) ([][2]string, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT owner_user_id, id FROM venus_projects
		WHERE state IN ('uploading', 'upload_interrupted', 'queued', 'generating', 'failed')
			AND json_extract(settings_json, '$.song.source') = 'imported'
		ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][2]string
	for rows.Next() {
		var pair [2]string
		if err := rows.Scan(&pair[0], &pair[1]); err != nil {
			return nil, err
		}
		out = append(out, pair)
	}
	return out, rows.Err()
}
