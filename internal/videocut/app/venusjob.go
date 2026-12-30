package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Venus generates by a job (docs/architecture/venus-generate.md, 决策 1): a
// durable job of its own kind, built in the same transaction that makes a
// project generating, and ended by the project ready or failed in the same
// transaction that ends the job. A Venus job never stops for the member:
// what the first release asked the member for either skips a video or fails
// the project with a reason the page names (M5-3), and a
// failed project tried again goes on with the same job.

// KindVenus is a Venus project's job (#852).
const KindVenus = "venus"

// Why a Venus project failed (VideoCutFailure): the step it goes back to,
// and the reasons the page names (M5-3).
const (
	VenusStepAnalysis = "analysis"
	VenusStepGenerate = "generate"

	VenusBusy         = "busy"
	VenusCorruptFile  = "corrupt_file"
	VenusTooFewAssets = "too_few_assets"
	VenusServiceDown  = "service_down"
	VenusPlanFailed   = "planning_failed"
)

// venusWaitLimit is how long, all waits added up, a Venus job waits for
// VNAS before its project fails as service_down (U1; docs/specs/venus-cut.md,
// M5-3). venusBackfillLimit is how long the sweep goes on asking the photo
// library for old videos' content while it cannot be reached (J1, the user's
// 2026-12-05 decision: the same rule).
const (
	venusWaitLimit     = 15 * time.Minute
	venusBackfillLimit = 15 * time.Minute
)

// venusFailure ends a Venus job, failing its project as step and reason.
type venusFailure struct {
	step, reason         string
	analysisMeasurements map[string]*photoAnalysisMetrics
	err                  error
}

func (f *venusFailure) Error() string {
	return fmt.Sprintf("venus project fails (%s, %s): %v", f.step, f.reason, f.err)
}

func (f *venusFailure) Unwrap() error { return f.err }

func failVenusAs(step, reason string, format string, args ...any) *venusFailure {
	return &venusFailure{step: step, reason: reason, err: fmt.Errorf(format, args...)}
}

// errVenusUnfinished: a Venus job's steps all returned without one ending
// it. Its last step ends it (arrange); until then it is a fault, tried again
// and failed as busy.
var errVenusUnfinished = errors.New("the Venus job's steps ended without its film's timeline")

// venusJobFor gives generating project projectID its job, in tx: none when
// it has one not ended; its failed one, back in the queue, when it was tried
// again; else a new one, of the project's selected videos as they are kept
// now. A video given before its content was kept (J1) holds the job back
// until the sweep filled its content in or skipped it: the same sweep then
// builds the job (buildMissedVenusJobs). The caller wakes the runner once
// tx is committed.
func (s *Store) venusJobFor(ctx context.Context, tx *db.Tx, projectID string) error {
	jobID, state, err := tx.LatestVenusJob(ctx, projectID)
	switch {
	case errors.Is(err, db.ErrNotFound):
	case err != nil:
		return err
	case state == JobFailed:
		// Tried again: the same job goes on, the steps done with the same
		// input not done again, its planning counted from none (决策 6). The
		// prepare page discards a failed job if generation inputs change.
		if err := s.planByOpenStyle(ctx, tx, projectID, jobID); err != nil {
			return err
		}
		if _, err := tx.ReopenVenusJob(ctx, jobID, s.now()); err != nil {
			return err
		}
		// A step it goes on with keeps when it first started (RestartStep):
		// the estimate counts it from now (G8, review round 1 M1).
		if err := tx.SetVenusResumed(ctx, projectID, s.now()); err != nil {
			return err
		}
		row, err := tx.VenusProjectByID(ctx, projectID)
		if err != nil {
			return err
		}
		if err := s.recordGenerationStart(ctx, tx, row, true); err != nil {
			return err
		}
		return s.newPlanEpoch(ctx, tx, jobID, "tried again")
	case state != JobDone && state != JobCancelled:
		return nil
	}
	row, err := tx.VenusProjectByID(ctx, projectID)
	if err != nil {
		return err
	}
	if row.State != string(domain.VenusGenerating) {
		return nil
	}
	files, err := tx.VenusSnapshot(ctx, projectID)
	if err != nil {
		return err
	}
	if len(files) == 0 {
		// Nothing was given to it: the generation attempt fails before a job is queued.
		if err := s.recordGenerationStart(ctx, tx, row, false); err != nil {
			return err
		}
		return s.failVenus(ctx, tx, projectID, "", VenusStepGenerate, VenusTooFewAssets, nil)
	}
	for _, file := range files {
		if file.ObjectID == "" && file.Analysis != venusAnalysisSkipped {
			return nil
		}
	}
	kept, err := venusSettingsOf(row)
	if err != nil {
		return err
	}
	settings := domain.VenusPlanning(kept.VenusSettings)
	settings.ProjectName = row.Name
	venus := &domain.VenusJobSettings{Aspect: kept.Aspect, Length: kept.Length}
	for _, file := range files {
		if file.Starred {
			venus.Starred = append(venus.Starred, file.AssetID)
		}
	}
	settings.Venus = venus
	jobID, err = s.queueJob(ctx, tx, settings, db.NewJob{Owner: row.Owner, VenusProjectID: projectID, RequestKey: newID("venus"),
		Kind: KindVenus, Plans: 1})
	if err != nil {
		return err
	}
	// Two files may have been given one video (the photo library keeps one of
	// the same content): the job takes it once.
	taken := map[string]bool{}
	for _, file := range files {
		if taken[file.AssetID] {
			continue
		}
		taken[file.AssetID] = true
		if err := tx.AddJobAsset(ctx, jobID, file.AssetID, file.ObjectID); err != nil {
			return err
		}
	}
	return s.recordGenerationStart(ctx, tx, row, false)
}

// venusSettingsOf are row's settings as they are kept.
func venusSettingsOf(row db.VenusProjectRow) (venusSettingsKept, error) {
	var kept venusSettingsKept
	if err := json.Unmarshal([]byte(row.Settings), &kept); err != nil {
		return kept, fmt.Errorf("project %s settings: %w", row.ID, err)
	}
	return kept, nil
}

// planByOpenStyle has failed jobID, about to go on, plan as a job of its
// project made now would: it may be from before its style was closed
// (docs/decisions/2026-12-30-venus-styles-not-open.md). A job whose style
// asks the same is left as it is, and so are its steps' keys. A job not
// failed keeps what it started with.
func (s *Store) planByOpenStyle(ctx context.Context, tx *db.Tx, projectID, jobID string) error {
	row, err := tx.VenusProjectByID(ctx, projectID)
	if err != nil {
		return err
	}
	kept, err := venusSettingsOf(row)
	if err != nil {
		return err
	}
	settings, err := jobSettings(ctx, tx, jobID)
	if err != nil {
		return err
	}
	now := domain.VenusPlanning(kept.VenusSettings)
	if settings.Ask == now.Ask && settings.Chronological == now.Chronological {
		return nil
	}
	settings.Ask, settings.Chronological = now.Ask, now.Chronological
	encoded, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	return tx.SetVenusJobSettings(ctx, jobID, string(encoded))
}

// startQueuedVenus is 让位 with the job of the project it starts, built in
// the same transaction: every place that leaves a project's place calls it,
// never tx.StartQueuedVenus alone (决策 1).
func (s *Store) startQueuedVenus(ctx context.Context, tx *db.Tx) error {
	started, err := tx.StartQueuedVenus(ctx)
	if err != nil || started == "" {
		return err
	}
	return s.venusJobFor(ctx, tx, started)
}

// failVenus fails generating project projectID as step and reason, in tx,
// and leaves its place to the project queued longest. jobID is the job that
// failed it, "" for none: from the third failure on its last error is logged
// with the project (PRD M5-3, 并记日志).
func (s *Store) failVenus(ctx context.Context, tx *db.Tx, projectID, jobID, step, reason string, measured map[string]*photoAnalysisMetrics) error {
	retries, failed, err := tx.FailVenus(ctx, projectID, step, reason)
	if err != nil {
		return err
	}
	if failed {
		row, err := tx.VenusProjectByID(ctx, projectID)
		if err != nil {
			return err
		}
		if step == VenusStepAnalysis {
			run := &jobRun{}
			run.id, run.owner, run.venusProjectID, run.analysisMeasurements = jobID, row.Owner, row.ID, measured
			if err := s.recordVenusAnalysisSummary(ctx, tx, run, false); err != nil {
				return err
			}
		}
		fields := workflowFields{"step": step, "reason": reason, "retries": retries}
		if row.TotalSlots != nil {
			fields["slots"] = *row.TotalSlots
		}
		if err := s.recordGenerationEnd(ctx, tx, row, "generate.fail", fields); err != nil {
			return err
		}
		attrs := []any{"project", projectID, "step", step, "reason", reason, "retries", retries}
		if jobID != "" {
			message, err := tx.JobError(ctx, jobID)
			if err != nil && !errors.Is(err, db.ErrNotFound) {
				return err
			}
			attrs = append(attrs, "job", jobID, "error", message)
		}
		if retries >= 2 {
			s.logger.WarnContext(ctx, "a Venus project failed again after two retries or more", attrs...)
		} else {
			s.logger.InfoContext(ctx, "a Venus project failed", attrs...)
		}
	}
	return s.startQueuedVenus(ctx, tx)
}

// venusEnding is how a Venus job's run ends, for settleJob: the job's state
// and wait, and the failure its project takes when it fails.
type venusEnding struct {
	state, reason, class, message string
	attempts                      int
	next                          time.Time
	finished                      bool
	failStep, failReason          string
}

// settleVenus works out how a Venus job's run that stopped with err ends
// (决策 1, 不停下等成员), keeping how long it waited for VNAS and for the
// photo library. attempts are its attempts before this run.
func (s *Store) settleVenus(ctx context.Context, tx *db.Tx, jobID string, err error, attempts int, now time.Time) (venusEnding, error) {
	end := venusEnding{state: JobQueued, attempts: attempts, next: now}
	vnas, photos, readErr := tx.VenusWaits(ctx, jobID)
	if readErr != nil {
		return end, readErr
	}
	// waitedOut opens w at now if it is not open, and says whether its
	// waits add up to venusWaitLimit.
	waitedOut := func(w *db.VenusWait) bool {
		if w.Since == nil {
			w.Since = &now
		}
		return time.Duration((w.Waited+now.Sub(*w.Since).Seconds())*float64(time.Second)) >= venusWaitLimit
	}
	var waitingFor *db.VenusWait
	var wait *stepWait
	var needs *stepNeeds
	var failed *venusFailure
	var bad *domain.StepFailed
	var unreachable *photosUnreachable
	switch {
	case errors.As(err, &failed):
		end.failStep, end.failReason = failed.step, failed.reason
	case errors.As(err, &wait) && wait.reason == WaitVNAS && wait.detail != DetailPlanning:
		// No planning grant, an old one, VNAS not taking the round or not
		// reached: it waits, and these waits add up (U1). A round being
		// planned is not waiting for VNAS.
		waitingFor = &vnas
		if waitedOut(&vnas) {
			end.failStep, end.failReason = VenusStepGenerate, VenusServiceDown
			break
		}
		end.state, end.reason, end.message, end.next = JobWaiting, wait.reason, wait.detail, now.Add(wait.delay)
	case errors.As(err, &wait) && wait.reason == WaitPhotos, errors.As(err, &unreachable):
		// The photo library not reached, or not serving the member now: it
		// waits, and these waits add up as VNAS's do (the user's 2026-12-05
		// decision, round 1 S1).
		waitingFor = &photos
		if waitedOut(&photos) {
			end.failStep, end.failReason = VenusStepGenerate, VenusServiceDown
			break
		}
		end.state, end.reason, end.message, end.next = JobWaiting, WaitPhotos, err.Error(), now.Add(waitPoll)
	case errors.As(err, &wait):
		end.state, end.reason, end.message, end.next = JobWaiting, wait.reason, wait.detail, now.Add(wait.delay)
	case errors.As(err, &needs):
		end.failStep, end.failReason = venusNeedsFailure(needs.reason)
	case errors.Is(err, domain.ErrPlanRefused):
		// DeepSeek refused VNAS's key: nothing the job waits for mends it,
		// and the page says an administrator must (#952 P0-9).
		end.failStep, end.failReason = VenusStepGenerate, VenusServiceDown
	case errors.Is(err, domain.ErrPlanFailed):
		end.failStep, end.failReason = VenusStepGenerate, VenusPlanFailed
	case errors.As(err, &bad):
		// A fault trying again cannot mend.
		end.failStep, end.failReason = VenusStepGenerate, VenusBusy
	default:
		// A fault: tried again, and after the last attempt the project fails
		// as busy.
		end.class = "retryable"
		end.attempts++
		if end.attempts >= jobMaxAttempts {
			end.failStep, end.failReason = VenusStepGenerate, VenusBusy
		} else {
			end.next = now.Add(jobRetryDelay * time.Duration(end.attempts))
		}
	}
	if end.state != JobWaiting {
		end.message = err.Error()
	}
	if end.failReason != "" {
		end.state, end.reason, end.finished = JobFailed, end.failReason, true
		if end.class == "" {
			end.class = "invalid"
		}
		waitingFor = nil
	}
	// A wait not going on now ends, its time added up.
	for _, w := range []*db.VenusWait{&vnas, &photos} {
		if w != waitingFor && w.Since != nil {
			w.Waited += now.Sub(*w.Since).Seconds()
			w.Since = nil
		}
	}
	return end, tx.SetVenusWaits(ctx, jobID, vnas, photos)
}

// closeVenusWaits ends the waits jobID has open at now, their time added up:
// the job runs again, and only the time between two runs is waiting.
func (s *Store) closeVenusWaits(ctx context.Context, tx *db.Tx, jobID string, now time.Time) error {
	vnas, photos, err := tx.VenusWaits(ctx, jobID)
	if err != nil || vnas.Since == nil && photos.Since == nil {
		return err
	}
	for _, w := range []*db.VenusWait{&vnas, &photos} {
		if w.Since != nil {
			w.Waited += max(now.Sub(*w.Since).Seconds(), 0)
			w.Since = nil
		}
	}
	return tx.SetVenusWaits(ctx, jobID, vnas, photos)
}

// photosUnreachable: the photo library could not be asked about a Venus
// job's videos. The job waits and asks again; these waits add up to
// venusWaitLimit before the project fails as service_down.
type photosUnreachable struct{ err error }

func (p *photosUnreachable) Error() string { return p.err.Error() }
func (p *photosUnreachable) Unwrap() error { return p.err }

// venusPhotosError is what a Venus step makes of an error asking the photo
// library about ids: what the first release makes of it (jobGrantError),
// with the library not reached a wait rather than a fault.
func venusPhotosError(err error, ids []string) error {
	err = jobGrantError(err, ids)
	var wait *stepWait
	var needs *stepNeeds
	var bad *domain.StepFailed
	if err == nil || errors.As(err, &wait) || errors.As(err, &needs) || errors.As(err, &bad) {
		return err
	}
	return &photosUnreachable{err: err}
}

// venusNeedsFailure is the failure of what the first release asked the
// member for and a Venus job does not stop for. The Venus steps skip the
// videos gone or not analysed themselves; these are what is left.
func venusNeedsFailure(reason string) (step, failure string) {
	switch reason {
	case NeedNoFootage, NeedMissing:
		return VenusStepGenerate, VenusTooFewAssets
	case NeedAnalysis, NeedTooLong:
		return VenusStepAnalysis, VenusCorruptFile
	case NeedModel, NeedStorageFull, NeedMusic:
		return VenusStepGenerate, VenusServiceDown
	}
	// What VNAS handed back was not known or not usable: planned again on
	// its own until the rounds run out.
	return VenusStepGenerate, VenusBusy
}

// RetryVenus is 重试 (POST .../retry, 决策 6): owner's failed project goes
// back to generating, or queued while another is, and its job goes on from
// where it stopped. Failed in the analysis, the videos skipped are analysed
// again. A retry is the member's own
// change, so it changes updatedAt and counts as a 报到.
func (s *Store) RetryVenus(ctx context.Context, owner, id string) (domain.VenusProject, error) {
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusProject{}, err
	}
	if err := project.in(domain.VenusFailed); err != nil {
		return domain.VenusProject{}, err
	}
	if project.missingStar() {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	restarted := s.now()
	reanalysing, err := s.requestVenusReanalysis(ctx, project)
	if err != nil {
		return domain.VenusProject{}, err
	}
	answer, err := s.changeVenusThen(ctx, owner, id, true, func(tx *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusFailed); err != nil {
			return err
		}
		if project.missingStar() {
			return domain.ErrInvalid
		}
		project.markReanalysing(reanalysing, restarted)
		busy, err := tx.VenusGenerating(ctx, id)
		if err != nil {
			return err
		}
		project.row.State = string(domain.VenusGenerating)
		if busy {
			now := s.now()
			project.row.State, project.row.QueuedAt = string(domain.VenusQueued), &now
		}
		return nil
	}, func(tx *db.Tx, project *venusProject) error {
		if err := resetVenusGeneration(ctx, tx, project, true); err != nil {
			return err
		}
		if project.state() != domain.VenusGenerating {
			return nil
		}
		return s.venusJobFor(ctx, tx, id)
	})
	if err == nil {
		s.syncMarkers(ctx)
		s.wakeJobs()
	}
	return answer, err
}

// Revisit only selected failures after an analysis failure. Ask the photo
// service before the write transaction, as for the ordinary retry.
func (s *Store) requestVenusReanalysis(ctx context.Context, project *venusProject) ([]string, error) {
	ids := project.unanalysedRetryAssets()
	if len(ids) > 0 {
		if err := s.analyzeAssets(ctx, project.row.GrantID, ids, true); err != nil {
			return nil, domain.GrantError(err)
		}
	}
	return ids, nil
}

func (p *venusProject) unanalysedRetryAssets() []string {
	if p.row.FailureStep != VenusStepAnalysis {
		return nil
	}
	var ids []string
	for _, file := range p.files {
		if file.Selected && file.AssetID != "" && file.ObjectID != "" && file.Analysis == venusAnalysisSkipped &&
			!slices.Contains(ids, file.AssetID) {
			ids = append(ids, file.AssetID)
		}
	}
	slices.Sort(ids)
	return ids
}

func (p *venusProject) markReanalysing(ids []string, restarted time.Time) {
	if p.row.FailureStep != VenusStepAnalysis {
		return
	}
	for i := range p.files {
		file := &p.files[i]
		if file.Selected && file.Analysis == venusAnalysisSkipped && slices.Contains(ids, file.AssetID) {
			file.Analysis, file.Analysed, file.AnalysisRetried, file.AnalysisStarted = venusAnalysisRunning, time.Time{}, false, restarted
		}
	}
}

// PrepareVenus reopens a failed or interrupted project without removing files. The
// failed job stays available for the same inputs until another start.
func (s *Store) PrepareVenus(ctx context.Context, owner, id string) (domain.VenusProject, error) {
	return s.changeVenus(ctx, owner, id, true, func(_ *db.Tx, project *venusProject) error {
		if project.state() == domain.VenusUploadInterrupted {
			project.row.State = string(domain.VenusPending)
			return nil
		}
		if project.state() == domain.VenusPending && (project.recovery != "" || project.row.UploadAttempt > 0) {
			return errVenusUnchanged
		}
		if err := project.in(domain.VenusFailed); err != nil {
			return err
		}
		project.recovery = project.generationInputs()
		project.row.State = string(domain.VenusPending)
		return nil
	})
}

// generationInputs identifies the selected files and user settings. Status
// and metadata from song or file analysis may change without a user edit.
func (p *venusProject) generationInputs() string {
	settings := p.settings
	source, song := "", ""
	if settings.Song != nil {
		source, song = settings.Song.Source, settings.Song.ID
	}
	parts := []string{source, song, p.before, settings.Aspect, settings.AspectMode, string(settings.Length), settings.LengthMode,
		settings.Style, settings.StyleText}
	for _, file := range p.files {
		if file.Selected && file.Read && !file.ReadFailed {
			parts = append(parts, file.ID, fmt.Sprint(file.Starred))
		}
	}
	return digest(parts...)
}

func resetVenusGeneration(ctx context.Context, tx *db.Tx, project *venusProject, retried bool) error {
	if err := tx.ResetVenusGeneration(ctx, project.row.ID, retried); err != nil {
		return err
	}
	if retried {
		project.row.FailureRetries++
	} else {
		project.row.FailureRetries = 0
	}
	project.row.FailureStep, project.row.FailureReason = "", ""
	project.row.FilledSlots, project.row.TotalSlots, project.row.Estimate = nil, nil, nil
	return nil
}

// buildMissedVenusJobs builds the job of every project generating without
// one (决策 1, 补建漏掉的任务): one from before jobs were built, or one whose
// old videos' content the sweep filled in (J1).
func (s *Store) buildMissedVenusJobs(ctx context.Context) error {
	ids, err := s.db.VenusGeneratingWithoutJob(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, id := range ids {
		if err := s.db.Update(ctx, func(tx *db.Tx) error { return s.venusJobFor(ctx, tx, id) }); err != nil {
			errs = append(errs, fmt.Errorf("project %s: %w", id, err))
		}
	}
	if len(ids) > 0 {
		s.wakeJobs()
	}
	return errors.Join(errs...)
}

// backfillVenusObjects asks the photo library, outside any transaction, for
// the content of the videos given before it was kept (J1), project by
// project, and keeps it in one short write each: a video the library says is
// gone or in its trash is skipped. While the library cannot be asked, a
// generating project waiting for it fails as service_down after
// venusBackfillLimit, leaving its place; any other only asks again at the
// next sweep.
func (s *Store) backfillVenusObjects(ctx context.Context) error {
	files, err := s.db.VenusObjectless(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for start := 0; start < len(files); {
		end := start + 1
		for end < len(files) && files[end].ProjectID == files[start].ProjectID {
			end++
		}
		if err := s.backfillProject(ctx, files[start:end]); err != nil {
			errs = append(errs, fmt.Errorf("project %s: %w", files[start].ProjectID, err))
		}
		start = end
	}
	return errors.Join(errs...)
}

func (s *Store) backfillProject(ctx context.Context, files []db.VenusObjectless) error {
	projectID := files[0].ProjectID
	ids := make([]string, len(files))
	for i, file := range files {
		ids[i] = file.AssetID
	}
	about, _, lookErr := s.assetStates(ctx, files[0].GrantID, ids)
	if lookErr != nil {
		if files[0].State != string(domain.VenusGenerating) {
			return lookErr
		}
		err := s.db.Update(ctx, func(tx *db.Tx) error {
			row, err := tx.VenusProjectByID(ctx, projectID)
			if err != nil || row.State != string(domain.VenusGenerating) {
				return err
			}
			if row.BackfillFailingSince == nil {
				return tx.NoteVenusBackfillFailing(ctx, projectID, s.now())
			}
			if s.now().Sub(*row.BackfillFailingSince) < venusBackfillLimit {
				return nil
			}
			return s.failVenus(ctx, tx, projectID, "", VenusStepGenerate, VenusServiceDown, nil)
		})
		s.wakeJobs()
		return errors.Join(lookErr, err)
	}
	for _, file := range files {
		asset, ok := about[file.AssetID]
		var err error
		if ok && asset.Available && asset.ObjectID != "" {
			err = s.db.SetVenusObject(ctx, projectID, file.FileID, asset.ObjectID)
		} else {
			err = s.recordSkippedVenusFile(ctx, projectID, file.FileID)
		}
		if err != nil {
			return err
		}
	}
	return s.db.ClearVenusBackfillFailing(ctx, projectID)
}
