package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The built-in catalog (docs/architecture/venus-start-prepare.md, 设置与曲库)
// is installed in catalog/ under the store's root: catalog.json and the
// songs' files beside it (docs/runbooks/install-videocut-catalog.md). It is read
// when the store opens; without one, or with one that is not valid, VideoCut
// serves no catalog and new projects start without a song.

// CatalogDir is where the catalog is installed under the store's root.
const CatalogDir = "catalog"

// CatalogFile is the catalog's list in CatalogDir.
const CatalogFile = "catalog.json"

// maxCatalogBytes bounds catalog.json: twenty songs' structures, each a
// few thousand beats.
const maxCatalogBytes = 8 << 20

// loadCatalog reads the catalog installed in dir; a missing one is nil
// without an error.
func loadCatalog(dir string) (*domain.VenusSongs, error) {
	file, err := os.Open(filepath.Join(dir, CatalogFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxCatalogBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxCatalogBytes {
		return nil, fmt.Errorf("%w: %s is larger than %d bytes", domain.ErrVenusCatalog, CatalogFile, maxCatalogBytes)
	}
	var installed domain.VenusCatalogFile
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&installed); err != nil {
		return nil, fmt.Errorf("%w: %w", domain.ErrVenusCatalog, err)
	}
	songs, err := domain.NewVenusSongs(installed)
	if err != nil {
		return nil, err
	}
	for _, song := range installed.Songs {
		info, err := os.Stat(filepath.Join(dir, song.File))
		if err != nil || !info.Mode().IsRegular() || info.Size() > domain.VenusMaxSongBytes {
			return nil, fmt.Errorf("%w: song %q has no file %s of at most 100 MiB", domain.ErrVenusCatalog, song.ID, song.File)
		}
	}
	return songs, nil
}

// VenusCatalog is the catalog (GET /catalog).
func (s *Store) VenusCatalog() (domain.VenusCatalog, error) {
	if s.catalog == nil {
		return domain.VenusCatalog{}, domain.ErrCatalogUnavailable
	}
	return s.catalog.Catalog(), nil
}

// CatalogAudio is a song's file to listen to. Tag names the song, so that
// a song served under the same address as another is not taken for it.
type CatalogAudio struct {
	File        *os.File
	ContentType string
	Tag         string
	// seconds is how long the song is, by its header.
	seconds float64
	// playback is where an imported song's copy to play is (venusplayback.go);
	// a catalog's song has its own, "" here.
	playback string
}

// OpenCatalogSong opens a song of the catalog, as installed; the caller
// closes it. ListenCatalogSong is what a browser plays (试听).
func (s *Store) OpenCatalogSong(id string) (CatalogAudio, error) {
	song, ok := s.catalog.Song(id)
	if !ok {
		return CatalogAudio{}, domain.ErrNotFound
	}
	file, err := os.Open(filepath.Join(s.root, CatalogDir, song.File))
	if err != nil {
		return CatalogAudio{}, err
	}
	return CatalogAudio{File: file, ContentType: audioType(song.File), Tag: "catalog-" + song.ID, seconds: song.Duration}, nil
}

// audioType is the media type of a song's file by its extension.
func audioType(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".mp3":
		return "audio/mpeg"
	case ".m4a":
		return "audio/mp4"
	case ".wav":
		return "audio/wav"
	case ".flac":
		return "audio/flac"
	default:
		return "application/octet-stream"
	}
}

// newVenusSettings are a new project's settings: the catalog's defaults,
// its first song when there is a catalog. keepVenus gives them the length.
func (s *Store) newVenusSettings() domain.VenusSettings {
	settings := domain.DefaultVenusSettings()
	settings.AspectMode = venusAspectManual
	if s.catalog != nil {
		settings.Song = s.catalog.Initial().ProjectSong()
	}
	return settings
}

// VenusSettingsChange is what PATCH .../settings changes; nil leaves it.
type VenusSettingsChange struct {
	Name        *string `json:"name,omitempty"`
	Aspect      *string `json:"aspect,omitempty"`
	AspectMode  *string `json:"aspectMode,omitempty"`
	Style       *string `json:"style,omitempty"`
	StyleText   *string `json:"styleText,omitempty"`
	BuiltinSong *string `json:"builtinSong,omitempty"`
	// Length and LengthMode change as Aspect and AspectMode do.
	Length     *domain.VenusLength `json:"length,omitempty"`
	LengthMode *string             `json:"lengthMode,omitempty"`
}

// MaxVenusStyleText bounds 自定义's words (M4-4): they go whole into the
// planning prompt (domain.VenusStylePrompt), so a sentence or two, as the
// user decided on 2026-12-02 (#778).
const MaxVenusStyleText = 100

// check reports whether the change is one the contract allows.
func (c VenusSettingsChange) check(catalog *domain.VenusSongs) error {
	if c.Name != nil {
		if c != (VenusSettingsChange{Name: c.Name}) || !validText(*c.Name, domain.MaxVenusProjectName) ||
			strings.TrimSpace(*c.Name) == "" || strings.ContainsAny(*c.Name, "\r\n") {
			return domain.ErrInvalid
		}
		return nil
	}
	if c.Aspect == nil && c.AspectMode == nil && c.Style == nil && c.StyleText == nil && c.BuiltinSong == nil &&
		c.Length == nil && c.LengthMode == nil {
		return domain.ErrInvalid
	}
	if c.Aspect != nil && *c.Aspect != domain.VenusLandscape && *c.Aspect != domain.VenusPortrait {
		return domain.ErrInvalid
	}
	if c.AspectMode != nil && *c.AspectMode != domain.VenusAspectAuto && *c.AspectMode != venusAspectManual {
		return domain.ErrInvalid
	}
	// An aspect is chosen by hand: with auto the server sets it.
	if c.Aspect != nil && c.AspectMode != nil && *c.AspectMode == domain.VenusAspectAuto {
		return domain.ErrInvalid
	}
	if c.Length != nil && !c.Length.Known() {
		return domain.ErrInvalid
	}
	if c.LengthMode != nil && *c.LengthMode != domain.VenusLengthAuto && *c.LengthMode != domain.VenusLengthManual {
		return domain.ErrInvalid
	}
	// As the aspect, a length is chosen by hand.
	if c.Length != nil && c.LengthMode != nil && *c.LengthMode == domain.VenusLengthAuto {
		return domain.ErrInvalid
	}
	if c.Style != nil && !domain.VenusStyle(*c.Style) {
		return domain.ErrInvalid
	}
	if c.StyleText != nil && !validText(*c.StyleText, MaxVenusStyleText) {
		return domain.ErrInvalid
	}
	if c.BuiltinSong != nil {
		if _, ok := catalog.Song(*c.BuiltinSong); !ok {
			return domain.ErrInvalid
		}
	}
	return nil
}

const venusAspectManual = "manual"

// SetVenusSettings changes owner's project id's settings while it is
// importing or pending, saved as they change (M4). Choosing an aspect or a
// length makes it manual; making it automatic again sets it by the
// selection (keepVenus). From
// uploading on the settings are the snapshot generating took, and nothing
// changes them but the server, which puts the song before in place of an
// imported song found unusable (replaceUnusable; PRD v0.5 3.4).
func (s *Store) SetVenusSettings(ctx context.Context, owner, id string, change VenusSettingsChange) (domain.VenusProject, error) {
	if err := change.check(s.catalog); err != nil {
		return domain.VenusProject{}, err
	}
	released := false
	project, err := s.changeVenus(ctx, owner, id, false, func(_ *db.Tx, project *venusProject) error {
		// A rename changes only the project label, never the task snapshot.
		if change.Name != nil {
			name := strings.TrimSpace(*change.Name)
			if project.row.Name == name && project.naming == "" {
				return errVenusUnchanged
			}
			project.row.Name, project.naming = name, ""
			return nil
		}
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		old := project.settings
		project.settingsChangedFrom = &old
		settings := &project.settings
		if change.Aspect != nil {
			settings.Aspect, settings.AspectMode = *change.Aspect, venusAspectManual
		}
		if change.AspectMode != nil {
			settings.AspectMode = *change.AspectMode
		}
		if change.Length != nil {
			settings.Length, settings.LengthMode = *change.Length, domain.VenusLengthManual
		}
		if change.LengthMode != nil {
			settings.LengthMode = *change.LengthMode
		}
		if change.Style != nil {
			settings.Style = *change.Style
		}
		if change.StyleText != nil {
			settings.StyleText = *change.StyleText
		}
		if change.BuiltinSong != nil {
			released = settings.Song != nil && settings.Song.Source == domain.VenusSongImported
			song, _ := s.catalog.Song(*change.BuiltinSong)
			settings.Song = song.ProjectSong()
			// The song before matters only while one is imported.
			project.before = ""
		}
		return nil
	})
	if err == nil && released {
		// The imported song before goes unless something else uses it.
		s.releaseSong(ctx, owner)
	}
	return project, err
}

// venusSongReplaceable are the states the server puts the song before in
// place of an imported song found unusable in: from asking to generate until the film is made, failed
// included, so that a retry goes on with a song it can use. A film made, or
// being exported, keeps the song it was made with.
var venusSongReplaceable = []domain.VenusState{domain.VenusUploading, domain.VenusUploadInterrupted, domain.VenusQueued,
	domain.VenusGenerating, domain.VenusFailed}

// replaceUnusable puts the catalog's song chosen before the import in place
// of an imported song found unusable after generating was asked for (PRD
// v0.5 3.4 and M4-1: 导入的歌识别不到节拍，已改用「」), the catalog's first
// when the catalog no longer has it. The project goes on in its state and
// the song says which it replaced. Without a catalog the song stays as it
// is, and arranging the film will have to say what then. It reports
// whether the song changed; the caller keeps the project.
func (s *Store) replaceUnusable(project *venusProject) bool {
	song := project.settings.Song
	if song == nil || song.Source != domain.VenusSongImported || song.Status != domain.VenusSongUnusable ||
		project.in(venusSongReplaceable...) != nil || s.catalog == nil {
		return false
	}
	found, ok := s.catalog.Song(project.before)
	if !ok {
		found = s.catalog.Initial()
	}
	imported := song.Title
	project.settings.Song = found.ProjectSong()
	project.settings.Song.Replaced = &domain.VenusReplacedSong{Title: imported}
	project.before = ""
	return true
}

// replaceUnusableSongs puts the song before in place of every imported song
// found unusable after generating was asked for (replaceUnusable). It runs
// when a song's analysis is recorded, which is when one is found unusable,
// and with every sweep, for what a restart in between or a catalog
// installed since leaves.
func (s *Store) replaceUnusableSongs(ctx context.Context) error {
	due, err := s.db.VenusImportedAfterGenerating(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, pair := range due {
		if err := s.replaceUnusableSong(ctx, pair[0], pair[1]); err != nil {
			errs = append(errs, fmt.Errorf("project %s: %w", pair[1], err))
		}
	}
	return errors.Join(errs...)
}

func (s *Store) replaceUnusableSong(ctx context.Context, owner, id string) error {
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	replaced := false
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.readVenus(ctx, tx, owner, id)
		if errors.Is(err, domain.ErrNotFound) {
			// Deleted since it was listed.
			return nil
		}
		if err != nil || !s.replaceUnusable(project) {
			return err
		}
		replaced = true
		// The server's doing, not the member's: updatedAt stays.
		return s.keepVenus(ctx, tx, project)
	})
	if err == nil && replaced {
		// The imported song goes unless something else uses it.
		s.releaseSong(ctx, owner)
	}
	return err
}
