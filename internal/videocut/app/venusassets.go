package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Venus's uploads (docs/architecture/venus-start-prepare.md, 开始生成后用
// tus 把原片传进相册): once 开始生成 is asked for, the browser uploads the
// selected files to the member's photo library and gives each video to the
// project. A project holds one photo grant (ADR 0038): registered with the
// member's session as its first video arrives, and added to with each, so
// that it names only the videos the project was given. Deleting the
// project revokes it; the videos stay in the library.

// venusAnalysisRunning is a video's analysis once it was given.
const venusAnalysisRunning = "running"

// MaxVenusAssetID bounds a video's id (POST .../assets).
const MaxVenusAssetID = 64

// AddVenusAsset gives owner's project id the video assetID uploaded from its
// file fileID (without, one added on the film page: addCutVenusAsset),
// while uploading or upload_interrupted: interrupted, the video
// is kept and the state waits for ResumeVenus. Once every selected file's
// video arrived while uploading, the project is queued or generating. The
// same requestKey again answers the same video. It counts as a 报到.
func (s *Store) AddVenusAsset(ctx context.Context, owner, session, id, requestKey, assetID, fileID string) (domain.VenusAsset, error) {
	return s.AddVenusAssetWithTransfer(ctx, owner, session, id, requestKey, assetID, fileID, "")
}

// AddVenusAssetWithTransfer accepts older browser source hints. The photo
// service receipt determines where and how much was actually transferred.
func (s *Store) AddVenusAssetWithTransfer(ctx context.Context, owner, session, id, requestKey, assetID, fileID, source string) (domain.VenusAsset, error) {
	if source != "" && (fileID == "" || source != "album" && source != "tus") {
		return domain.VenusAsset{}, domain.ErrInvalid
	}
	asset, err := s.addVenusAsset(ctx, owner, session, id, requestKey, assetID, fileID)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	// How its proxy stands, as for one the project had (#934); venusAsset
	// said pending.
	proxy, err := s.db.VenusProxy(ctx, id, asset.AssetID)
	switch {
	case err == nil:
		asset.Proxy = proxy.State
	case !errors.Is(err, db.ErrNotFound):
		return domain.VenusAsset{}, err
	}
	return asset, nil
}

func (s *Store) addVenusAsset(ctx context.Context, owner, session, id, requestKey, assetID, fileID string) (domain.VenusAsset, error) {
	if !printable(requestKey, MaxRequestKey) || !printable(assetID, MaxVenusAssetID) {
		return domain.VenusAsset{}, domain.ErrInvalid
	}
	if id == VenusSampleID {
		return domain.VenusAsset{}, domain.ErrSampleReadOnly
	}
	if fileID == "" {
		return s.addCutVenusAsset(ctx, owner, session, id, requestKey, assetID)
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	defer unlock()
	project, err := s.readVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	request := "asset:" + fileID + ":" + assetID
	// The same video for the same file again answers it, for this project only.
	if made, err := requestMade(ctx, s.db, owner, requestKey, request); err != nil {
		return domain.VenusAsset{}, err
	} else if made != "" {
		if file, err := project.file(fileID); made == id && err == nil && file.AssetID == assetID {
			return venusAsset(*file), nil
		}
		return domain.VenusAsset{}, domain.ErrConflict
	}
	if err := project.in(domain.VenusUploading, domain.VenusUploadInterrupted); err != nil {
		return domain.VenusAsset{}, err
	}
	file, err := project.file(fileID)
	if err != nil || !file.Selected || file.ReadFailed {
		return domain.VenusAsset{}, domain.ErrInvalid
	}
	// A file has one video: the same again, as from another tab, is the one
	// given, and still a 报到; another is a conflict, and the grant takes
	// nothing more.
	if file.AssetID == assetID {
		// Uploading or interrupted here, never importing: it cannot have lapsed.
		now := s.now()
		if err := s.db.ReportVenus(ctx, owner, id, now, now.Add(-VenusReportTimeout), now.Add(-VenusUploadTimeout)); err != nil {
			return domain.VenusAsset{}, err
		}
		return venusAsset(*file), nil
	} else if file.AssetID != "" {
		return domain.VenusAsset{}, domain.ErrConflict
	}
	grantID, asset, err := s.grantVenusVideo(ctx, session, project, assetID)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	transfer := s.venusUploadReceipt(ctx, grantID, assetID, *file)
	var answer domain.VenusAsset
	var uploading bool
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if err := project.in(domain.VenusUploading, domain.VenusUploadInterrupted); err != nil {
			return err
		}
		now := s.now()
		if venusUploadExpired(project.row, now) {
			project.row.State = string(domain.VenusUploadInterrupted)
		}
		file, err := project.file(fileID)
		if err != nil {
			return err
		}
		// The content it was given as: a job's snapshot names it by it (J1).
		file.AssetID, file.ObjectID, file.AssetAdded, file.AnalysisStarted, file.Analysis = assetID, asset.ObjectID, now, now, venusAnalysisRunning
		if asset.Duration > 0 {
			file.Duration = &asset.Duration
		}
		if asset.Width > 0 && asset.Height > 0 {
			file.Width, file.Height = &asset.Width, &asset.Height
		}
		project.row.GrantID = grantID
		// Its proxy is made from now on, once for the project however many
		// of its files were given it (#934).
		if err := tx.AddVenusProxy(ctx, id, assetID, asset.ObjectID, now); err != nil {
			return err
		}
		// A 报到; updatedAt stays: the upload is the server's progress, not
		// the member's change (#770).
		project.row.Reported = now
		if err := s.arrived(ctx, tx, project); err != nil {
			return err
		}
		if err := tx.AddVenusRequest(ctx, owner, requestKey, request, id); err != nil {
			return err
		}
		if err := s.recordUploadFile(ctx, tx, project, transfer); err != nil {
			return err
		}
		answer = venusAsset(*file)
		if asset.TakenAt != nil {
			taken := *asset.TakenAt
			answer.TakenAt = &taken
		}
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		uploading = project.state() == domain.VenusUploading
		if uploading {
			s.noteUploadProgress(project.row, nil, now)
		}
		// The last video made it generating: its job, built once that video
		// is kept, so that the snapshot holds it (#852, 注意先后).
		if project.state() == domain.VenusGenerating {
			return s.venusJobFor(ctx, tx, id)
		}
		return nil
	})
	if err != nil {
		return domain.VenusAsset{}, err
	}
	if !uploading {
		// A late video counts as progress once it has been kept, so the
		// interrupted upload can resume even with the same byte count.
		s.forgetUploadProgress(id)
	}
	s.wakeJobs()
	s.wakeProxies()
	// Analysing starts now; the generating that waits for it asks again.
	if err := s.grants.Analyze(ctx, grantID, []string{assetID}, false); err != nil {
		s.logger.WarnContext(ctx, "asking for a Venus video's analysis failed", "project", id, "error", err)
	}
	return answer, nil
}

// addCutVenusAsset gives owner's project id, made (ready or exported), a
// video the member added on the film page (M7-4 本机文件, #880; the user's
// decision of 12-05): kept as a file of the project that is not of its
// list (added_on_cut), never selected, so generating leaves it out; its
// analysis starts now and the sweep moves it on. Once done, a place edit
// reads its cards from the photo library (editSources). One the project
// was given already answers as it is. The same requestKey again answers
// the same video. Not a 报到: a made project does not lapse.
func (s *Store) addCutVenusAsset(ctx context.Context, owner, session, id, requestKey, assetID string) (domain.VenusAsset, error) {
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	defer unlock()
	project, err := s.readVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	request := "asset::" + assetID
	if made, err := requestMade(ctx, s.db, owner, requestKey, request); err != nil {
		return domain.VenusAsset{}, err
	} else if made != "" {
		if file := project.video(assetID); made == id && file != nil {
			return venusAsset(*file), nil
		}
		return domain.VenusAsset{}, domain.ErrConflict
	}
	if err := project.in(domain.VenusReady, domain.VenusExported); err != nil {
		return domain.VenusAsset{}, err
	}
	// Already the project's, imported or added: the page waits for its
	// analysis and puts it in as it would this one.
	if file := project.video(assetID); file != nil {
		return venusAsset(*file), nil
	}
	if len(project.files) >= domain.MaxVenusFiles {
		return domain.VenusAsset{}, domain.ErrTooManyFiles
	}
	grantID, asset, err := s.grantVenusVideo(ctx, session, project, assetID)
	if err != nil {
		return domain.VenusAsset{}, err
	}
	var answer domain.VenusAsset
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if err := project.in(domain.VenusReady, domain.VenusExported); err != nil {
			return err
		}
		now := s.now()
		// The list's unique name, size and time: the video's id, and the
		// moment it was added, which no imported file has.
		file := db.VenusFileRow{ID: newID("file"), Name: assetID, ModifiedAt: now.UTC(), Read: true, AssetID: assetID,
			ObjectID: asset.ObjectID, AssetAdded: now, AnalysisStarted: now, Analysis: venusAnalysisRunning, AddedOnCut: true}
		if asset.Duration > 0 {
			file.Duration = &asset.Duration
		}
		if asset.Width > 0 && asset.Height > 0 {
			file.Width, file.Height = &asset.Width, &asset.Height
		}
		if asset.TakenAt != nil {
			file.TakenAt = asset.TakenAt.UTC().Format(time.RFC3339)
		}
		project.files = append(project.files, file)
		project.row.GrantID = grantID
		if err := tx.AddVenusProxy(ctx, id, assetID, asset.ObjectID, now); err != nil {
			return err
		}
		if err := tx.AddVenusRequest(ctx, owner, requestKey, request, id); err != nil {
			return err
		}
		answer = venusAsset(file)
		if asset.TakenAt != nil {
			taken := *asset.TakenAt
			answer.TakenAt = &taken
		}
		return s.keepVenus(ctx, tx, project)
	})
	if err != nil {
		return domain.VenusAsset{}, err
	}
	s.wakeProxies()
	if err := s.grants.Analyze(ctx, grantID, []string{assetID}, false); err != nil {
		// The sweep asks for a stage the library has not queued.
		s.logger.WarnContext(ctx, "asking for an added Venus video's analysis failed", "project", id, "error", err)
	}
	return answer, nil
}

// video is the project's file given assetID, nil when none was.
func (p *venusProject) video(assetID string) *db.VenusFileRow {
	for i := range p.files {
		if p.files[i].AssetID == assetID {
			return &p.files[i]
		}
	}
	return nil
}

// ResumeVenus takes owner's interrupted project id back to uploading, or
// on to queued or generating when every selected file's video arrived
// meanwhile. It counts as a 报到.
func (s *Store) ResumeVenus(ctx context.Context, owner, id string) (domain.VenusProject, error) {
	return s.ResumeVenusRequest(ctx, owner, id, VenusResumeRequest{})
}

// ResumeVenusWithKey is the bodyless resume used by older callers.
func (s *Store) ResumeVenusWithKey(ctx context.Context, owner, id, requestKey string) (domain.VenusProject, error) {
	return s.ResumeVenusRequest(ctx, owner, id, VenusResumeRequest{Key: requestKey})
}

// ResumeVenusWithFiles reconciles explicitly reselected files.
func (s *Store) ResumeVenusWithFiles(ctx context.Context, owner, id string, selection *domain.VenusResumeFiles) (domain.VenusProject, error) {
	return s.ResumeVenusRequest(ctx, owner, id, VenusResumeRequest{Selection: selection})
}

type VenusResumeRequest struct {
	Key             string
	ExpectedAttempt *int64
	Selection       *domain.VenusResumeFiles
	Sent            *int64 `json:"-"`
}

// ResumeVenusRequest checks an optional old attempt and applies an optional
// selection atomically with claiming the slot. Replays of a request key
// answer only that admission, with no renewal or new changes.
func (s *Store) ResumeVenusRequest(ctx context.Context, owner, id string, request VenusResumeRequest) (domain.VenusProject, error) {
	prefix, err := resumeAdmissionPrefix(id, request)
	if err != nil {
		return domain.VenusProject{}, err
	}
	if request.Sent != nil && *request.Sent < 0 {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	requestKey := request.Key
	// The job is built once the project is kept, so that its snapshot reads
	// every video, those given while it was interrupted too (#852).
	answer, err := s.changeVenusThen(ctx, owner, id, true, func(tx *db.Tx, project *venusProject) error {
		if replay, err := uploadAdmissionMade(ctx, tx, project, requestKey, prefix); err != nil {
			return err
		} else if replay {
			return errVenusUnchanged
		}
		if now := s.now(); venusUploadExpired(project.row, now) {
			if err := s.expireVenusUploads(ctx, tx, now); err != nil {
				return err
			}
			project.row.State = string(domain.VenusUploadInterrupted)
			project.previousState = domain.VenusUploadInterrupted
		}
		if err := project.in(domain.VenusUploadInterrupted); err != nil {
			return err
		}
		if request.ExpectedAttempt != nil && *request.ExpectedAttempt != project.row.UploadAttempt {
			return domain.ErrProjectState
		}
		if request.ExpectedAttempt != nil && request.Selection == nil && project.hasPendingUploads() &&
			s.uploadResumeWaiting(project.row, request.Sent) {
			return domain.ErrVenusUploadStalled
		}
		if request.Selection != nil {
			if err := project.applyResumeFiles(*request.Selection); err != nil {
				return err
			}
		}
		if err := s.startVenusUpload(ctx, tx, project); err != nil {
			return err
		}
		if requestKey != "" {
			return tx.AddVenusRequest(ctx, owner, requestKey, admission(prefix, project.row.UploadAttempt), id)
		}
		return nil
	}, func(tx *db.Tx, project *venusProject) error {
		if project.state() != domain.VenusGenerating {
			return nil
		}
		return s.venusJobFor(ctx, tx, id)
	})
	if err == nil {
		s.wakeJobs()
	}
	return answer, err
}

func resumeAdmissionPrefix(id string, request VenusResumeRequest) (string, error) {
	if request.Key == "" {
		return "", nil
	}
	if !printable(request.Key, MaxRequestKey) {
		return "", domain.ErrInvalid
	}
	content, err := json.Marshal(request)
	if err != nil {
		return "", domain.ErrInvalid
	}
	return fmt.Sprintf("resume:%s:%x:", id, sha256.Sum256(content)), nil
}

// admission is the request record of an upload admitted as attempt.
func admission(prefix string, attempt int64) string {
	return prefix + strconv.FormatInt(attempt, 10)
}

// legacyGenerate is whether made is a generate record kept before records
// bound an upload attempt.
func legacyGenerate(made, prefix string) bool {
	return strings.HasPrefix(prefix, "generate:") && made == strings.TrimSuffix(prefix, ":")
}

// uploadAdmissionMade recovers a recorded admission only while its attempt
// is still the project's current one, without replaying an upload mutation.
func uploadAdmissionMade(ctx context.Context, q venusRequests, project *venusProject, key, prefix string) (bool, error) {
	if key == "" {
		return false, nil
	}
	made, id, err := q.VenusRequest(ctx, project.row.Owner, key)
	switch {
	case errors.Is(err, db.ErrNotFound):
		return false, nil
	case err != nil:
		return false, err
	case id != project.row.ID:
		return false, domain.ErrConflict
	case made == admission(prefix, project.row.UploadAttempt):
		return true, nil
	case legacyGenerate(made, prefix):
		// Old records did not bind an upload attempt. They may replay
		// the film state, but cannot prove ownership of a live upload.
		if project.state() != domain.VenusUploading {
			return true, nil
		}
		return false, domain.ErrProjectState
	case strings.HasPrefix(made, prefix):
		return false, domain.ErrProjectState
	default:
		return false, domain.ErrConflict
	}
}

var errNoUploadAdmission = errors.New("upload request has not been admitted")

// ReplayVenusGenerate recovers the generating tab's own recorded admission
// before registering any new planning grant.
func (s *Store) ReplayVenusGenerate(ctx context.Context, owner, id, key string) (domain.VenusProject, bool, error) {
	if !printable(key, MaxRequestKey) {
		return domain.VenusProject{}, false, domain.ErrInvalid
	}
	return s.replayVenusUpload(ctx, owner, id, key, generateAdmissionPrefix(id))
}

// ReplayVenusResume reads a known admission before planning grant registration.
// A missing key or an unrecorded request does not change anything.
func (s *Store) ReplayVenusResume(ctx context.Context, owner, id string, request VenusResumeRequest) (domain.VenusProject, bool, error) {
	if request.Key == "" {
		return domain.VenusProject{}, false, nil
	}
	prefix, err := resumeAdmissionPrefix(id, request)
	if err != nil {
		return domain.VenusProject{}, false, err
	}
	return s.replayVenusUpload(ctx, owner, id, request.Key, prefix)
}

func (s *Store) replayVenusUpload(ctx context.Context, owner, id, key, prefix string) (domain.VenusProject, bool, error) {
	// Unrecorded requests require a grant even if their project is gone.
	// Historic generate requests lack a bound attempt and use the normal route.
	made, _, err := s.db.VenusRequest(ctx, owner, key)
	switch {
	case errors.Is(err, db.ErrNotFound):
		return domain.VenusProject{}, false, nil
	case err != nil:
		return domain.VenusProject{}, false, err
	case legacyGenerate(made, prefix):
		return domain.VenusProject{}, false, nil
	}
	project, err := s.changeVenus(ctx, owner, id, false, func(tx *db.Tx, project *venusProject) error {
		replayed, err := uploadAdmissionMade(ctx, tx, project, key, prefix)
		switch {
		case err != nil:
			return err
		case replayed:
			return errVenusUnchanged
		default:
			return errNoUploadAdmission
		}
	})
	if errors.Is(err, errNoUploadAdmission) {
		return domain.VenusProject{}, false, nil
	}
	return project, err == nil, err
}

// applyResumeFiles takes a complete account of the outstanding selection.
// An original handed in while the chooser was open still counts and is
// always kept. An incomplete or stale account leaves the list untouched.
func (p *venusProject) applyResumeFiles(selection domain.VenusResumeFiles) error {
	if selection.UploadAttempt == nil || selection.AvailableFileIDs == nil || selection.MissingFileIDs == nil ||
		len(selection.AvailableFileIDs)+len(selection.MissingFileIDs) > domain.MaxVenusFiles ||
		len(selection.AdditionalFiles) > domain.MaxVenusFiles {
		return domain.ErrInvalid
	}
	if *selection.UploadAttempt != p.row.UploadAttempt {
		return domain.ErrProjectState
	}
	missing := make(map[string]bool, len(selection.AvailableFileIDs)+len(selection.MissingFileIDs))
	for _, id := range selection.AvailableFileIDs {
		if _, duplicate := missing[id]; duplicate {
			return domain.ErrInvalid
		}
		missing[id] = false
	}
	for _, id := range selection.MissingFileIDs {
		if _, duplicate := missing[id]; duplicate {
			return domain.ErrInvalid
		}
		missing[id] = true
	}
	kept := 0
	for i := range p.files {
		file := &p.files[i]
		if !file.Selected || file.ReadFailed {
			continue
		}
		skip, reported := missing[file.ID]
		delete(missing, file.ID)
		switch {
		case file.AssetID != "":
			kept++
		case !reported:
			return domain.ErrProjectState
		case skip:
			if file.Starred {
				return domain.ErrInvalid
			}
			file.MissingOnResume = true
			file.Selected = false
		default:
			kept++
		}
	}
	if len(missing) > 0 {
		return domain.ErrProjectState
	}
	if kept == 0 {
		return domain.ErrNothingSelected
	}
	if len(selection.AdditionalFiles) == 0 {
		return nil
	}
	if err := checkVenusFiles(selection.AdditionalFiles); err != nil {
		return err
	}
	for _, local := range selection.AdditionalFiles {
		if !local.Read || local.ReadFailed || local.NASAssetID != "" {
			return domain.ErrInvalid
		}
		for _, file := range p.files {
			if local.Same(file.Name, file.Size, file.ModifiedAt) {
				return domain.ErrInvalid
			}
		}
		if err := p.put([]domain.VenusLocalFile{local}); err != nil {
			return err
		}
	}
	return nil
}

// startVenusUpload takes project to uploading, in the write transaction
// that keeps it: on to generating or queued when its selected files' videos
// all arrived, else into the NAS's one upload slot as a new upload attempt,
// refused while another project's upload is live (#952 P1-1).
func (s *Store) startVenusUpload(ctx context.Context, tx *db.Tx, project *venusProject) error {
	project.row.State = string(domain.VenusUploading)
	if err := s.arrived(ctx, tx, project); err != nil {
		return err
	}
	if project.state() != domain.VenusUploading {
		return nil
	}
	now := s.now()
	cutoff := now.Add(-VenusUploadTimeout)
	if err := s.expireVenusUploads(ctx, tx, now); err != nil {
		return err
	}
	busy, err := tx.VenusUploading(ctx, project.row.ID, cutoff)
	if err != nil {
		return err
	}
	if busy {
		return domain.ErrVenusUploadBusy
	}
	project.row.UploadAttempt, err = tx.StartVenusUpload(ctx, project.row.ID)
	return err
}

// arrived moves an uploading project whose selected files' videos have all
// arrived on: generating, or queued while another project is, any member's:
// the NAS makes one film at a time (#709 D13). Only a project that
// still has files to upload needs the separate upload slot (#952 P1-1).
func (s *Store) arrived(ctx context.Context, tx *db.Tx, project *venusProject) error {
	if project.state() != domain.VenusUploading || project.hasPendingUploads() {
		return nil
	}
	busy, err := tx.VenusGenerating(ctx, project.row.ID)
	if err != nil {
		return err
	}
	project.row.State = string(domain.VenusGenerating)
	if busy {
		// The queue goes by when it was queued (#852, 排队顺序用 queued_at).
		now := s.now()
		project.row.State, project.row.QueuedAt = string(domain.VenusQueued), &now
	}
	return nil
}

func (p *venusProject) hasPendingUploads() bool {
	for _, file := range p.files {
		if file.Selected && !file.ReadFailed && file.AssetID == "" {
			return true
		}
	}
	return false
}

// holds reports whether one of the project's files was given assetID.
func (p *venusProject) holds(assetID string) bool {
	for _, file := range p.files {
		if file.AssetID == assetID {
			return true
		}
	}
	return false
}

// venusAsset is file's video as the contract has it: one added on the film
// page is of no file of the list. Its proxy is pending, as for a video with
// no row in venus_proxies yet: the callers that read the row say how it
// stands (#934).
func venusAsset(file db.VenusFileRow) domain.VenusAsset {
	asset := domain.VenusAsset{AssetID: file.AssetID, FileID: file.ID, Analysis: file.Analysis, Proxy: db.ProxyPending,
		Duration: file.Duration, Width: file.Width, Height: file.Height, AddedAt: file.AssetAdded}
	// When it was shot, as the list keeps it (RFC 3339 with the offset it was
	// told with): 已导入素材 (M7-4) lays the videos out by the day shot.
	if taken, err := time.Parse(time.RFC3339, file.TakenAt); err == nil {
		asset.TakenAt = &taken
	}
	if file.AddedOnCut {
		asset.FileID = ""
	}
	return asset
}
