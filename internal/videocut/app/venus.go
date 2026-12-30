package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Venus's projects (docs/specs/venus.md, docs/architecture/venus-start-prepare.md):
// a list of the files the browser read, kept until the member asks to
// generate; then their videos, uploaded to the photo library, and one film.
// The state machine is here: the page reads the state and never works it
// out itself.

// 报到 (docs/specs/venus.md#网页报到): uploads have a shorter deadline
// than local imports. Leave more than a minute for throttled tabs.
const (
	VenusSweepInterval = 30 * time.Second
	VenusReportTimeout = 2 * time.Minute
	VenusUploadTimeout = 75 * time.Second
	// VenusUploadStall is how long a live upload may remain at the same offset.
	VenusUploadStall = 5 * time.Minute
)

// VenusSampleID is the sample every member has, read only and last in the
// list until they delete it: deleting it takes it out of their list alone.
const VenusSampleID = "sample"

const (
	venusUploadNone   = "none"
	venusUploadDone   = "done"
	venusAnalysisNone = "none"
)

// VenusSelection is one file's 勾选 or 星标, as PATCH .../selection
// changes them; nil leaves it.
type VenusSelection struct {
	FileID   string `json:"fileId"`
	Selected *bool  `json:"selected,omitempty"`
	Starred  *bool  `json:"starred,omitempty"`
}

// venusSample is the sample's record: 示例 · 0:30 (docs/specs/venus.md#示例作品).
// Its film and timeline are served from their own operations.
func venusSample() domain.VenusProject {
	at := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	return domain.VenusProject{
		ID: VenusSampleID, Name: "示例", Sample: true, State: domain.VenusReady, Created: at, Updated: at,
		Film:     &domain.VenusFilm{Duration: 30},
		Settings: domain.DefaultVenusSettings(),
		Files:    []domain.VenusFile{},
	}
}

// venusProject is a project being read or changed: its row, with its
// settings read, and its files.
type venusProject struct {
	previousState       domain.VenusState
	settingsChangedFrom *domain.VenusSettings
	row                 db.VenusProjectRow
	settings            domain.VenusSettings
	files               []db.VenusFileRow
	// kept is the files as they were read, so that keeping the project
	// writes only those that changed; nil for a new project.
	kept []db.VenusFileRow
	// now is when it was read: what its estimate counts down to (G8).
	now time.Time
	// imported is the structure of its imported song, once analysed.
	imported *videocutcompute.Structure
	// cut is the one of its song's lengths its film is cut to: the length
	// asked for, or a shorter one that lasts the same; "" while there are
	// none (settleLength).
	cut domain.VenusLength
	// before is the catalog's song chosen before the song was imported,
	// "" while the song is not imported (replaceUnusable).
	before string
	// recovery is the input fingerprint when a failed work returned to prepare.
	recovery string
	// naming is the member's time zone while its name waits for its videos'
	// days (nameByDays), "" once named for good.
	naming string
	// exportQueued says its export waits for another project's to render
	// (#886, 排队中); read is when it was read, which the export's estimate
	// counts from.
	exportQueued bool
	read         time.Time
}

// venusSettingsKept are the settings as kept: the contract's, and the song
// before, which the page is not told.
type venusSettingsKept struct {
	domain.VenusSettings
	Before   string `json:"before,omitempty"`
	Recovery string `json:"recovery,omitempty"`
	Naming   string `json:"naming,omitempty"`
}

func (p *venusProject) state() domain.VenusState { return domain.VenusState(p.row.State) }

func (p *venusProject) in(states ...domain.VenusState) error {
	for _, state := range states {
		if p.state() == state {
			return nil
		}
	}
	return domain.ErrProjectState
}

// made reports whether its film is made: from then on the film keeps the
// music, and the length, it was made with.
func (p *venusProject) made() bool {
	return p.in(domain.VenusReady, domain.VenusExporting, domain.VenusExported) == nil
}

// allRead reports whether every file of the list is read, or failed to be.
func (p *venusProject) allRead() bool {
	for _, file := range p.files {
		if !file.Read {
			return false
		}
	}
	return true
}

func (p *venusProject) file(id string) (*db.VenusFileRow, error) {
	for i := range p.files {
		if p.files[i].ID == id {
			return &p.files[i], nil
		}
	}
	return nil, domain.ErrNotFound
}

// answer is the project as the contract has it.
func (p *venusProject) answer() domain.VenusProject {
	files := make([]domain.VenusFile, 0, len(p.files))
	counts := db.VenusCounts{}
	for _, file := range p.files {
		// The list is the one imported: videos added on the film page are
		// the project's videos (VenusProjectAssets), not its files.
		if file.AddedOnCut {
			continue
		}
		counts.Files++
		files = append(files, venusFile(file))
		countFile(&counts, file)
	}
	answer := domain.VenusProject{VenusSummary: venusSummary(p.row, counts, p.now), Settings: p.answerSettings(), Files: files}
	if answer.State == domain.VenusUploading || answer.State == domain.VenusUploadInterrupted {
		answer.UploadAttempt = p.row.UploadAttempt
	}
	// {标签}, once the film is made (G6).
	if state := answer.State; state == domain.VenusReady || state == domain.VenusExporting || state == domain.VenusExported {
		answer.Tag = p.row.Tag
	}
	answer.ExportProgress, answer.ExportFailure = p.exportProgress(), p.exportFailure()
	return answer
}

// answerWithUploadSlot adds the current device-wide upload status to a
// project response without exposing other projects or their owners.
func (p *venusProject) answerWithUploadSlot(ctx context.Context, q venusQueryer) (domain.VenusProject, error) {
	answer := p.answer()
	// Report occupancy independently of the currently selected files, for
	// which the browser may already have an optimistic selection edit.
	if answer.State == domain.VenusPending || answer.State == domain.VenusUploadInterrupted {
		var err error
		answer.UploadBlocked, err = q.VenusUploading(ctx, p.row.ID, p.now.Add(-VenusUploadTimeout))
		if err != nil {
			return domain.VenusProject{}, err
		}
	}
	return answer, nil
}

// exportProgress is how far its export is, while it exports (#886, M9-2):
// by the shots rendered, held at 99 until the film is made of them and
// checked; queued, at 0, while another project's renders. The estimate is
// the time the shots rendered took, spread over those left; there is none
// before the first is rendered.
func (p *venusProject) exportProgress() *domain.VenusExportProgress {
	row := p.row
	if p.state() != domain.VenusExporting {
		return nil
	}
	progress := &domain.VenusExportProgress{Queued: p.exportQueued && row.ExportStarted == nil}
	if row.ExportStarted == nil || row.ExportTotal <= 0 {
		return progress
	}
	done := min(max(row.ExportDone, 0), row.ExportTotal)
	progress.Percent = min(done*100/row.ExportTotal, 99)
	if done > 0 && done < row.ExportTotal {
		took := max(p.read.Sub(*row.ExportStarted), 0)
		left := int(math.Ceil(took.Seconds() * float64(row.ExportTotal-done) / float64(done)))
		progress.RemainingSeconds = &left
	}
	return progress
}

// exportFailure is why its last export failed, while it is not exporting
// again (#886, M9-4).
func (p *venusProject) exportFailure() *domain.VenusExportFailure {
	row := p.row
	if p.state() == domain.VenusExporting || row.ExportFailureReason == "" || row.ExportFailed == nil {
		return nil
	}
	return &domain.VenusExportFailure{Reason: row.ExportFailureReason, Retries: max(row.ExportFailures-1, 0), At: *row.ExportFailed}
}

func countFile(counts *db.VenusCounts, file db.VenusFileRow) {
	if file.Read {
		counts.Read++
	}
	if !file.Selected {
		return
	}
	counts.Selected++
	if file.AssetID != "" {
		counts.Uploaded++
	}
	switch file.Analysis {
	case "done":
		counts.Analysed++
	case "skipped":
		counts.Analysed++
		counts.Skipped++
	}
}

func venusSummary(row db.VenusProjectRow, counts db.VenusCounts, now time.Time) domain.VenusSummary {
	summary := domain.VenusSummary{
		ID: row.ID, Name: row.Name, State: domain.VenusState(row.State), Created: row.Created, Updated: row.Updated,
		FileCount: counts.Files, FilesRead: counts.Read,
		Progress: domain.VenusProgress{Files: counts.Selected, Uploaded: counts.Uploaded, Analysed: counts.Analysed, Skipped: counts.Skipped},
	}
	if venusUploadExpired(row, now) {
		summary.State = domain.VenusUploadInterrupted
	}
	// How far arranging is, once it started (#852, 决策 7).
	if summary.State == domain.VenusGenerating {
		switch {
		case row.GeneratingRound == RoundStarted && row.GeneratingStep == StepOutline &&
			(row.GeneratingWait == "" || row.GeneratingWait == WaitVNAS):
			// A round scores and compares the pictures before it opens the
			// conversation the film is planned in.
			summary.Progress.Stage = "picking"
			if row.GeneratingConversation {
				summary.Progress.Stage = "planning"
			}
		case row.GeneratingStep == StepVenusPictures && row.GeneratingWait == "":
			summary.Progress.Stage = "picking"
		case row.GeneratingWait == WaitVNAS:
			summary.Progress.Stage = "waiting_vnas"
		case row.GeneratingStep == StepArrange && row.GeneratingWait == "":
			summary.Progress.Stage = "arranging"
		}
	}
	if summary.Progress.Stage == "arranging" && row.FilledSlots != nil && row.TotalSlots != nil && *row.TotalSlots > 0 {
		percent := min(*row.FilledSlots*100 / *row.TotalSlots, 100)
		summary.Progress.Percent = &percent
	}
	// How long it still takes, as the sweep last worked it out, counted down
	// since; and whether it is 比预计慢 (G8, 决策 7). None while queued.
	if (summary.State == domain.VenusUploading || summary.State == domain.VenusGenerating) && row.Estimate != nil && !now.IsZero() {
		remaining, slow := domain.VenusShownEstimate(domain.VenusKeptEstimate(*row.Estimate), now)
		summary.Progress.RemainingSeconds, summary.Progress.Slow = &remaining, slow
	}
	// What the film tells once made (#852, 决策 4).
	if summary.State == domain.VenusReady || summary.State == domain.VenusExporting || summary.State == domain.VenusExported {
		summary.Progress.FewAssets, summary.Progress.StarredLeftOut = row.FewAssets, row.StarredLeftOut
		summary.Progress.Shortened, summary.Progress.FewGoodPictures = row.Shortened, row.FewGoodPictures
	}
	// Why it failed, while it is failed (#852).
	if summary.State == domain.VenusFailed && row.FailureReason != "" {
		summary.Failure = &domain.VenusFailure{Step: row.FailureStep, Reason: row.FailureReason, Retries: row.FailureRetries}
		if row.FailureReason == VenusBusy && strings.HasPrefix(row.LegacyBusyError, planFailurePrefix) {
			summary.Failure.Reason = VenusPlanFailed
		}
		// Failed as service_down because DeepSeek refused VNAS's key: the
		// page says an administrator mends it (#952 P0-9).
		if row.FailureReason == VenusServiceDown && row.LastRoundFailure == failureKeyRefused {
			summary.Failure.Cause = domain.VenusCauseKeyRefused
		}
	}
	// The film the last export made, to download (#886, M9-1); before the
	// first export, and once an edit made that one no longer the timeline's,
	// the film as made, its length alone (VideoCutFilm, #842): the start
	// page's card says how long it is.
	switch made := summary.State == domain.VenusReady || summary.State == domain.VenusExporting || summary.State == domain.VenusExported; {
	case row.Exported != nil && row.FilmDuration != nil:
		summary.Film = &domain.VenusFilm{Duration: *row.FilmDuration, ExportedAt: row.Exported, Size: row.FilmSize}
	case made && row.TimelineDuration != nil:
		summary.Film = &domain.VenusFilm{Duration: *row.TimelineDuration}
	}
	summary.CoverAssetID, summary.CoverAt = row.CoverAssetID, row.CoverAt
	// Before the first timeline shot exists, use the draft thumbnail or the
	// first ready import's uploaded asset at zero seconds.
	if row.CoverAt == nil {
		summary.CoverFileID = row.CoverFileID
		if row.CoverAssetID != "" {
			at := 0.0
			summary.CoverAt = &at
		}
	}
	return summary
}

func venusFile(file db.VenusFileRow) domain.VenusFile {
	out := domain.VenusFile{
		ID: file.ID, Name: file.Name, Size: file.Size, ModifiedAt: file.ModifiedAt, Read: file.Read, ReadFailed: file.ReadFailed,
		Duration: file.Duration, Width: file.Width, Height: file.Height,
		TakenAt: file.TakenAt, Selected: file.Selected, Starred: file.Starred, Upload: venusUploadNone, AssetID: file.AssetID,
		Analysis: file.Analysis, MissingOnResume: file.MissingOnResume, HasThumbnail: file.HasThumbnail,
	}
	if file.AssetID != "" {
		out.Upload = venusUploadDone
		if domain.NASAssetID.MatchString(file.AssetID) {
			out.NASAssetID = file.AssetID
		}
	}
	return out
}

// VenusProjects are owner's projects, the most recently changed first,
// then the sample unless they deleted it.
func (s *Store) VenusProjects(ctx context.Context, owner string) ([]domain.VenusSummary, error) {
	// Lapsed ones are left out before the limit, as they are not counted
	// against it (CreateVenusProject).
	rows, err := s.db.VenusProjects(ctx, owner, domain.MaxVenusProjects, s.reportCutoff())
	if err != nil {
		return nil, err
	}
	hidden, err := s.db.VenusSampleHidden(ctx, owner)
	if err != nil {
		return nil, err
	}
	out := make([]domain.VenusSummary, 0, len(rows)+1)
	for _, row := range rows {
		out = append(out, venusSummary(row.VenusProjectRow, row.VenusCounts, s.now()))
	}
	if hidden {
		return out, nil
	}
	return append(out, venusSample().VenusSummary), nil
}

// VenusProject is owner's project id, or the sample, also once they
// deleted it: deleting it only takes it out of their list, and a page
// still open on it, or its link, goes on reading it.
func (s *Store) VenusProject(ctx context.Context, owner, id string) (domain.VenusProject, error) {
	if id == VenusSampleID {
		return venusSample(), nil
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusProject{}, err
	}
	return project.answerWithUploadSlot(ctx, s.db)
}

// A read or starred file keeps the draft recoverable. Match db.notLapsed
// between the last report and the next sweep.
func (p *venusProject) hasRecoverableImport() bool {
	return slices.ContainsFunc(p.files, func(f db.VenusFileRow) bool { return f.Starred || f.Read && !f.ReadFailed })
}

// liveVenus is readVenus of a project not lapsed: a lapsed one is
// ErrNotFound, to every request on it, until the sweep deletes it.
func (s *Store) liveVenus(ctx context.Context, q venusQueryer, owner, id string) (*venusProject, error) {
	project, err := s.readVenus(ctx, q, owner, id)
	if err != nil {
		return nil, err
	}
	if project.state() == domain.VenusImporting && !project.row.Reported.After(s.reportCutoff()) && !project.hasRecoverableImport() {
		return nil, domain.ErrNotFound
	}
	return project, nil
}

// reportCutoff is when a project's last 报到 must have come after not to be
// due: VenusReportTimeout ago.
func (s *Store) reportCutoff() time.Time { return s.now().Add(-VenusReportTimeout) }

func venusUploadExpired(row db.VenusProjectRow, now time.Time) bool {
	return row.State == string(domain.VenusUploading) && !row.Reported.After(now.Add(-VenusUploadTimeout))
}

// venusQueryer is the database or a transaction in it.
type venusQueryer interface {
	VenusProject(ctx context.Context, owner, id string) (db.VenusProjectRow, []db.VenusFileRow, error)
	Song(ctx context.Context, id string) (db.SongRow, error)
	VenusExportRendering(ctx context.Context, except string) (bool, error)
	VenusUploading(ctx context.Context, except string, cutoff time.Time) (bool, error)
}

func (s *Store) readVenus(ctx context.Context, q venusQueryer, owner, id string) (*venusProject, error) {
	row, files, err := q.VenusProject(ctx, owner, id)
	if errors.Is(err, db.ErrNotFound) {
		return nil, domain.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	now := s.now()
	project := &venusProject{row: row, files: files, kept: slices.Clone(files), now: now, read: now, previousState: domain.VenusState(row.State)}
	// Waiting its turn, its export is queued while another one renders.
	if project.state() == domain.VenusExporting && row.ExportStarted == nil {
		if project.exportQueued, err = q.VenusExportRendering(ctx, id); err != nil {
			return nil, err
		}
	}
	kept, err := venusSettingsOf(row)
	if err != nil {
		return nil, err
	}
	project.settings, project.before, project.recovery, project.naming = kept.VenusSettings, kept.Before, kept.Recovery, kept.Naming
	// An imported song is read as its analysis stands now, a song of the
	// catalog as the catalog installed now has it.
	if err := s.importedSong(ctx, q, project); err != nil {
		return nil, err
	}
	s.catalogSong(project)
	s.settleLength(project)
	return project, nil
}

// songStructure is the structure of the project's song, once it can be cut
// to: the catalog's, or an imported one's as its analysis found it.
func (s *Store) songStructure(project *venusProject) (videocutcompute.Structure, bool) {
	song := project.settings.Song
	if song == nil || song.Status != domain.VenusSongReady {
		return videocutcompute.Structure{}, false
	}
	if song.Source == domain.VenusSongBuiltin {
		found, ok := s.catalog.Song(song.ID)
		return found.Structure, ok
	}
	if project.imported == nil {
		return videocutcompute.Structure{}, false
	}
	return *project.imported, true
}

// settleLength brings the film's length up to the project's song and videos
// (docs/specs/venus-pick-by-pictures.md, 方案 2). While the member prepares
// it, an automatic length is the one recommended for the videos chosen; one
// asked for before there were three takes it once. From uploading on the
// length is the snapshot's. The lengths the song has, and the seconds of
// this one, follow the song until the film is made, and there are none
// while it is analysed. A film made lasts as long as its timeline plays.
func (s *Store) settleLength(project *venusProject) {
	settings := &project.settings
	if settings.LengthMode == "" {
		settings.LengthMode = domain.VenusLengthAuto
	}
	settings.Lengths, project.cut = nil, ""
	if project.made() {
		if project.row.TimelineDuration != nil {
			played := *project.row.TimelineDuration
			settings.FilmDuration = &played
		}
		return
	}
	recommended := project.recommendedLength()
	preparing := project.in(domain.VenusImporting, domain.VenusPending) == nil
	if settings.Length == "" || preparing && settings.LengthMode == domain.VenusLengthAuto {
		settings.Length = recommended
	}
	if s.catalog == nil && settings.Song != nil && settings.Song.Source == domain.VenusSongBuiltin {
		// A catalog that failed to load says nothing of its songs.
		return
	}
	settings.FilmDuration = nil
	structure, ok := s.songStructure(project)
	if !ok {
		return
	}
	lengths := domain.VenusLengths(structure)
	chosen, ok := domain.VenusLengthFor(lengths, settings.Length)
	if !ok {
		return
	}
	seconds := chosen.Seconds()
	settings.FilmDuration, project.cut = &seconds, chosen.Length
	best, _ := domain.VenusLengthFor(lengths, recommended)
	for _, length := range lengths {
		settings.Lengths = append(settings.Lengths, domain.VenusLengthOption{Length: length.Length, Seconds: length.Seconds(),
			Recommended: length.Length == best.Length})
	}
}

// recommendedLength is the length for the videos chosen, as far as they are
// read.
func (p *venusProject) recommendedLength() domain.VenusLength { return venusRecommendedLength(p.files) }

func venusRecommendedLength(files []db.VenusFileRow) domain.VenusLength {
	clips, seconds := 0, 0.0
	for _, file := range files {
		if !file.Selected || !file.Read || file.ReadFailed {
			continue
		}
		clips++
		if file.Duration != nil {
			seconds += *file.Duration
		}
	}
	return domain.VenusRecommendedLength(clips, seconds)
}

// answerSettings are the settings as the page reads them: the length is the
// one of the song's lengths the film is cut to. The one asked for is kept,
// so that a song that has it takes it again.
func (p *venusProject) answerSettings() domain.VenusSettings {
	settings := p.settings
	if p.cut != "" {
		settings.Length = p.cut
	}
	return settings
}

// errVenusUnchanged is what a change answers that leaves the project as it
// is, as a repeated request: nothing is kept.
var errVenusUnchanged = errors.New("the project stays as it is")

// errVenusDropped is what a change answers that deleted the project: there
// is nothing left to keep.
var errVenusDropped = errors.New("the project is deleted")

// changeVenus changes owner's project id in one transaction, under the
// member's lock: change works on what is kept and the project is kept as
// it leaves it, with its name worked out again while it is not fixed.
// reported says the request counts as a 报到.
func (s *Store) changeVenus(ctx context.Context, owner, id string, reported bool, change func(*db.Tx, *venusProject) error) (domain.VenusProject, error) {
	return s.changeVenusThen(ctx, owner, id, reported, change, nil)
}

// changeVenusThen is changeVenus with then, when not nil, run in the same
// transaction once the project is kept: what reads the project's files
// from the database, as building its job does, reads them as change left
// them (docs/architecture/venus-generate.md, 决策 1, 注意先后).
func (s *Store) changeVenusThen(ctx context.Context, owner, id string, reported bool, change, then func(*db.Tx, *venusProject) error) (domain.VenusProject, error) {
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, err
	}
	defer unlock()
	return s.changeVenusLocked(ctx, owner, id, reported, change, then)
}

// changeVenusLocked lets a caller authorize external resources while holding
// the member lock but before taking a SQLite writer.
func (s *Store) changeVenusLocked(ctx context.Context, owner, id string, reported bool, change, then func(*db.Tx, *venusProject) error) (domain.VenusProject, error) {
	var answer domain.VenusProject
	dropped := false
	err := s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.liveVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		changeErr := change(tx, project)
		if errors.Is(changeErr, errVenusUnchanged) {
			answer, err = project.answerWithUploadSlot(ctx, tx)
			return err
		} else if errors.Is(changeErr, errVenusDropped) {
			dropped = true
			return nil
		} else if changeErr != nil {
			return changeErr
		}
		now := s.now()
		project.row.Updated = now
		if reported {
			project.row.Reported = now
		}
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		if then != nil {
			if err := then(tx, project); err != nil {
				return err
			}
		}
		answer, err = project.answerWithUploadSlot(ctx, tx)
		return err
	})
	if err == nil && dropped {
		return domain.VenusProject{}, errVenusDropped
	}
	return answer, err
}

// keepVenus preserves the assigned name, once nameByDays gave it. Legacy
// automatic aspect projects still follow selection until the member chooses
// an aspect, and so does an automatic length (settleLength).
func (s *Store) keepVenus(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if state := project.state(); state == domain.VenusImporting || state == domain.VenusPending {
		var sides [][2]int
		for _, file := range project.files {
			if !file.Selected || !file.Read || file.ReadFailed {
				continue
			}
			if file.Width != nil && file.Height != nil {
				sides = append(sides, [2]int{*file.Width, *file.Height})
			}
		}
		// While automatic, the aspect follows the selection (M4-2); with no
		// sides to go by it is landscape, not the aspect chosen before.
		if project.settings.AspectMode == domain.VenusAspectAuto {
			project.settings.Aspect = domain.VenusAspect(sides)
		}
	}
	if err := s.nameByDays(ctx, tx, project); err != nil {
		return err
	}
	s.settleLength(project)
	keeping := project.settings
	keeping.Lengths = nil
	settings, err := json.Marshal(venusSettingsKept{VenusSettings: keeping, Before: project.before, Recovery: project.recovery, Naming: project.naming})
	if err != nil {
		return err
	}
	project.row.Settings = string(settings)
	if err := tx.PutVenusProject(ctx, project.row, project.kept, project.files); err != nil {
		return err
	}
	project.kept = slices.Clone(project.files)
	if project.settingsChangedFrom != nil {
		if err := s.recordSettingsChanges(ctx, tx, project, *project.settingsChangedFrom); err != nil {
			return err
		}
	}
	return s.recordVenusUploadChange(ctx, tx, project, project.previousState)
}

// nameByDays names project by the days its videos were shot, once: when the
// list it was made of is read, which for local files is after it was made.
// Without a day to go by it keeps 新的旅行 N. A folder's name and the member's
// own are never replaced, nor is any name when files come or go later.
func (s *Store) nameByDays(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if project.naming == "" || project.state() == domain.VenusImporting {
		return nil
	}
	zone := venusZone(project.naming)
	project.naming = ""
	var takenAt []string
	for _, file := range project.files {
		if file.Read && !file.ReadFailed && file.TakenAt != "" {
			takenAt = append(takenAt, file.TakenAt)
		}
	}
	name := domain.VenusShotName(takenAt, zone, s.now())
	if name == "" {
		return nil
	}
	names, err := tx.VenusNames(ctx, project.row.Owner, s.reportCutoff())
	if err != nil {
		return err
	}
	project.row.Name = domain.VenusName(name, names)
	return nil
}

// venusZone is the browser's time zone, or this device's when the page did
// not tell one known here.
func venusZone(name string) *time.Location {
	if zone, err := time.LoadLocation(name); name != "" && err == nil {
		return zone
	}
	return time.Local
}

// venusRequest is what a create asks for, by its files as the browser
// tells them: the same key with other files is another request.
func venusRequest(files []domain.VenusLocalFile, folder string) string {
	digest := sha256.New()
	if folder != "" {
		_, _ = fmt.Fprintf(digest, "folder %q\n", folder)
	}
	for _, file := range files {
		if file.NASAssetID != "" {
			_, _ = fmt.Fprintf(digest, "nas %q\n", file.NASAssetID)
		}
		_, _ = fmt.Fprintf(digest, "%q %d %d\n", file.Name, file.Size, file.ModifiedAt.UnixNano())
	}
	return "create:" + hex.EncodeToString(digest.Sum(nil))
}

// venusRequests are the request keys kept, in the database or a transaction.
type venusRequests interface {
	VenusRequest(ctx context.Context, owner, requestKey string) (request, projectID string, err error)
}

// requestMade is the project owner's requestKey made or changed when it
// asked for request before, "" when the key is new; a key used for another
// request is ErrConflict.
func requestMade(ctx context.Context, q venusRequests, owner, requestKey, request string) (string, error) {
	made, projectID, err := q.VenusRequest(ctx, owner, requestKey)
	switch {
	case errors.Is(err, db.ErrNotFound):
		return "", nil
	case err != nil:
		return "", err
	case made != request:
		return "", domain.ErrConflict
	}
	return projectID, nil
}

// checkVenusFiles checks the files a request tells: a file too large is
// file_too_large, which the page tells apart from one that is not valid.
func checkVenusFiles(files []domain.VenusLocalFile) error {
	if len(files) == 0 {
		return domain.ErrInvalid
	}
	tooLarge := false
	for _, file := range files {
		switch err := file.Check(); {
		case errors.Is(err, domain.ErrFileTooLarge):
			tooLarge = true
		case err != nil:
			return err
		}
	}
	if tooLarge {
		return domain.ErrFileTooLarge
	}
	return nil
}

// CreateVenusProject makes owner's project of files (M2-2): importing while
// a file is not read, pending once all are. The same requestKey again
// answers the project it made, and created false. A member with
// MaxVenusProjects already is ErrTooManyProjects.
func (s *Store) CreateVenusProject(ctx context.Context, owner, requestKey string, files []domain.VenusLocalFile) (domain.VenusProject, bool, error) {
	return s.CreateVenusProjectWithImport(ctx, owner, requestKey, "", "", files)
}

// CreateVenusProjectWithImport also associates browser events already kept for a draft.
func (s *Store) CreateVenusProjectWithImport(ctx context.Context, owner, requestKey, importDraftID, folderName string, files []domain.VenusLocalFile) (domain.VenusProject, bool, error) {
	return s.CreateVenusWithSources(ctx, owner, "", requestKey, importDraftID, folderName, "", files)
}

// CreateVenusWithSources grants selected NAS references with the current
// session. Like a local draft it starts no analysis until GenerateVenus.
// Without a folder's name it is named by its videos' days (nameByDays), in
// the member's timeZone.
func (s *Store) CreateVenusWithSources(ctx context.Context, owner, session, requestKey, importDraftID, folderName, timeZone string, files []domain.VenusLocalFile) (domain.VenusProject, bool, error) {
	if !printable(requestKey, MaxRequestKey) || importDraftID != "" && !venusImportDraftID.MatchString(importDraftID) {
		return domain.VenusProject{}, false, domain.ErrInvalid
	}
	if err := checkVenusFiles(files); err != nil {
		return domain.VenusProject{}, false, err
	}
	if folderName != "" && (!validText(folderName, domain.MaxVenusFileName) || strings.ContainsAny(folderName, "/\\\r\n") || strings.TrimSpace(folderName) == "") {
		return domain.VenusProject{}, false, domain.ErrInvalid
	}
	request := venusRequest(files, folderName)
	if importDraftID != "" {
		request += ":" + importDraftID
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, false, err
	}
	defer unlock()
	var answer domain.VenusProject
	created := false
	projectID := newID("project")
	var refs nasReferences
	if hasNAS(files) {
		made, err := requestMade(ctx, s.db, owner, requestKey, request)
		if err != nil {
			return domain.VenusProject{}, false, err
		}
		if made == "" {
			// The grant is registered before the project is kept. Recorded as
			// VideoCut's own first, one left without its project is revoked
			// (reconcile).
			if err := s.db.Update(ctx, func(tx *db.Tx) error { return tx.AddOwnProject(ctx, projectID, owner) }); err != nil {
				return domain.VenusProject{}, false, err
			}
			refs, err = s.grantNAS(ctx, owner, session, projectID, files)
			if err != nil {
				return domain.VenusProject{}, false, err
			}
		}
	}
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		if made, err := requestMade(ctx, tx, owner, requestKey, request); err != nil {
			return err
		} else if made != "" {
			// One lapsed since is gone, as to every request on it.
			project, err := s.liveVenus(ctx, tx, owner, made)
			if err != nil {
				return err
			}
			answer, err = project.answerWithUploadSlot(ctx, tx)
			return err
		}
		if importDraftID != "" {
			attached, err := tx.VenusImportProject(ctx, owner, importDraftID)
			if err != nil {
				return err
			}
			if attached != "" {
				return domain.ErrConflict
			}
		}
		// A member keeps at most MaxVenusProjects; past that, the page asks
		// them to delete some (2026-12-02 user decision).
		count, err := tx.VenusProjectCount(ctx, owner, s.reportCutoff())
		if err != nil {
			return err
		}
		if count >= domain.MaxVenusProjects {
			return domain.ErrTooManyProjects
		}
		names, err := tx.VenusNames(ctx, owner, s.reportCutoff())
		if err != nil {
			return err
		}
		now := s.now()
		project := &venusProject{
			row:      db.VenusProjectRow{ID: projectID, Owner: owner, Name: domain.VenusName(strings.TrimSpace(folderName), names), State: string(domain.VenusImporting), Reported: now, Created: now, Updated: now},
			settings: s.newVenusSettings(),
			files:    []db.VenusFileRow{},
		}
		if folderName == "" {
			project.naming = venusZone(timeZone).String()
		}
		if err := project.putSources(files, refs, s.now()); err != nil {
			return err
		}
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		if err := tx.AddVenusRequest(ctx, owner, requestKey, request, project.row.ID); err != nil {
			return err
		}
		if importDraftID != "" {
			if err := tx.AttachVenusImport(ctx, owner, importDraftID, project.row.ID); err != nil {
				return err
			}
		}
		if err := s.recordVenusCreation(ctx, tx, project.row); err != nil {
			return err
		}
		answer, err = project.answerWithUploadSlot(ctx, tx)
		created = true
		return err
	})
	return answer, created, err
}

// AddVenusFiles adds files to owner's project id, or what the browser read
// of files already in it (继续选择, 添加素材 and each file as it is read).
func (s *Store) AddVenusFiles(ctx context.Context, owner, id string, files []domain.VenusLocalFile) (domain.VenusProject, error) {
	return s.AddVenusSources(ctx, owner, "", id, files)
}

// AddVenusSources extends the same grant, even when local videos were
// selected first. No session or filesystem path enters the draft.
func (s *Store) AddVenusSources(ctx context.Context, owner, session, id string, files []domain.VenusLocalFile) (domain.VenusProject, error) {
	if err := checkVenusFiles(files); err != nil {
		return domain.VenusProject{}, err
	}
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, err
	}
	defer unlock()
	var refs nasReferences
	if hasNAS(files) {
		project, err := s.liveVenus(ctx, s.db, owner, id)
		if err != nil {
			return domain.VenusProject{}, err
		}
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return domain.VenusProject{}, err
		}
		if err := project.put(files); err != nil {
			return domain.VenusProject{}, err
		}
		refs, err = s.grantNAS(ctx, owner, session, id, files)
		if err != nil {
			return domain.VenusProject{}, err
		}
	}
	return s.changeVenusLocked(ctx, owner, id, true, func(_ *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		return project.putSources(files, refs, s.now())
	}, nil)
}

// put takes files into the list, all or none. A file already in it is told
// again as the browser read it: one whose reading failed is read, and
// loses its 勾选 but retains any required star; read again, it stays unselected until the page
// selects it. One read already stays read when told again unread, as
// 继续选择 may. A new file is selected unless its reading failed. An
// importing project is pending once every file is read; a pending one stays
// pending, generating waiting for the new files instead.
func (p *venusProject) put(files []domain.VenusLocalFile) error {
	for _, local := range files {
		read := local.Read || local.ReadFailed
		var known *db.VenusFileRow
		for i := range p.files {
			if local.Same(p.files[i].Name, p.files[i].Size, p.files[i].ModifiedAt) {
				known = &p.files[i]
				break
			}
		}
		if known == nil {
			if len(p.files) >= domain.MaxVenusFiles {
				return domain.ErrTooManyFiles
			}
			p.files = append(p.files, db.VenusFileRow{ID: newID("file"), Name: local.Name, Size: local.Size,
				ModifiedAt: local.ModifiedAt.UTC(), Selected: !local.ReadFailed, Analysis: venusAnalysisNone})
			known = &p.files[len(p.files)-1]
		} else if (known.AssetID != "" && local.NASAssetID != "" && known.AssetID != local.NASAssetID) || (domain.NASAssetID.MatchString(known.AssetID) && local.NASAssetID == "") {
			return domain.ErrConflict
		} else if known.Read && !read {
			continue
		}
		if (known.MissingOnResume || (known.ReadFailed && local.NASAssetID != "")) && read {
			known.MissingOnResume, known.Selected = false, !local.ReadFailed
		}
		known.Read, known.ReadFailed = read, local.ReadFailed
		known.Duration, known.Width, known.Height, known.TakenAt = local.Duration, local.Width, local.Height, local.TakenAt
		if local.ReadFailed {
			known.Selected = false
		}
	}
	p.settle()
	return nil
}

// settle makes an importing project whose files are all read pending.
func (p *venusProject) settle() {
	if p.state() == domain.VenusImporting && p.allRead() {
		p.row.State = string(domain.VenusPending)
	}
}

// CancelVenusImport acts on the batch the member saw, not on the whole
// project. Another window may have completed a read, added new files or
// started generation before the member confirmed.
func (s *Store) CancelVenusImport(ctx context.Context, owner, id string, fileIDs []string) (domain.VenusProject, bool, error) {
	if len(fileIDs) == 0 || len(fileIDs) > domain.MaxVenusFiles {
		return domain.VenusProject{}, false, domain.ErrInvalid
	}
	requested := make(map[string]bool, len(fileIDs))
	for _, fileID := range fileIDs {
		if fileID == "" || requested[fileID] {
			return domain.VenusProject{}, false, domain.ErrInvalid
		}
		requested[fileID] = true
	}
	return s.trimVenusImport(ctx, owner, id, func(tx *db.Tx, project *venusProject) error {
		before := len(project.files)
		project.dropFiles(func(f db.VenusFileRow) bool {
			return requested[f.ID] && !f.Starred && (!f.Read || f.ReadFailed)
		})
		if len(project.files) == before {
			return errVenusUnchanged
		}
		return dropIfEmpty(ctx, tx, project)
	})
}

// RemoveVenusFile takes a file out of owner's project id (跳过). Ignoring
// the last read failure frees its slot but keeps the draft for 添加素材.
// Otherwise removing the last file follows the usual deletion rule.
func (s *Store) RemoveVenusFile(ctx context.Context, owner, id, fileID string) (domain.VenusProject, bool, error) {
	return s.removeVenusFiles(ctx, owner, id, fileID, false)
}

// IgnoreVenusReadFailures removes the failed imports together. The file the
// member saw must still be failed; a retry in another tab may have fixed it.
func (s *Store) IgnoreVenusReadFailures(ctx context.Context, owner, id, fileID string) (domain.VenusProject, error) {
	project, _, err := s.removeVenusFiles(ctx, owner, id, fileID, true)
	return project, err
}

func (s *Store) removeVenusFiles(ctx context.Context, owner, id, fileID string, ignoreAllFailed bool) (domain.VenusProject, bool, error) {
	return s.trimVenusImport(ctx, owner, id, func(tx *db.Tx, project *venusProject) error {
		file, err := project.file(fileID)
		if err != nil {
			return err
		}
		if ignoreAllFailed && !file.ReadFailed {
			return domain.ErrProjectState
		}
		keepDraft := file.ReadFailed
		project.dropFiles(func(f db.VenusFileRow) bool {
			if ignoreAllFailed {
				return f.ReadFailed && !f.Starred
			}
			return f.ID == fileID
		})
		if keepDraft {
			return nil
		}
		return dropIfEmpty(ctx, tx, project)
	})
}

func (s *Store) trimVenusImport(ctx context.Context, owner, id string, trim func(*db.Tx, *venusProject) error) (domain.VenusProject, bool, error) {
	answer, err := s.changeVenus(ctx, owner, id, false, func(tx *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		err := trim(tx, project)
		if errors.Is(err, errVenusDropped) && project.row.GrantID != "" {
			if queueErr := s.queueRevocation(ctx, tx, project.row.GrantID); queueErr != nil {
				return queueErr
			}
		}
		return err
	})
	if errors.Is(err, errVenusDropped) {
		// Deleted, as by DeleteVenusProject: its imported song goes unless
		// something else uses it.
		s.releaseSong(ctx, owner)
		return domain.VenusProject{}, true, nil
	}
	return answer, false, err
}

// dropIfEmpty deletes project when no file is left in it, answering
// errVenusDropped then. Only an importing or pending project can be left
// so. trimVenusImport queues revocation even for a never-submitted NAS draft.
func dropIfEmpty(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if len(project.files) > 0 || project.recovery != "" {
		return nil
	}
	if err := tx.DeleteVenusProject(ctx, project.row.ID); err != nil {
		return err
	}
	return errVenusDropped
}

// dropFiles takes the files drop names out of the list; an importing
// project whose files left are all read is pending.
func (p *venusProject) dropFiles(drop func(db.VenusFileRow) bool) {
	p.files = slices.DeleteFunc(p.files, drop)
	p.settle()
}

func (p *venusProject) missingStar() bool {
	return slices.ContainsFunc(p.files, func(f db.VenusFileRow) bool {
		return f.Starred && (!f.Selected || f.ReadFailed || f.MissingOnResume)
	})
}

// SelectVenusFiles saves selection and stars independently. A bulk gesture
// changes checkboxes alone. A direct deselection can clear both in one patch.
func (s *Store) SelectVenusFiles(ctx context.Context, owner, id string, changes []VenusSelection) (domain.VenusProject, error) {
	if len(changes) == 0 || len(changes) > domain.MaxVenusFiles {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	for _, change := range changes {
		if change.FileID == "" || change.Selected == nil && change.Starred == nil {
			return domain.VenusProject{}, domain.ErrInvalid
		}
	}
	return s.changeVenus(ctx, owner, id, false, func(_ *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		for _, change := range changes {
			file, err := project.file(change.FileID)
			if err != nil {
				return err
			}
			chosen := change.Selected != nil && *change.Selected || change.Starred != nil && *change.Starred
			if (file.ReadFailed || file.MissingOnResume) && chosen {
				return domain.ErrInvalid
			}
			if change.Selected != nil {
				file.Selected = *change.Selected
			}
			if change.Starred != nil {
				file.Starred = *change.Starred
			}
		}
		stars := 0
		for _, file := range project.files {
			if file.Starred {
				stars++
			}
		}
		if stars > domain.MaxVenusStars {
			return domain.ErrTooManyStars
		}
		return nil
	})
}

// ReportVenus is a 报到 for owner's project id; it changes no state. The
// sample takes it as any project in a state that needs none. A project
// gone, or another member's, is ErrNotFound, in the same statement that
// notes it, so that one swept away meanwhile is not taken as there.
func (s *Store) ReportVenus(ctx context.Context, owner, id string) error {
	if id == VenusSampleID {
		return nil
	}
	err := s.db.Update(ctx, func(tx *db.Tx) error {
		now := s.now()
		if err := tx.ReportVenus(ctx, owner, id, now, now.Add(-VenusReportTimeout), now.Add(-VenusUploadTimeout)); err != nil {
			return err
		}
		row, err := tx.VenusProjectByID(ctx, id)
		if err == nil && row.State == string(domain.VenusUploading) {
			s.noteUploadProgress(row, nil, now)
		}
		return err
	})
	if errors.Is(err, db.ErrNotFound) {
		return domain.ErrNotFound
	}
	return err
}

// ReportVenusUpload renews the identified attempt, or interrupts it when
// leaving. Old notifications and repeated notifications do not affect it.
func (s *Store) ReportVenusUpload(ctx context.Context, owner, id string, attempt int64, leaving bool) error {
	return s.ReportVenusUploadProgress(ctx, owner, id, attempt, leaving, nil)
}

func (s *Store) ReportVenusUploadProgress(ctx context.Context, owner, id string, attempt int64, leaving bool, sent *int64) error {
	if sent != nil && *sent < 0 {
		return domain.ErrInvalid
	}
	err := s.db.Update(ctx, func(tx *db.Tx) error {
		now := s.now()
		row, err := tx.VenusProjectByID(ctx, id)
		if err != nil {
			return err
		}
		if row.Owner != owner {
			return db.ErrNotFound
		}
		interrupted, err := tx.ReportVenusUpload(ctx, owner, id, attempt, leaving, now, now.Add(-VenusUploadTimeout))
		if err != nil {
			return err
		}
		if interrupted {
			return s.recordUploadInterruption(ctx, tx, id, "interrupted")
		}
		if !leaving {
			s.noteUploadProgress(row, sent, now)
		}
		return nil
	})
	if errors.Is(err, db.ErrNotFound) {
		return domain.ErrNotFound
	}
	return err
}

// GenerateVenus is 开始生成 (M4-5): the settings as they are become the
// snapshot, the name is fixed, and the project is uploading. A song found
// unusable is ErrVenusSongUnusable. The same requestKey again answers the
// project as it is.
func (s *Store) GenerateVenus(ctx context.Context, owner, id, requestKey string) (domain.VenusProject, error) {
	if !printable(requestKey, MaxRequestKey) {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	prefix := generateAdmissionPrefix(id)
	initial, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusProject{}, err
	}
	nas := selectedNAS(initial)
	if initial.state() == domain.VenusPending {
		if initial.missingStar() {
			return domain.VenusProject{}, domain.ErrInvalid
		}
		if err := s.verifyNAS(ctx, initial.row.GrantID, nas); err != nil {
			return domain.VenusProject{}, err
		}
	}
	var reanalysing []string
	var restarted time.Time
	if initial.state() == domain.VenusPending && initial.recovery != "" && initial.row.FailureStep == VenusStepAnalysis &&
		initial.allRead() && (initial.settings.Song == nil || initial.settings.Song.Status != domain.VenusSongUnusable) {
		replay, err := uploadAdmissionMade(ctx, s.db, initial, requestKey, prefix)
		if err != nil {
			return domain.VenusProject{}, err
		}
		if !replay {
			restarted = s.now()
			reanalysing, err = s.requestVenusReanalysis(ctx, initial)
			if err != nil {
				return domain.VenusProject{}, err
			}
		}
	}
	answer, err := s.changeVenusThen(ctx, owner, id, true, func(tx *db.Tx, project *venusProject) error {
		if replay, err := uploadAdmissionMade(ctx, tx, project, requestKey, prefix); err != nil {
			return err
		} else if replay {
			return errVenusUnchanged
		}
		if err := project.in(domain.VenusPending); err != nil {
			return err
		}
		if project.missingStar() {
			return domain.ErrInvalid
		}
		if !maps.Equal(nas, selectedNAS(project)) {
			return domain.ErrProjectState
		}
		if !project.allRead() {
			return domain.ErrFilesUnread
		}
		selected := 0
		for _, file := range project.files {
			if file.Selected {
				selected++
			}
		}
		if selected == 0 {
			return domain.ErrNothingSelected
		}
		// A song still being analysed does not wait; one found unusable is
		// changed first (这首歌识别不到节拍，换一首).
		if song := project.settings.Song; song != nil && song.Status == domain.VenusSongUnusable {
			return domain.ErrVenusSongUnusable
		}
		if project.recovery != "" {
			// Another tab may have changed the selection while the photo
			// service was asked. Let it settle before taking a snapshot.
			if !slices.Equal(project.unanalysedRetryAssets(), reanalysing) {
				return domain.ErrProjectState
			}
			sameInputs := project.recovery == project.generationInputs()
			if !sameInputs {
				if err := tx.DiscardFailedVenusJobs(ctx, id); err != nil {
					return err
				}
			}
			project.markReanalysing(reanalysing, restarted)
			if err := resetVenusGeneration(ctx, tx, project, sameInputs); err != nil {
				return err
			}
			project.recovery = ""
		}
		if err := s.startNAS(ctx, tx, project); err != nil {
			return err
		}
		// Uploading begins: what the estimate's upload speed counts from (G8).
		if err := tx.SetVenusUploadStarted(ctx, id, s.now()); err != nil {
			return err
		}
		if err := s.startVenusUpload(ctx, tx, project); err != nil {
			return err
		}
		return tx.AddVenusRequest(ctx, owner, requestKey, admission(prefix, project.row.UploadAttempt), id)
	}, func(tx *db.Tx, project *venusProject) error {
		if project.state() != domain.VenusGenerating {
			return nil
		}
		return s.venusJobFor(ctx, tx, id)
	})
	if err == nil {
		s.wakeJobs()
		s.wakeProxies()
	}
	return answer, err
}

func generateAdmissionPrefix(id string) string {
	return "generate:" + id + ":"
}

// DeleteVenusProject deletes owner's project id (M1-2): its work stops, and
// its film, timeline and imported song go with it; the videos it uploaded
// stay in the photo library (ADR 0041). The sample is every member's:
// deleting it takes it out of owner's list alone, with the events owner's
// film page sent for it (#877), and again changes nothing (PRD v0.5). A
// project's events go with its row.
func (s *Store) DeleteVenusProject(ctx context.Context, owner, id string) error {
	if id == VenusSampleID {
		return s.db.Update(ctx, func(tx *db.Tx) error {
			if err := tx.HideVenusSample(ctx, owner, s.now()); err != nil {
				return err
			}
			return tx.DeleteVenusEvents(ctx, owner, VenusSampleID)
		})
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	var grantID string
	var jobs []string
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		row, _, err := tx.VenusProject(ctx, owner, id)
		if errors.Is(err, db.ErrNotFound) {
			return domain.ErrNotFound
		} else if err != nil {
			return err
		}
		// Its photo grant goes; the videos stay in the library.
		if grantID = row.GrantID; grantID != "" {
			if err := s.queueRevocation(ctx, tx, grantID); err != nil {
				return err
			}
		}
		// Its job stops: the job, its steps and rounds go with the project
		// (#852, 删除作品).
		if jobs, err = tx.VenusProjectJobIDs(ctx, id); err != nil {
			return err
		}
		if err := tx.DeleteVenusProject(ctx, id); err != nil {
			return err
		}
		// Generating, it leaves its place to the project queued longest,
		// whose job is built here too.
		return s.startQueuedVenus(ctx, tx)
	})
	if err == nil && grantID != "" {
		s.revokeSoon(grantID)
	}
	if err == nil {
		s.forgetUploadProgress(id)
		for _, job := range jobs {
			s.cancelRunning(job)
			s.removeJobFiles(job)
		}
		// Its film goes; an export rendering stops at its next shot (#886).
		s.removeVenusFilm(id)
		// Its proxies go, the one being made stopped (#936).
		s.removeProxies(id)
		s.syncMarkers(ctx)
		s.wakeJobs()
		// Its imported song goes unless something else uses it.
		s.releaseSong(ctx, owner)
	}
	return err
}

// SweepVenus does what two minutes without a 报到 means
// (docs/specs/venus.md#网页报到): an importing project loses unread files,
// as a pending one does, unless there is no ready file. The project is
// dropped when none is left. It also releases expired Venus uploads,
// puts the song before in place of any imported song found unusable after
// generating that is still there (replaceUnusableSongs), moves the videos'
// analysis on (J2), fills in the content of videos given before it was
// kept (J1) and builds the job of any project generating without one
// (docs/architecture/venus-generate.md, 决策 1). None of it is the member's
// doing, so updatedAt stays as it was.
func (s *Store) SweepVenus(ctx context.Context) error {
	// A queued project goes on whenever none is generating, also when the
	// one that was went away without leaving its place (an account
	// removed, a store from before 让位).
	if err := s.db.Update(ctx, func(tx *db.Tx) error {
		if err := s.expireVenusUploads(ctx, tx, s.now()); err != nil {
			return err
		}
		return s.startQueuedVenus(ctx, tx)
	}); err != nil {
		return err
	}
	s.wakeJobs()
	cutoff := s.reportCutoff()
	due, err := s.db.VenusUnreported(ctx, cutoff)
	if err != nil {
		return err
	}
	var errs []error
	for _, pair := range due {
		if err := s.sweepVenus(ctx, pair[0], pair[1], cutoff); err != nil && !errors.Is(err, domain.ErrNotFound) {
			errs = append(errs, fmt.Errorf("project %s: %w", pair[1], err))
		}
	}
	errs = append(errs, s.replaceUnusableSongs(ctx))
	// The analysis of the videos given so far moves on as the photo library
	// reports it (J2).
	errs = append(errs, s.advanceVenusAnalysis(ctx))
	// Old videos' content first, so that the jobs it held back are built in
	// the same sweep.
	errs = append(errs, s.backfillVenusObjects(ctx))
	errs = append(errs, s.buildMissedVenusJobs(ctx))
	// How long each project on its way still takes (G8).
	errs = append(errs, s.estimateVenus(ctx))
	// The films of projects gone with their account (#886).
	errs = append(errs, s.removeOrphanFilms(ctx))
	return errors.Join(errs...)
}

func (s *Store) sweepVenus(ctx context.Context, owner, id string, cutoff time.Time) error {
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	deleted := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		// A 报到 may have come since the sweep looked.
		if project.row.Reported.After(cutoff) {
			return nil
		}
		switch project.state() {
		case domain.VenusImporting, domain.VenusPending:
			if project.state() == domain.VenusImporting && !project.hasRecoverableImport() {
				deleted = true
				return tx.DeleteVenusProject(ctx, id)
			}
			if project.allRead() {
				return nil
			}
			for i := range project.files {
				file := &project.files[i]
				if file.Starred && !file.Read {
					file.Read, file.ReadFailed, file.Selected = true, true, false
				}
			}
			project.dropFiles(func(file db.VenusFileRow) bool { return !file.Read })
			if err := dropIfEmpty(ctx, tx, project); errors.Is(err, errVenusDropped) {
				deleted = true
				return nil
			} else if err != nil {
				return err
			}
		default:
			return nil
		}
		return s.keepVenus(ctx, tx, project)
	})
	if err == nil && deleted {
		// Its imported song goes unless something else uses it.
		s.releaseSong(ctx, owner)
	}
	return err
}

// sweepVenusEvery sweeps once at start, so that a project left generating
// without its job gets it then (#852), then every VenusSweepInterval until
// ctx ends.
func (s *Store) sweepVenusEvery(ctx context.Context) {
	sweep := func() {
		if err := s.SweepVenus(ctx); err != nil && ctx.Err() == nil {
			s.logger.WarnContext(ctx, "sweeping Venus projects failed", "error", err)
		}
	}
	sweep()
	ticker := time.NewTicker(VenusSweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sweep()
		}
	}
}
