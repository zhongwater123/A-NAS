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

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// catalogArchiveDir is outside the installable catalog directory. Its
// song folders are append-only: a project's saved ID must always name
// the same audio and analysis, including across catalog replacements.
const catalogArchiveDir = "catalog-archive"
const archivedSongFile = "song.json"

type archivedCatalogSong struct {
	Entry domain.VenusCatalogEntry `json:"song"`
	SHA   string                   `json:"sha256"`
}

type retainedCatalogSong struct {
	song domain.VenusBuiltinSong
	path string
	sha  string
}

func (s *Store) loadCatalogs(ctx context.Context) {
	dir := filepath.Join(s.root, catalogArchiveDir)
	s.retainedSongs = make(map[string]retainedCatalogSong)
	archive, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
		return
	}
	for _, entry := range archive {
		if !entry.IsDir() || atomicfile.IsTemporary(entry.Name()) {
			continue
		}
		song, err := readArchivedCatalogSong(dir, entry.Name())
		if err != nil {
			s.logger.ErrorContext(ctx, "a retained catalog song is unavailable", "song", entry.Name(), "error", err)
			continue
		}
		s.retainedSongs[entry.Name()] = song
	}

	catalogDir := filepath.Join(s.root, CatalogDir)
	catalog, installed, err := loadCatalog(catalogDir)
	switch {
	case err != nil:
		s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
	case catalog == nil:
		s.logger.InfoContext(ctx, "no song catalog is installed", "dir", catalogDir)
	default:
		if err := s.retainCatalog(dir, catalogDir, installed); err != nil {
			s.logger.ErrorContext(ctx, "the song catalog is not served", "error", err)
			return
		}
		s.catalog = catalog
	}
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
func (s *Store) retainCatalog(dir, source string, installed domain.VenusCatalogFile) error {
	var fresh []archivedCatalogSong
	for _, song := range installed.Songs {
		path := filepath.Join(source, song.File)
		hash, err := catalogAudioHash(path)
		if err != nil {
			return fmt.Errorf("song %q: %w", song.ID, err)
		}
		if kept, ok := s.retainedSongs[song.ID]; ok {
			if hash != kept.sha || song.Duration != kept.song.Duration ||
				digestJSON(song.Structure) != digestJSON(kept.song.Structure) {
				return fmt.Errorf("%w: song %q changed audio or analysis; give it a new id", domain.ErrVenusCatalog, song.ID)
			}
			continue
		}
		if err := catalogSlotFree(dir, song.ID); err != nil {
			return err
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
	for _, item := range fresh {
		retained, err := keepCatalogSong(dir, filepath.Join(source, item.Entry.File), item)
		if err != nil {
			return fmt.Errorf("retain catalog song %q: %w", item.Entry.ID, err)
		}
		s.retainedSongs[item.Entry.ID] = retained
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

func catalogSlotFree(dir, id string) error {
	_, err := os.Lstat(filepath.Join(dir, id))
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil
	case err != nil:
		return err
	default:
		return fmt.Errorf("%w: retained entry for %q already exists; restore the original", domain.ErrVenusCatalog, id)
	}
}

func keepCatalogSong(dir, source string, item archivedCatalogSong) (retainedCatalogSong, error) {
	if err := catalogSlotFree(dir, item.Entry.ID); err != nil {
		return retainedCatalogSong{}, err
	}
	target := filepath.Join(dir, item.Entry.ID)
	stage, err := os.MkdirTemp(dir, ".song-")
	if err != nil {
		return retainedCatalogSong{}, err
	}
	defer func() { _ = os.RemoveAll(stage) }()
	file, err := os.Open(source)
	if err != nil {
		return retainedCatalogSong{}, err
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	body := io.TeeReader(io.LimitReader(file, domain.VenusMaxSongBytes+1), hash)
	if err := writeFile(filepath.Join(stage, item.Entry.File), body); err != nil {
		return retainedCatalogSong{}, err
	}
	if hex.EncodeToString(hash.Sum(nil)) != item.SHA {
		return retainedCatalogSong{}, fmt.Errorf("%w: the song changed during installation", domain.ErrVenusCatalog)
	}
	metadata, err := json.Marshal(item)
	if err != nil {
		return retainedCatalogSong{}, err
	}
	if err := atomicfile.Write(filepath.Join(stage, archivedSongFile), metadata, 0o600); err != nil {
		return retainedCatalogSong{}, err
	}
	if err := os.Rename(stage, target); err != nil {
		return retainedCatalogSong{}, err
	}
	if err := atomicfile.SyncDir(dir); err != nil {
		return retainedCatalogSong{}, err
	}
	return readArchivedCatalogSong(dir, item.Entry.ID)
}
