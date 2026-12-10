package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// catalogArchiveDir is outside the installable catalog directory. Its
// song folders are append-only: a project's saved ID must always name
// the same audio and analysis, including across catalog replacements.
const (
	catalogArchiveDir  = "catalog-archive"
	archivedSongFile   = "song.json"
	catalogBatchPrefix = "batch-"
)

type archivedCatalogSong struct {
	Entry     domain.VenusCatalogEntry `json:"song"`
	SHA       string                   `json:"sha256"`
	TimingSHA string                   `json:"timingSha256"`
}

type retainedCatalogSong struct {
	song domain.VenusBuiltinSong
	path string
	sha  string
}

func (s *Store) loadCatalogs(ctx context.Context) {
	s.retainedSongs = make(map[string]retainedCatalogSong)
	if err := s.db.WithVenusCatalogArchive(ctx, func() { s.loadLockedCatalogs(ctx) }); err != nil {
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
	}
}

func (s *Store) loadLockedCatalogs(ctx context.Context) {
	dir := filepath.Join(s.root, catalogArchiveDir)
	archive, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
		return
	}
	occupied := make(map[string]bool)
	incomplete := false
	for _, batch := range archive {
		name := batch.Name()
		switch {
		case !batch.IsDir():
		case strings.HasPrefix(name, "."+catalogBatchPrefix):
			// A previous process stopped before renaming its staging batch.
			if err := os.RemoveAll(filepath.Join(dir, name)); err != nil {
				s.logger.WarnContext(ctx, "removing abandoned catalog staging failed", "batch", name, "error", err)
			}
		case strings.HasPrefix(name, catalogBatchPrefix):
			if err := s.readCatalogBatch(ctx, filepath.Join(dir, name), occupied); err != nil {
				s.logger.ErrorContext(ctx, "the song catalog is not served", "archive", name, "error", err)
				incomplete = true
			}
		}
	}
	if incomplete {
		return
	}

	catalogDir := filepath.Join(s.root, CatalogDir)
	catalog, installed, err := loadCatalog(catalogDir)
	switch {
	case err != nil:
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
	case catalog == nil:
		s.logger.InfoContext(ctx, "no song catalog is installed", "dir", catalogDir)
	default:
		if err := s.retainCatalog(dir, catalogDir, installed, occupied); err != nil {
			s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
			return
		}
		s.catalog = catalog
	}
}

// readCatalogBatch retains every song of one published batch. An ID seen
// in an earlier batch is reported and withdrawn rather than overwritten.
func (s *Store) readCatalogBatch(ctx context.Context, folder string, occupied map[string]bool) error {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		id := entry.Name()
		if occupied[id] {
			delete(s.retainedSongs, id)
			s.logger.ErrorContext(ctx, "duplicate id in the song archive", "song", id)
			continue
		}
		occupied[id] = true
		song, err := readArchivedCatalogSong(folder, id)
		if err != nil {
			s.logger.ErrorContext(ctx, "a retained catalog song is unavailable", "song", id, "error", err)
			continue
		}
		s.retainedSongs[id] = song
	}
	return nil
}

func readArchivedCatalogSong(dir, id string) (retainedCatalogSong, error) {
	folder := filepath.Join(dir, id)
	var kept archivedCatalogSong
	if err := readCatalogJSON(filepath.Join(folder, archivedSongFile), maxCatalogBytes+256, &kept); err != nil {
		return retainedCatalogSong{}, err
	}
	song, err := domain.NewVenusBuiltinSong(kept.Entry)
	if err != nil {
		return retainedCatalogSong{}, err
	}
	if kept.TimingSHA != catalogTimingHash(kept.Entry) {
		return retainedCatalogSong{}, fmt.Errorf("%w: retained timing for %q does not match its checksum", domain.ErrVenusCatalog, id)
	}
	path := filepath.Join(folder, song.File)
	hash, err := hex.DecodeString(kept.SHA)
	if song.ID != id || err != nil || len(hash) != sha256.Size {
		return retainedCatalogSong{}, fmt.Errorf("%w: invalid retained identity for %q", domain.ErrVenusCatalog, id)
	}
	if err := checkCatalogAudio(path); err != nil {
		return retainedCatalogSong{}, err
	}
	actual, err := catalogAudioHash(path)
	if err != nil {
		return retainedCatalogSong{}, err
	}
	if actual != kept.SHA {
		return retainedCatalogSong{}, fmt.Errorf("%w: retained audio for %q does not match its checksum", domain.ErrVenusCatalog, id)
	}
	return retainedCatalogSong{song: song, path: path, sha: kept.SHA}, nil
}

// retainCatalog checks all existing IDs before saving any new ones. Only
// a catalog whose entries were all retained is offered to new projects.
func (s *Store) retainCatalog(dir, source string, installed domain.VenusCatalogFile, occupied map[string]bool) error {
	var fresh []archivedCatalogSong
	for _, song := range installed.Songs {
		path := filepath.Join(source, song.File)
		hash, err := catalogAudioHash(path)
		if err != nil {
			return fmt.Errorf("song %q: %w", song.ID, err)
		}
		if song.SHA256 != "" && song.SHA256 != hash {
			return fmt.Errorf("%w: installed audio for %q does not match its source checksum", domain.ErrVenusCatalog, song.ID)
		}
		if kept, ok := s.retainedSongs[song.ID]; ok {
			if hash != kept.sha || song.Duration != kept.song.Duration ||
				digestJSON(song.Structure) != digestJSON(kept.song.Structure) {
				return fmt.Errorf("%w: song %q changed audio or analysis; give it a new id", domain.ErrVenusCatalog, song.ID)
			}
			continue
		}
		if occupied[song.ID] {
			return fmt.Errorf("%w: retained entry for %q already exists; restore the original", domain.ErrVenusCatalog, song.ID)
		}
		fresh = append(fresh, archivedCatalogSong{Entry: song, SHA: hash, TimingSHA: catalogTimingHash(song)})
	}
	if len(fresh) == 0 {
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := atomicfile.SyncDir(s.root); err != nil {
		return err
	}
	return s.publishCatalogBatch(dir, source, fresh)
}

func catalogTimingHash(entry domain.VenusCatalogEntry) string {
	return digest(digestJSON(entry.Duration), digestJSON(entry.Structure))
}

// Publish the additions with one rename after every file is safely staged.
// A failure partway through installation must not reserve unused song IDs.
func (s *Store) publishCatalogBatch(dir, source string, songs []archivedCatalogSong) error {
	stage, err := os.MkdirTemp(dir, "."+catalogBatchPrefix)
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(stage) }()
	kept := make(map[string]retainedCatalogSong, len(songs))
	for _, item := range songs {
		id := item.Entry.ID
		if err := stageCatalogSong(stage, filepath.Join(source, item.Entry.File), item); err != nil {
			return fmt.Errorf("retain catalog song %q: %w", id, err)
		}
		song, err := readArchivedCatalogSong(stage, id)
		if err != nil {
			return fmt.Errorf("verify catalog song %q: %w", id, err)
		}
		kept[id] = song
	}
	if err := atomicfile.SyncDir(stage); err != nil {
		return err
	}
	batch := filepath.Join(dir, strings.TrimPrefix(filepath.Base(stage), "."))
	if err := os.Rename(stage, batch); err != nil {
		return err
	}
	if err := atomicfile.SyncDir(dir); err != nil {
		// Hide the rejected batch before returning so a later start does not
		// treat its IDs as installed. Deferred cleanup removes the staging tree.
		if rollback := os.Rename(batch, stage); rollback != nil {
			return errors.Join(err, fmt.Errorf("hide rejected catalog batch: %w", rollback))
		}
		return errors.Join(err, atomicfile.SyncDir(dir))
	}
	for id, song := range kept {
		song.path = filepath.Join(batch, id, song.song.File)
		s.retainedSongs[id] = song
	}
	return nil
}

func catalogAudioHash(path string) (string, error) {
	in, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = in.Close() }()
	hash := sha256.New()
	size, err := io.Copy(hash, io.LimitReader(in, domain.VenusMaxSongBytes+1))
	if err != nil {
		return "", err
	}
	if size == 0 || size > domain.VenusMaxSongBytes {
		return "", fmt.Errorf("%w: expected audio of at most 100 MiB", domain.ErrVenusCatalog)
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func stageCatalogSong(dir, source string, item archivedCatalogSong) error {
	folder := filepath.Join(dir, item.Entry.ID)
	if err := os.Mkdir(folder, 0o700); err != nil {
		return err
	}
	file, err := os.Open(source)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	body := io.TeeReader(io.LimitReader(file, domain.VenusMaxSongBytes+1), hash)
	if err := writeFile(filepath.Join(folder, item.Entry.File), body); err != nil {
		return err
	}
	if hex.EncodeToString(hash.Sum(nil)) != item.SHA {
		return fmt.Errorf("%w: the song changed during installation", domain.ErrVenusCatalog)
	}
	metadata, err := json.Marshal(item)
	if err != nil {
		return err
	}
	if err := atomicfile.Write(filepath.Join(folder, archivedSongFile), metadata, 0o600); err != nil {
		return err
	}
	return atomicfile.SyncDir(folder)
}
