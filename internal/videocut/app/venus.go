package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Venus's projects (docs/specs/venus.md, docs/architecture/venus-start-prepare.md):
// a list of the files the browser read, kept until the member asks to
// generate; then their videos, uploaded to the photo library, and one film.
// The state machine is here: the page reads the state and never works it
// out itself.

// 报到 (docs/specs/venus.md#网页报到): projects waiting for one are swept
// every VenusSweepInterval, and one without any for VenusReportTimeout is
// dropped, loses its unread files or is interrupted.
const (
	VenusSweepInterval = 30 * time.Second
	VenusReportTimeout = 2 * time.Minute
)

// VenusSampleID is the sample every member has, read only and last in the
// list.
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
	row      db.VenusProjectRow
	settings domain.VenusSettings
	files    []db.VenusFileRow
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
	counts := db.VenusCounts{Files: len(p.files)}
	for _, file := range p.files {
		files = append(files, venusFile(file))
		countFile(&counts, file)
	}
	return domain.VenusProject{VenusSummary: venusSummary(p.row, counts), Settings: p.settings, Files: files}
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

func venusSummary(row db.VenusProjectRow, counts db.VenusCounts) domain.VenusSummary {
	return domain.VenusSummary{
		ID: row.ID, Name: row.Name, State: domain.VenusState(row.State), Created: row.Created, Updated: row.Updated,
		FileCount: counts.Files, FilesRead: counts.Read,
		Progress: domain.VenusProgress{Files: counts.Selected, Uploaded: counts.Uploaded, Analysed: counts.Analysed, Skipped: counts.Skipped},
	}
}

func venusFile(file db.VenusFileRow) domain.VenusFile {
	out := domain.VenusFile{
		ID: file.ID, Name: file.Name, Size: file.Size, ModifiedAt: file.ModifiedAt, Read: file.Read, ReadFailed: file.ReadFailed,
		Duration: file.Duration, Width: file.Width, Height: file.Height,
		TakenAt: file.TakenAt, Selected: file.Selected, Starred: file.Starred, Upload: venusUploadNone, AssetID: file.AssetID,
		Analysis: file.Analysis,
	}
	if file.AssetID != "" {
		out.Upload = venusUploadDone
	}
	return out
}

// VenusProjects are owner's projects, the most recently changed first,
// then the sample.
func (s *Store) VenusProjects(ctx context.Context, owner string) ([]domain.VenusSummary, error) {
	rows, err := s.db.VenusProjects(ctx, owner, domain.MaxVenusProjects)
	if err != nil {
		return nil, err
	}
	out := make([]domain.VenusSummary, 0, len(rows)+1)
	for _, row := range rows {
		out = append(out, venusSummary(row.VenusProjectRow, row.VenusCounts))
	}
	return append(out, venusSample().VenusSummary), nil
}

// VenusProject is owner's project id, or the sample.
func (s *Store) VenusProject(ctx context.Context, owner, id string) (domain.VenusProject, error) {
	if id == VenusSampleID {
		return venusSample(), nil
	}
	project, err := s.readVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusProject{}, err
	}
	return project.answer(), nil
}

// venusQueryer is the database or a transaction in it.
type venusQueryer interface {
	VenusProject(ctx context.Context, owner, id string) (db.VenusProjectRow, []db.VenusFileRow, error)
	Song(ctx context.Context, id string) (db.SongRow, error)
}

func (s *Store) readVenus(ctx context.Context, q venusQueryer, owner, id string) (*venusProject, error) {
	row, files, err := q.VenusProject(ctx, owner, id)
	if errors.Is(err, db.ErrNotFound) {
		return nil, domain.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	project := &venusProject{row: row, files: files}
	if err := json.Unmarshal([]byte(row.Settings), &project.settings); err != nil {
		return nil, fmt.Errorf("project %s settings: %w", id, err)
	}
	// An imported song is read as its analysis stands now.
	if err := s.importedSong(ctx, q, project); err != nil {
		return nil, err
	}
	return project, nil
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
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, err
	}
	defer unlock()
	var answer domain.VenusProject
	dropped := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if err := change(tx, project); errors.Is(err, errVenusUnchanged) {
			answer = project.answer()
			return nil
		} else if errors.Is(err, errVenusDropped) {
			dropped = true
			return nil
		} else if err != nil {
			return err
		}
		now := s.now()
		project.row.Updated = now
		if reported {
			project.row.Reported = now
		}
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		answer = project.answer()
		return nil
	})
	if err == nil && dropped {
		return domain.VenusProject{}, errVenusDropped
	}
	return answer, err
}

// keepVenus keeps project, naming it again by its selected files' days,
// and setting an automatic aspect by them, while it is importing or
// pending: generating fixes both.
func (s *Store) keepVenus(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if state := project.state(); state == domain.VenusImporting || state == domain.VenusPending {
		taken, err := tx.VenusNames(ctx, project.row.Owner, project.row.ID)
		if err != nil {
			return err
		}
		var days []string
		var sides [][2]int
		for _, file := range project.files {
			if !file.Selected || !file.Read || file.ReadFailed {
				continue
			}
			if file.TakenAt != "" {
				days = append(days, file.TakenAt)
			}
			if file.Width != nil && file.Height != nil {
				sides = append(sides, [2]int{*file.Width, *file.Height})
			}
		}
		project.row.Name = domain.UniqueVenusName(domain.VenusName(days), func(name string) bool { return taken[name] })
		// While automatic, the aspect follows the selection (M4-2).
		if project.settings.AspectMode == domain.VenusAspectAuto && len(sides) > 0 {
			project.settings.Aspect = domain.VenusAspect(sides)
		}
	}
	settings, err := json.Marshal(project.settings)
	if err != nil {
		return err
	}
	project.row.Settings = string(settings)
	return tx.PutVenusProject(ctx, project.row, project.files)
}

// venusRequest is what a create asks for, by its files as the browser
// tells them: the same key with other files is another request.
func venusRequest(files []domain.VenusLocalFile) string {
	digest := sha256.New()
	for _, file := range files {
		_, _ = fmt.Fprintf(digest, "%q %d %d\n", file.Name, file.Size, file.ModifiedAt.UnixNano())
	}
	return "create:" + hex.EncodeToString(digest.Sum(nil))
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
	if !printable(requestKey, MaxRequestKey) {
		return domain.VenusProject{}, false, domain.ErrInvalid
	}
	if err := checkVenusFiles(files); err != nil {
		return domain.VenusProject{}, false, err
	}
	request := venusRequest(files)
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, false, err
	}
	defer unlock()
	var answer domain.VenusProject
	created := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		made, projectID, err := tx.VenusRequest(ctx, owner, requestKey)
		switch {
		case err == nil && made == request:
			project, err := s.readVenus(ctx, tx, owner, projectID)
			if err != nil {
				return err
			}
			answer = project.answer()
			return nil
		case err == nil:
			return domain.ErrConflict
		case !errors.Is(err, db.ErrNotFound):
			return err
		}
		// A member keeps at most MaxVenusProjects; past that, the page asks
		// them to delete some (2026-12-02 user decision).
		count, err := tx.VenusProjectCount(ctx, owner)
		if err != nil {
			return err
		}
		if count >= domain.MaxVenusProjects {
			return domain.ErrTooManyProjects
		}
		now := s.now()
		project := &venusProject{
			row:      db.VenusProjectRow{ID: newID("project"), Owner: owner, State: string(domain.VenusImporting), Reported: now, Created: now, Updated: now},
			settings: s.newVenusSettings(),
			files:    []db.VenusFileRow{},
		}
		if err := project.put(files); err != nil {
			return err
		}
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		if err := tx.AddVenusRequest(ctx, owner, requestKey, request, project.row.ID); err != nil {
			return err
		}
		answer, created = project.answer(), true
		return nil
	})
	return answer, created, err
}

// AddVenusFiles adds files to owner's project id, or what the browser read
// of files already in it (继续选择, 添加素材 and each file as it is read).
func (s *Store) AddVenusFiles(ctx context.Context, owner, id string, files []domain.VenusLocalFile) (domain.VenusProject, error) {
	if err := checkVenusFiles(files); err != nil {
		return domain.VenusProject{}, err
	}
	return s.changeVenus(ctx, owner, id, true, func(_ *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		return project.put(files)
	})
}

// put takes files into the list, all or none. A file already in it is told
// again as the browser read it: one whose reading failed is read, and
// loses its 勾选 and 星标; read again, it stays unselected until the page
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
		} else if known.Read && !read {
			continue
		}
		known.Read, known.ReadFailed = read, local.ReadFailed
		known.Duration, known.Width, known.Height, known.TakenAt = local.Duration, local.Width, local.Height, local.TakenAt
		if local.ReadFailed {
			known.Selected, known.Starred = false, false
		}
	}
	if p.state() == domain.VenusImporting && p.allRead() {
		p.row.State = string(domain.VenusPending)
	}
	return nil
}

// RemoveVenusFile takes a file out of owner's project id (跳过). Taking
// out the last one deletes the project, and dropped says so: a project
// without files is of no use (2026-12-02 user decision).
func (s *Store) RemoveVenusFile(ctx context.Context, owner, id, fileID string) (project domain.VenusProject, dropped bool, err error) {
	project, err = s.changeVenus(ctx, owner, id, false, func(tx *db.Tx, project *venusProject) error {
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		if _, err := project.file(fileID); err != nil {
			return err
		}
		project.dropFiles(func(file db.VenusFileRow) bool { return file.ID == fileID })
		return dropIfEmpty(ctx, tx, project)
	})
	if errors.Is(err, errVenusDropped) {
		return domain.VenusProject{}, true, nil
	}
	return project, false, err
}

// dropIfEmpty deletes project when no file is left in it, answering
// errVenusDropped then. Only an importing or pending project can be left
// so, and it has no photo grant yet.
func dropIfEmpty(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if len(project.files) > 0 {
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
	kept := p.files[:0]
	for _, file := range p.files {
		if !drop(file) {
			kept = append(kept, file)
		}
	}
	p.files = kept
	if p.state() == domain.VenusImporting && p.allRead() {
		p.row.State = string(domain.VenusPending)
	}
}

// SelectVenusFiles changes 勾选 and 星标 (M3-3), all or none. A file whose
// reading failed is never selected or starred. A starred file is always
// selected, since the film puts it in: starring selects it, and leaving it
// out unstars it. Asking for both a star and leaving it out is invalid.
func (s *Store) SelectVenusFiles(ctx context.Context, owner, id string, changes []VenusSelection) (domain.VenusProject, error) {
	if len(changes) == 0 || len(changes) > domain.MaxVenusFiles {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	for _, change := range changes {
		if change.FileID == "" || change.Selected == nil && change.Starred == nil {
			return domain.VenusProject{}, domain.ErrInvalid
		}
		if change.Starred != nil && *change.Starred && change.Selected != nil && !*change.Selected {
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
			if file.ReadFailed && chosen {
				return domain.ErrInvalid
			}
			if change.Selected != nil {
				file.Selected = *change.Selected
			}
			if change.Starred != nil {
				file.Starred = *change.Starred
			}
			// The server keeps 星标 within 勾选, whatever the page sends.
			if change.Starred != nil && *change.Starred {
				file.Selected = true
			}
			if change.Selected != nil && !*change.Selected {
				file.Starred = false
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
	err := s.db.ReportVenus(ctx, owner, id, s.now())
	if errors.Is(err, db.ErrNotFound) {
		return domain.ErrNotFound
	}
	return err
}

// GenerateVenus is 开始生成 (M4-5): the settings as they are become the
// snapshot, the name is fixed, and the project is uploading. The same
// requestKey again answers the project as it is.
func (s *Store) GenerateVenus(ctx context.Context, owner, id, requestKey string) (domain.VenusProject, error) {
	if !printable(requestKey, MaxRequestKey) {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	request := "generate:" + id
	return s.changeVenus(ctx, owner, id, true, func(tx *db.Tx, project *venusProject) error {
		made, projectID, err := tx.VenusRequest(ctx, owner, requestKey)
		switch {
		case err == nil && made == request && projectID == id:
			return errVenusUnchanged
		case err == nil:
			return domain.ErrConflict
		case !errors.Is(err, db.ErrNotFound):
			return err
		}
		if err := project.in(domain.VenusPending); err != nil {
			return err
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
		project.row.State = string(domain.VenusUploading)
		return tx.AddVenusRequest(ctx, owner, requestKey, request, id)
	})
}

// DeleteVenusProject deletes owner's project id (M1-2): its work stops, and
// its film, timeline and imported song go with it; the videos it uploaded
// stay in the photo library (ADR 0041).
func (s *Store) DeleteVenusProject(ctx context.Context, owner, id string) error {
	if id == VenusSampleID {
		return domain.ErrSampleReadOnly
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	var grantID string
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
		return tx.DeleteVenusProject(ctx, id)
	})
	if err == nil && grantID != "" {
		s.revokeSoon(grantID)
	}
	return err
}

// SweepVenus does what two minutes without a 报到 means
// (docs/specs/venus.md#网页报到): an importing project is dropped, a
// pending one loses the files not read yet and keeps the rest, or is
// dropped when none is left, and an uploading one is interrupted.
func (s *Store) SweepVenus(ctx context.Context) error {
	cutoff := s.now().Add(-VenusReportTimeout)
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
	return errors.Join(errs...)
}

func (s *Store) sweepVenus(ctx context.Context, owner, id string, cutoff time.Time) error {
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		// A 报到 may have come since the sweep looked.
		if project.row.Reported.After(cutoff) {
			return nil
		}
		switch project.state() {
		case domain.VenusImporting:
			return tx.DeleteVenusProject(ctx, id)
		case domain.VenusPending:
			if project.allRead() {
				return nil
			}
			project.dropFiles(func(file db.VenusFileRow) bool { return !file.Read })
			if err := dropIfEmpty(ctx, tx, project); errors.Is(err, errVenusDropped) {
				return nil
			} else if err != nil {
				return err
			}
		case domain.VenusUploading:
			project.row.State = string(domain.VenusUploadInterrupted)
		default:
			return nil
		}
		project.row.Updated = s.now()
		return s.keepVenus(ctx, tx, project)
	})
}

// sweepVenusEvery sweeps every VenusSweepInterval until ctx ends.
func (s *Store) sweepVenusEvery(ctx context.Context) {
	ticker := time.NewTicker(VenusSweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := s.SweepVenus(ctx); err != nil && ctx.Err() == nil {
				s.logger.WarnContext(ctx, "sweeping Venus projects failed", "error", err)
			}
		}
	}
}
