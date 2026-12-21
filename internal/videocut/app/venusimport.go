package app

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// A song imported from the browser (M4-1 导入; docs/specs/venus-start-prepare.md,
// 配乐): kept as the first version keeps the songs it copies, by content,
// and analysed in the background by allin1 (AnalyzeSongs). Venus needs only
// the structure: the film is cut to the verse and chorus (VenusFilmSpan),
// so the song is ready once allin1 found them, and unusable when it found
// no downbeats or the song could not be analysed. The compute Worker's
// excerpt, which the first version's films follow, plays no part.

// ImportVenusSong makes body, a file named name, owner's project id's song
// while it is importing or pending. A file over 100 MiB is ErrSongTooLarge,
// one shorter than 30 seconds or longer than 8 minutes ErrSongLength, one
// without audio ErrNotAudio. The imported song before goes unless
// something else uses it; the catalog's song chosen before is remembered
// (venusProject.before), for when this one is found unusable after
// generating was asked for (replaceUnusable).
func (s *Store) ImportVenusSong(ctx context.Context, owner, id, name string, body io.Reader) (domain.VenusProject, error) {
	if name == "" || !validText(name, domain.MaxVenusFileName) {
		return domain.VenusProject{}, domain.ErrInvalid
	}
	if id == VenusSampleID {
		return domain.VenusProject{}, domain.ErrSampleReadOnly
	}
	// Refused before the song streams in where the state does not allow it.
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.VenusProject{}, err
	}
	if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
		return domain.VenusProject{}, err
	}
	file, sha, err := s.receive(body)
	if err != nil {
		return domain.VenusProject{}, err
	}
	defer func() { _ = file.Close() }()
	duration, err := s.probeSong(ctx, file)
	if err != nil {
		return domain.VenusProject{}, errors.Join(err, os.Remove(file.Name()))
	}
	title := venusSongTitle(name)
	contentType := audioType(name)
	if contentType == "application/octet-stream" {
		// Sent as FLAC, decoded, as the first version sends songs it
		// cannot name.
		contentType = ""
	}
	unlock, err := s.members.Lock(ctx, owner)
	if err != nil {
		return domain.VenusProject{}, errors.Join(err, os.Remove(file.Name()))
	}
	defer unlock()
	s.songs.Lock()
	defer s.songs.Unlock()
	if err := s.keep(file, sha); err != nil {
		return domain.VenusProject{}, errors.Join(err, os.Remove(file.Name()))
	}
	var answer domain.VenusProject
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		project, err := s.liveVenus(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if err := project.in(domain.VenusImporting, domain.VenusPending); err != nil {
			return err
		}
		songID, err := s.songRowFor(ctx, tx, owner, sha, title, contentType, duration)
		if err != nil {
			return err
		}
		// The catalog's song before, kept over imports one after another;
		// the catalog's first when there was none.
		if before := project.settings.Song; before != nil && before.Source == domain.VenusSongBuiltin {
			project.before = before.ID
		} else if project.before == "" && s.catalog != nil {
			project.before = s.catalog.Initial().ID
		}
		length := duration
		old := project.settings
		project.settingsChangedFrom = &old
		project.settings.Song = &domain.VenusSong{Source: domain.VenusSongImported, ID: songID, Title: title,
			Duration: &length, Status: domain.VenusSongAnalysing}
		project.settings.FilmDuration = nil
		project.row.Updated = s.now()
		if err := s.keepVenus(ctx, tx, project); err != nil {
			return err
		}
		if err := tx.ForgetUnusedSongs(ctx, owner); err != nil {
			return err
		}
		// What allin1 found already for the same content shows at once.
		if err := s.importedSong(ctx, tx, project); err != nil {
			return err
		}
		answer, err = project.answerWithUploadSlot(ctx, tx)
		return err
	})
	// The copy kept above is no song's when the project changed meanwhile,
	// as when another tab asked to generate while the song streamed in:
	// it goes now rather than waiting for another song's cleanup.
	s.removeUnusedCopies(ctx)
	if err != nil {
		return domain.VenusProject{}, err
	}
	s.wakeAnalysis()
	return answer, nil
}

// venusSongTitle is the title of a song imported from the file name: the
// name without the extension of a song VideoCut can play (symphony.mp3 is
// symphony, #952 P2-9), or the whole name when nothing is left without it.
// The content type is taken from the name before (audioType), so dropping
// only the extensions it knows never leaves a song it cannot name.
func venusSongTitle(name string) string {
	title := SongTitle(name)
	if audioType(title) != "application/octet-stream" {
		if stem := SongTitle(strings.TrimSuffix(title, filepath.Ext(title))); stem != "" {
			return stem
		}
	}
	return title
}

// importedSong brings an imported song's status, and the film's length with
// it, up to its analysis: ready once allin1 found a verse and chorus to cut
// to, unusable when it found no downbeats or the song could not be
// analysed, analysing until then.
func (s *Store) importedSong(ctx context.Context, q venusQueryer, project *venusProject) error {
	song := project.settings.Song
	if song == nil || song.Source != domain.VenusSongImported {
		return nil
	}
	kept, err := q.Song(ctx, song.ID)
	if errors.Is(err, db.ErrNotFound) {
		song.Status, project.settings.FilmDuration = domain.VenusSongUnusable, nil
		return nil
	}
	if err != nil {
		return err
	}
	row, err := decodeSong(kept)
	if err != nil {
		return err
	}
	song.HighlightStart = nil
	switch structure := row.analysis.Structure; {
	case structure != nil:
		span, ok := domain.VenusFilmSpan(*structure)
		if !ok {
			song.Status, project.settings.FilmDuration = domain.VenusSongUnusable, nil
			return nil
		}
		length := span.Seconds()
		song.Status, project.settings.FilmDuration = domain.VenusSongReady, &length
		// 试听 plays its highlight as it would a song of the catalog's.
		highlight := domain.VenusHighlight(*structure, row.Duration)
		song.HighlightStart = &highlight
	case row.State == SongUnusable:
		song.Status, project.settings.FilmDuration = domain.VenusSongUnusable, nil
	default:
		song.Status, project.settings.FilmDuration = domain.VenusSongAnalysing, nil
	}
	return nil
}

// catalogSong brings a song of the catalog up to the catalog installed now
// (2026-12-02 user decision). One it no longer has, as when the catalog
// is replaced, is unusable: before generating the page chooses the
// catalog's default instead and says so. Without a catalog the song is
// left as it is: a catalog that failed to load says nothing of its songs.
// A song put in place of an unusable import keeps saying so.
func (s *Store) catalogSong(project *venusProject) {
	song := project.settings.Song
	if song == nil || song.Source != domain.VenusSongBuiltin || s.catalog == nil {
		return
	}
	found, ok := s.catalog.Song(song.ID)
	if !ok {
		song.Status, song.HighlightStart, project.settings.FilmDuration = domain.VenusSongUnusable, nil, nil
		return
	}
	// A completed timeline keeps the duration of its original music span.
	// Upgrading to full catalog tracks must not stretch an existing film.
	if project.in(domain.VenusReady, domain.VenusExporting, domain.VenusExported) == nil {
		return
	}
	// The same id may name another file, as when the licensed song takes
	// the test song's place: its span, and the film's length, go with it.
	replaced := song.Replaced
	builtin(&project.settings, found)
	project.settings.Song.Replaced = replaced
}

// OpenVenusSong opens owner's project id's song to listen to: a song of the
// catalog, or the one imported. The caller closes it.
func (s *Store) OpenVenusSong(ctx context.Context, owner, id string) (CatalogAudio, error) {
	var settings domain.VenusSettings
	if id == VenusSampleID {
		settings = venusSample().Settings
	} else {
		project, err := s.liveVenus(ctx, s.db, owner, id)
		if err != nil {
			return CatalogAudio{}, err
		}
		settings = project.settings
	}
	song := settings.Song
	switch {
	case song == nil:
		return CatalogAudio{}, domain.ErrNoSong
	case song.Source == domain.VenusSongBuiltin:
		return s.OpenCatalogSong(song.ID)
	}
	row, err := s.song(ctx, s.db, song.ID)
	if err != nil {
		return CatalogAudio{}, err
	}
	file, err := os.Open(s.songPath(row.Sha))
	if err != nil {
		return CatalogAudio{}, err
	}
	contentType := row.ContentType
	if contentType == "" {
		contentType = audioType(filepath.Ext(row.Title))
	}
	return CatalogAudio{File: file, ContentType: contentType, Tag: "song-" + row.Sha}, nil
}
