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

	"github.com/google/renameio/v2"
	"golang.org/x/sys/unix"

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
	catalogArchiveLock = ".catalog-archive.lock"
)

type archivedCatalogSong struct {
	Entry domain.VenusCatalogEntry `json:"song"`
	SHA   string                   `json:"sha256"`
}

type retainedCatalogSong struct {
	song domain.VenusBuiltinSong
	path string
	sha  string
}

func (s *Store) loadCatalogs(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(s.root, catalogArchiveLock), os.O_CREATE|os.O_RDONLY, 0o600)
	if err != nil {
		return fmt.Errorf("open the song archive lock: %w", err)
	}
	defer func() { _ = lock.Close() }()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return fmt.Errorf("lock the song archive: %w", err)
	}
	s.retainedSongs = make(map[string]retainedCatalogSong)
	s.loadLockedCatalogs(ctx)
	return nil
}

func (s *Store) loadLockedCatalogs(ctx context.Context) {
	dir := filepath.Join(s.root, catalogArchiveDir)
	catalogDir := filepath.Join(s.root, CatalogDir)
	catalog, installed, catalogErr := loadCatalog(catalogDir)
	sources := make(map[string]string, len(installed.Songs))
	if catalog != nil {
		for _, entry := range installed.Songs {
			sources[entry.ID] = filepath.Join(catalogDir, entry.File)
		}
	}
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
			if err := s.readCatalogBatch(ctx, filepath.Join(dir, name), occupied, sources); err != nil {
				s.logger.ErrorContext(ctx, "the song catalog is not served", "archive", name, "error", err)
				incomplete = true
			}
		}
	}
	if incomplete {
		return
	}

	switch {
	case catalogErr != nil:
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", catalogErr)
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
func (s *Store) readCatalogBatch(ctx context.Context, folder string, occupied map[string]bool, sources map[string]string) error {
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
		if source := sources[id]; song.path != "" && source != "" && errors.Is(err, fs.ErrNotExist) {
			err = copyCatalogAudio(source, song.path, song.sha)
			if err == nil {
				s.logger.WarnContext(ctx, "restored a missing archived song from the installed catalog", "song", id)
			}
		}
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
	var kept struct {
		Entry     json.RawMessage `json:"song"`
		SHA       string          `json:"sha256"`
		TimingSHA string          `json:"timingSha256"` // accepted from older archives
	}
	if err := readCatalogJSON(filepath.Join(folder, archivedSongFile), maxCatalogBytes+256, &kept); err != nil {
		return retainedCatalogSong{}, err
	}
	var entry domain.VenusCatalogEntry
	// The saved analysis can contain fields from an older or newer version.
	if err := json.Unmarshal(kept.Entry, &entry); err != nil {
		return retainedCatalogSong{}, err
	}
	song, err := domain.NewVenusBuiltinSong(entry)
	if err != nil {
		return retainedCatalogSong{}, err
	}
	path := filepath.Join(folder, song.File)
	hash, err := hex.DecodeString(kept.SHA)
	if song.ID != id || err != nil || len(hash) != sha256.Size {
		return retainedCatalogSong{}, fmt.Errorf("%w: invalid retained identity for %q", domain.ErrVenusCatalog, id)
	}
	saved := retainedCatalogSong{song: song, path: path, sha: kept.SHA}
	if err := checkCatalogAudio(path); err != nil {
		return saved, err
	}
	actual, err := catalogAudioHash(path)
	if err != nil {
		return saved, err
	}
	if actual != kept.SHA {
		return retainedCatalogSong{}, fmt.Errorf("%w: retained audio for %q does not match its checksum", domain.ErrVenusCatalog, id)
	}
	return saved, nil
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
		fresh = append(fresh, archivedCatalogSong{Entry: song, SHA: hash})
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
	if err := copyCatalogAudio(source, filepath.Join(folder, item.Entry.File), item.SHA); err != nil {
		return err
	}
	metadata, err := json.Marshal(item)
	if err != nil {
		return err
	}
	return atomicfile.Write(filepath.Join(folder, archivedSongFile), metadata, 0o600)
}

// Keep a separate inode so editing the active catalog cannot alter history.
func copyCatalogAudio(source, destination, expected string) error {
	file, err := os.Open(source)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	pending, err := renameio.NewPendingFile(destination, renameio.WithTempDir(filepath.Dir(destination)), renameio.WithStaticPermissions(0o600))
	if err != nil {
		return err
	}
	defer func() { _ = pending.Cleanup() }()
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(pending, hash), io.LimitReader(file, domain.VenusMaxSongBytes+1))
	if err != nil {
		return err
	}
	if size == 0 || size > domain.VenusMaxSongBytes || hex.EncodeToString(hash.Sum(nil)) != expected {
		return fmt.Errorf("%w: the source audio does not match its archive checksum", domain.ErrVenusCatalog)
	}
	if err := pending.CloseAtomicallyReplace(); err != nil {
		return err
	}
	return atomicfile.SyncDir(filepath.Dir(destination))
}
