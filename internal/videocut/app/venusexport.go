package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// A Venus film's export (#886, docs/architecture/venus-cut.md, 决策 6;
// docs/specs/venus-cut.md, M9): the timeline as it is, rendered as the first
// release renders its films (render.go): one segment a shot from its video,
// through the project's photo grant, then the film made of them with the
// song and checked. The NAS renders one export at a time, whoever's it is,
// beside the film being generated (docs/specs/venus.md#排队: 生成和导出各自
// 一次只处理一个项目): RunVenusExports takes them in the order they were
// asked for. An export never waits for the member: it renders, or the
// project is ready again with why it failed (M9-4), and the member tries
// again. The film stays in the project's place on the VideoCut store until
// the next export takes its place or the project is deleted (venus.md, 已导出).

const (
	// filmsDir holds each project's film, films/<project-id>.mp4.
	filmsDir = "films"
	// exportsDir holds each export's segments and film while it renders,
	// exports/<project-id>/; what is there when the service starts is left
	// from an export that stopped with it.
	exportsDir = "exports"
	// exportPoll bounds how long RunVenusExports sleeps with nothing asked.
	exportPoll = 10 * time.Minute
)

// venusFilmRenderOf names how release renders films, kept with each film:
// an unchanged project's film is downloaded again rather than rendered only
// when it names this (ExportVenus). It follows the release, not a number
// raised by hand, so no change to renderVenus or the FFmpeg Worker's
// segments and assembly (internal/ffmpegworker) can be forgotten: after an
// upgrade each project's next export renders once more (用户 12-11, #1088
// review).
func venusFilmRenderOf(release string) string {
	if release == "" {
		release = "dev"
	}
	return "venus-film/" + release
}

// venusExportFailure fails an export as reason (VideoCutExportFailure).
type venusExportFailure struct {
	reason string
	err    error
}

func (f *venusExportFailure) Error() string {
	return fmt.Sprintf("the export fails (%s): %v", f.reason, f.err)
}

func (f *venusExportFailure) Unwrap() error { return f.err }

// errExportGone: the project is no longer exporting, deleted while it
// rendered: there is nothing to fail.
var errExportGone = errors.New("the project is no longer exporting")

// exportReason is the reason an export that stopped with err fails as
// (author's defaults, #886): no room on the VideoCut store is 空间不足; the
// FFmpeg Worker or the photo library not reached is 服务繁忙, which trying
// again may mend; anything else, a video gone or changed, a timeline the
// Worker cannot render or a film that does not check, is 渲染失败.
func exportReason(err error) string {
	var failure *venusExportFailure
	switch {
	case errors.As(err, &failure):
		return failure.reason
	case noSpace(err):
		return domain.VenusExportNoSpace
	case errors.Is(err, ffmpegworker.ErrUnavailable):
		return domain.VenusExportBusy
	}
	return domain.VenusExportRenderFailed
}

// ExportVenus is 导出 (POST .../export, M9-1): owner's ready or exported
// project is exporting, and reads only until it is exported or ready again
// with why it failed. The same requestKey again answers the project as it
// is. The sample's film is rendered in advance (#852 G7): its export
// changes nothing and answers the sample (exportSample). A store that cannot render is ErrJobsUnavailable. Asking to
// render is the member's own change, so it changes updatedAt.
//
// An exported project whose film is still there, made by the renderer
// this release made (venusFilmRenderOf), is not rendered again: it is exported
// only while its timeline is the one its film was rendered from (every edit
// takes it back to ready), so the film is the timeline's already. It
// answers the project as it is, updatedAt too, and the page downloads that
// film at once (the user's decision of 12-11). Without its film, or with
// one an older renderer made, it renders again.
func (s *Store) ExportVenus(ctx context.Context, owner, id, requestKey string) (domain.VenusProject, error) {
	return s.ExportVenusAtRevision(ctx, owner, id, requestKey, nil)
}

// ExportVenusAtRevision checks the displayed revision on a new request,
// before either returning a cached film or reserving the export queue.
func (s *Store) ExportVenusAtRevision(ctx context.Context, owner, id, requestKey string, baseRevision *int) (domain.VenusProject, error) {
	if !printable(requestKey, MaxRequestKey) || (baseRevision != nil && *baseRevision < 1) {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	if id == VenusSampleID {
		if baseRevision != nil {
			timeline, err := s.sampleTimeline()
			if err != nil {
				return domain.VenusProject{}, err
			}
			if timeline.Revision != *baseRevision {
				return domain.VenusProject{}, domain.ErrTimelineConflict
			}
		}
		return s.exportSample()
	}
	request := "export:" + id
	queued := false
	answer, err := s.changeVenusThen(ctx, owner, id, true, func(tx *db.Tx, project *venusProject) error {
		// The request names the project: made again, it answers it as it is.
		if made, err := requestMade(ctx, tx, owner, requestKey, request); err != nil {
			return err
		} else if made != "" {
			return errVenusUnchanged
		}
		if err := project.in(domain.VenusReady, domain.VenusExported); err != nil {
			return err
		}
		if baseRevision != nil {
			revision, err := tx.VenusTimelineRevision(ctx, id)
			if err != nil {
				return err
			}
			if revision != *baseRevision {
				return domain.ErrTimelineConflict
			}
		}
		if project.state() == domain.VenusExported && s.venusFilmCurrent(project) {
			// Kept, so the same key made again after an edit answers this and
			// renders nothing (VideoCutRequestKey). errVenusUnchanged still
			// commits it, and leaves the project as it was.
			if err := tx.AddVenusRequest(ctx, owner, requestKey, request, id); err != nil {
				return err
			}
			return errVenusUnchanged
		}
		// Only rendering needs the FFmpeg Worker: the film kept is given
		// without one (交叉评审 R1).
		if s.editing == nil {
			return domain.ErrJobsUnavailable
		}
		project.row.State = string(domain.VenusExporting)
		return tx.AddVenusRequest(ctx, owner, requestKey, request, id)
	}, func(tx *db.Tx, project *venusProject) error {
		queued = true
		// It waits its turn from when it was asked for.
		now := project.row.Updated
		if err := tx.RequestVenusExport(ctx, id, now); err != nil {
			return err
		}
		project.row.ExportRequested, project.row.ExportStarted, project.row.ExportDone, project.row.ExportTotal = &now, nil, 0, 0
		project.row.ExportFailureReason, project.row.ExportFailed = "", nil
		rendering, err := tx.VenusExportRendering(ctx, id)
		project.exportQueued = rendering
		return err
	})
	if err == nil && queued {
		s.wakeExports()
	}
	return answer, err
}

// wakeExports tells RunVenusExports an export was asked for.
func (s *Store) wakeExports() {
	select {
	case s.exportWake <- struct{}{}:
	default:
	}
}

// restartVenusExports puts the exports that were rendering when the service
// stopped back to wait their turn, and removes what they left; it runs
// before RunVenusExports.
func (s *Store) restartVenusExports(ctx context.Context) error {
	if err := s.db.RestartVenusExports(ctx); err != nil {
		return err
	}
	return os.RemoveAll(filepath.Join(s.root, exportsDir))
}

// RunVenusExports renders the exports asked for, one at a time in the order
// they were asked for, until ctx ends.
func (s *Store) RunVenusExports(ctx context.Context) {
	for ctx.Err() == nil {
		found, err := s.exportOnce(ctx)
		if found && err == nil {
			continue
		}
		wait := exportPoll
		if err != nil && ctx.Err() == nil {
			s.logger.ErrorContext(ctx, "a Venus export could not be taken or settled", "error", err)
			wait = jobRetryDelay
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-s.exportWake:
		case <-timer.C:
		}
		timer.Stop()
	}
}

// exportOnce renders the export due, if one is, and says whether there was
// one; an error is one taking or settling it, which is tried again after a
// while. A store stopping leaves it exporting: it renders again from its
// first shot when the service starts.
func (s *Store) exportOnce(ctx context.Context) (bool, error) {
	id, err := s.db.NextVenusExport(ctx)
	if errors.Is(err, db.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer s.removeExportFiles(id)
	// The background place, taken from the proxy being made (#936, 决策
	// 3); the queue goes on once the export ends.
	release, err := s.takeExportPlace(ctx)
	if err != nil {
		return true, err
	}
	defer release()
	size, duration, err := s.renderVenus(ctx, id)
	if ctx.Err() != nil {
		return true, ctx.Err()
	}
	settle := context.WithoutCancel(ctx)
	if err == nil {
		return true, s.finishVenusExport(settle, id, size, duration)
	}
	if errors.Is(err, errExportGone) {
		return true, nil
	}
	return true, s.failVenusExport(settle, id, err)
}

// finishVenusExport makes project id exported with the film rendered, and
// the renderer that made it; a project deleted meanwhile loses the film it
// would have had.
func (s *Store) finishVenusExport(ctx context.Context, id string, size int64, duration float64) error {
	var finished bool
	err := s.db.Update(ctx, func(tx *db.Tx) error {
		var err error
		finished, err = tx.FinishVenusExport(ctx, id, size, duration, s.filmRender, s.now())
		return err
	})
	if err != nil {
		return fmt.Errorf("finishing project %s's export: %w", id, err)
	}
	if !finished {
		s.removeVenusFilm(id)
		return nil
	}
	s.logger.InfoContext(ctx, "a Venus film exported", "project", id, "bytes", size, "seconds", duration)
	return nil
}

// failVenusExport makes project id ready again, its export failed for
// cause; from the third failure in a row on, it is logged as a warning
// (M9-4, 多次失败).
func (s *Store) failVenusExport(ctx context.Context, id string, cause error) error {
	reason := exportReason(cause)
	var retries int
	var failed bool
	err := s.db.Update(ctx, func(tx *db.Tx) error {
		var err error
		retries, failed, err = tx.FailVenusExport(ctx, id, reason, s.now())
		return err
	})
	switch {
	case err != nil:
		return fmt.Errorf("failing project %s's export (%v): %w", id, cause, err)
	case !failed:
	case retries >= 2:
		s.logger.WarnContext(ctx, "a Venus export failed again after two failures or more", "project", id, "reason", reason, "retries", retries, "error", cause)
	default:
		s.logger.InfoContext(ctx, "a Venus export failed", "project", id, "reason", reason, "retries", retries, "error", cause)
	}
	return nil
}

// renderVenus renders project id's timeline into its film, in its place on
// the store, and says how large the film is and how long it lasts.
func (s *Store) renderVenus(ctx context.Context, id string) (int64, float64, error) {
	row, err := s.db.VenusProjectByID(ctx, id)
	if errors.Is(err, db.ErrNotFound) {
		return 0, 0, errExportGone
	}
	if err != nil {
		return 0, 0, err
	}
	project, err := s.readVenus(ctx, s.db, row.Owner, id)
	if err != nil {
		return 0, 0, err
	}
	kept, err := s.db.VenusTimeline(ctx, id)
	if err != nil {
		return 0, 0, fmt.Errorf("project %s timeline: %w", id, err)
	}
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(kept), &timeline); err != nil {
		return 0, 0, fmt.Errorf("project %s timeline: %w", id, err)
	}
	segments, frames, err := domain.VenusSegments(timeline)
	if err != nil {
		return 0, 0, &venusExportFailure{reason: domain.VenusExportRenderFailed, err: err}
	}
	start, err := s.venusFilmSongStart(ctx, id, timeline)
	if err != nil {
		return 0, 0, err
	}
	if started, err := s.db.StartVenusExport(ctx, id, len(segments), s.now()); err != nil {
		return 0, 0, err
	} else if !started {
		return 0, 0, errExportGone
	}
	dir := filepath.Join(s.root, exportsDir, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return 0, 0, err
	}
	if ok, err := s.admits(dir, int64(frames)*filmBytesPerFrame); err != nil {
		return 0, 0, err
	} else if !ok {
		return 0, 0, &venusExportFailure{reason: domain.VenusExportNoSpace, err: errors.New("no room for the film on the VideoCut store")}
	}
	video, err := s.renderVenusSegments(ctx, project, dir, segments, frames)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = video.Close() }()
	song, err := s.OpenVenusSong(ctx, row.Owner, id)
	if err != nil {
		return 0, 0, fmt.Errorf("the film's song: %w", err)
	}
	defer func() { _ = song.File.Close() }()
	// Written as the MP4's creation_time: when its latest shot was taken, as
	// the first release's films have it (renderFilm), else now.
	created := s.now()
	var latest *time.Time
	for _, shot := range timeline.Shots {
		if shot.TakenAt != nil && (latest == nil || shot.TakenAt.After(*latest)) {
			latest = shot.TakenAt
		}
	}
	if latest != nil {
		created = *latest
	}
	film, err := s.editing.Assemble(ctx, video, song.File, ffmpegworker.AssembleRequest{SongStart: start, Frames: frames,
		Created: created.UTC().Format(time.RFC3339)})
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = film.Close() }()
	made := filepath.Join(dir, filmFile)
	if err := writeFile(made, film); err != nil {
		return 0, 0, err
	}
	width, height := domain.FilmSize(project.settings.Aspect)
	if err := s.checkFilm(ctx, made, frames, width, height); err != nil {
		return 0, 0, &venusExportFailure{reason: domain.VenusExportRenderFailed, err: err}
	}
	info, err := os.Stat(made)
	if err != nil {
		return 0, 0, err
	}
	// The new film takes the place of the last one (M9-1): a download of
	// the last one still under way reads it to its end.
	if err := os.MkdirAll(filepath.Join(s.root, filmsDir), 0o700); err != nil {
		return 0, 0, err
	}
	if err := os.Rename(made, s.venusFilmPath(id)); err != nil {
		return 0, 0, err
	}
	if err := atomicfile.SyncDir(filepath.Join(s.root, filmsDir)); err != nil {
		return 0, 0, err
	}
	return info.Size(), float64(frames) / domain.FilmRate, nil
}

// venusFilmSongStart is where in its song project id's film starts: the
// span its job cut the timeline to (venusCut), which must still be as long
// as the timeline.
func (s *Store) venusFilmSongStart(ctx context.Context, id string, timeline domain.VenusTimeline) (float64, error) {
	jobID, _, err := s.db.LatestVenusJob(ctx, id)
	if err != nil {
		return 0, fmt.Errorf("project %s job: %w", id, err)
	}
	song, err := venusCut(ctx, s.db, jobID)
	if err != nil {
		return 0, err
	}
	if span := song.Music.Span; span.Seconds()-timeline.Duration > durationTolerance || timeline.Duration-span.Seconds() > durationTolerance {
		return 0, &venusExportFailure{reason: domain.VenusExportRenderFailed,
			err: fmt.Errorf("the song's span lasts %.3f seconds, the timeline %.3f", span.Seconds(), timeline.Duration)}
	}
	return song.Music.Span.Start, nil
}

func venusSegmentRequest(segment domain.VenusSegment, portrait bool, frames int) ffmpegworker.SegmentRequest {
	request := ffmpegworker.SegmentRequest{Start: segment.Start, Frames: segment.Frames, Offset: segment.Offset, Slow: segment.Slow,
		Portrait: portrait, Cropped: segment.Cropped, LongFilm: frames > 150*domain.FilmRate, Hold: segment.Hold}
	if from := segment.Transition; from != nil {
		request.Transition = &ffmpegworker.Transition{Kind: from.Kind, Start: from.Start, Frames: from.Frames, Slow: from.Slow, Cropped: from.Cropped}
	}
	return request
}

// renderVenusSegments renders segments one after another into the export's
// directory, counting each one done, and opens what they made to read: the
// FFmpeg Worker gets a descriptor that cannot write (ADR 0017). The last
// shot fades to black, as the first release's films do.
func (s *Store) renderVenusSegments(ctx context.Context, project *venusProject, dir string, segments []domain.VenusSegment, frames int) (*os.File, error) {
	path := filepath.Join(dir, segmentsFile)
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	defer func() { _ = out.Close() }()
	objects := map[string]string{}
	for _, file := range project.files {
		if file.AssetID != "" && file.ObjectID != "" {
			objects[file.AssetID] = file.ObjectID
		}
	}
	portrait := project.settings.Aspect == domain.VenusPortrait
	for i, segment := range segments {
		request := venusSegmentRequest(segment, portrait, frames)
		if i == len(segments)-1 {
			request.FadeFrames = min(endingFade, segment.Frames/2)
		}
		if err := s.renderVenusSegment(ctx, project.row.GrantID, objects, segment, out, request); err != nil {
			return nil, fmt.Errorf("shot %d: %w", i+1, err)
		}
		// Each shot rendered is one more on the 2 px line; a project deleted
		// meanwhile renders no more.
		if still, err := s.db.SetVenusExportDone(ctx, project.row.ID, i+1); err != nil {
			return nil, err
		} else if !still {
			return nil, errExportGone
		}
	}
	if err := errors.Join(out.Sync(), out.Close()); err != nil {
		return nil, err
	}
	return os.Open(path)
}

// renderVenusSegment appends one shot to out, from its video and the one its
// transition comes in from.
func (s *Store) renderVenusSegment(ctx context.Context, grantID string, objects map[string]string, segment domain.VenusSegment, out io.Writer, request ffmpegworker.SegmentRequest) error {
	file, err := s.openVenusVideo(ctx, grantID, objects[segment.AssetID], segment.AssetID)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	var before *os.File
	if from := segment.Transition; from != nil {
		if before, err = s.openVenusVideo(ctx, grantID, objects[from.AssetID], from.AssetID); err != nil {
			return err
		}
		defer func() { _ = before.Close() }()
	}
	piece, err := s.editing.Segment(ctx, file, before, request)
	if err != nil {
		return err
	}
	defer func() { _ = piece.Close() }()
	_, err = io.Copy(out, piece)
	return err
}

// openVenusVideo opens the video assetID by the project's grant; it must
// still be the content generating took (object).
func (s *Store) openVenusVideo(ctx context.Context, grantID, object, assetID string) (*os.File, error) {
	file, opened, err := s.grants.Open(ctx, grantID, assetID)
	if err != nil {
		switch code := photosapi.GrantErrorCode(err); code {
		case "", photosapi.GrantUnavailable, photosapi.GrantOriginalUnavailable, photosapi.GrantOwnerInactive:
			return nil, &venusExportFailure{reason: domain.VenusExportBusy, err: err}
		default:
			return nil, &venusExportFailure{reason: domain.VenusExportRenderFailed, err: err}
		}
	}
	if object == "" || opened != object {
		_ = file.Close()
		return nil, &venusExportFailure{reason: domain.VenusExportRenderFailed, err: fmt.Errorf("%s is no longer the video the film was made of", assetID)}
	}
	return file, nil
}

func (s *Store) venusFilmPath(id string) string { return filepath.Join(s.root, filmsDir, id+".mp4") }

// venusFilmCurrent says whether project's film is on the store, made by
// this release (venusFilmRenderOf).
func (s *Store) venusFilmCurrent(project *venusProject) bool {
	if project.row.FilmRender != s.filmRender {
		return false
	}
	info, err := os.Stat(s.venusFilmPath(project.row.ID))
	return err == nil && info.Mode().IsRegular()
}

// removeVenusFilm removes project id's film.
func (s *Store) removeVenusFilm(id string) {
	if err := os.Remove(s.venusFilmPath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
		s.logger.Warn("removing a Venus film failed", "project", id, "error", err)
	}
}

// removeExportFiles removes what project id's export rendered into.
func (s *Store) removeExportFiles(id string) {
	if err := os.RemoveAll(filepath.Join(s.root, exportsDir, id)); err != nil {
		s.logger.Warn("removing a Venus export's files failed", "project", id, "error", err)
	}
}

// removeOrphanFilms removes the films of projects no longer there: those of
// an account removed, or of a project deleted as its export finished.
func (s *Store) removeOrphanFilms(ctx context.Context) error {
	entries, err := os.ReadDir(filepath.Join(s.root, filmsDir))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".mp4")
		if !ok {
			continue
		}
		if _, err := s.db.VenusProjectByID(ctx, id); errors.Is(err, db.ErrNotFound) {
			s.removeVenusFilm(id)
		} else if err != nil {
			return err
		}
	}
	return nil
}

// VenusFilmFile is a project's film to download.
type VenusFilmFile struct {
	File *os.File
	// Name is the project's, which the file is downloaded as (作品名.mp4).
	Name string
}

// OpenVenusFilm opens owner's project id's film to download (GET .../film):
// ErrNotFound before the first export, or when it is not there; the
// sample's is the one installed (#852 G7). The caller closes it.
func (s *Store) OpenVenusFilm(ctx context.Context, owner, id string) (VenusFilmFile, error) {
	if id == VenusSampleID {
		file, err := s.openSampleFilm()
		if err != nil {
			return VenusFilmFile{}, err
		}
		return VenusFilmFile{File: file, Name: venusSample().Name}, nil
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return VenusFilmFile{}, err
	}
	if project.row.Exported == nil {
		return VenusFilmFile{}, domain.ErrNotFound
	}
	file, err := os.Open(s.venusFilmPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return VenusFilmFile{}, domain.ErrNotFound
	}
	if err != nil {
		return VenusFilmFile{}, err
	}
	return VenusFilmFile{File: file, Name: project.row.Name}, nil
}
