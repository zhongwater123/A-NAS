package files

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// maxArchiveEntries bounds the selection of one archive download.
const maxArchiveEntries = 1000

// archiveSkip leaves A-NAS bookkeeping and in-flight temporaries out of
// archive downloads.
var archiveSkip = ScanSkip{
	Names:    reconcileSkip.Names,
	Prefixes: []string{uploadTemporaryPrefix, copyTemporaryPrefix},
}

// ArchiveItem is a file or folder of an archive download.
type ArchiveItem struct {
	// Path is slash-separated inside the archive.
	Path    string
	Kind    EntryKind
	Size    int64
	ModTime time.Time
	// Unlisted marks a folder the actor cannot read: what it holds is not
	// among the items.
	Unlisted bool
	source   string
	inode    uint64
}

// Folder is one folder on the way from a space root to an entry.
type Folder struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ArchiveItems lists what a download of the given entries of one space
// holds, in the order an archive writes it: each entry under its own name,
// folders followed by everything below them. Folders the actor cannot read
// are Unlisted.
func (s *Service) ArchiveItems(ctx context.Context, actor accounts.User, entryIDs []string) ([]ArchiveItem, error) {
	if len(entryIDs) == 0 || len(entryIDs) > maxArchiveEntries {
		return nil, ErrInvalidSelection
	}
	var spaceID string
	if err := s.store.db.QueryRowContext(ctx, "SELECT space_id FROM entries WHERE id = ? AND trashed = 0", entryIDs[0]).Scan(&spaceID); errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	_, root, err := s.authorizedSpace(ctx, actor, spaceID, false)
	if err != nil {
		return nil, err
	}
	var items []ArchiveItem
	used := make(map[string]bool)
	for _, entryID := range entryIDs {
		// entryPathWithInfo only finds entries of this space, so a selection cannot
		// mix spaces.
		entry, source, info, err := s.entryPathWithInfo(ctx, root, spaceID, entryID)
		if err != nil {
			return nil, err
		}
		name := entry.Name
		for number := 1; used[name]; number++ {
			name = numberedName(entry.Name, number)
		}
		used[name] = true
		if entry.Kind == EntryKindFile {
			items = append(items, ArchiveItem{Path: name, Kind: EntryKindFile, Size: info.Size, ModTime: info.ModTime, source: source, inode: info.Inode})
			continue
		}
		items = append(items, ArchiveItem{Path: name, Kind: EntryKindDirectory, ModTime: info.ModTime, source: source})
		scanned, err := s.fs.Scan(ctx, source, archiveSkip)
		if err != nil {
			return nil, err
		}
		// Scan reopens the directory by path. Reject a replacement folder
		// even if all the files in the new folder can still be opened.
		after, err := s.fs.Lstat(ctx, source)
		if err != nil {
			return nil, err
		}
		if after.Inode != info.Inode {
			return nil, errMoved
		}
		for _, item := range scanned {
			archived := ArchiveItem{Path: path.Join(name, item.Path), ModTime: item.Info.ModTime, source: filepath.Join(source, filepath.FromSlash(item.Path)), inode: item.Info.Inode}
			switch item.Info.Kind {
			case KindFile:
				archived.Kind, archived.Size = EntryKindFile, item.Info.Size
			case KindDirectory:
				archived.Kind, archived.Unlisted = EntryKindDirectory, item.Unlisted
			default:
				continue
			}
			items = append(items, archived)
		}
	}
	return items, nil
}

// OpenArchiveItem opens a listed file as the actor of the context.
func (s *Service) OpenArchiveItem(ctx context.Context, item ArchiveItem) (*os.File, error) {
	if item.Kind != EntryKindFile {
		return nil, ErrUnsupportedType
	}
	file, info, err := s.openByInode(ctx, item.source, item.inode)
	if errors.Is(err, errMoved) {
		return nil, ErrSourceChanged
	}
	if err != nil {
		return nil, err
	}
	if info.Size() != item.Size || !info.ModTime().Equal(item.ModTime) {
		_ = file.Close()
		return nil, ErrSourceChanged
	}
	return file, nil
}

// openByInode checks what the broker actually opened. Looking up the path
// again could see a different file after another rename.
func (s *Service) openByInode(ctx context.Context, path string, inode uint64) (*os.File, os.FileInfo, error) {
	file, err := s.fs.Open(ctx, path)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || stat.Ino != inode {
		_ = file.Close()
		return nil, nil, errMoved
	}
	return file, info, nil
}

// ArchiveNoteName keeps a generated report clear of the selected files
// and folders, including when extracted on a case-insensitive filesystem.
func ArchiveNoteName(items []ArchiveItem, name string) string {
	used := make(map[string]bool)
	for _, item := range items {
		if !strings.Contains(item.Path, "/") {
			used[strings.ToLower(item.Path)] = true
		}
	}
	for n := 0; ; n++ {
		if candidate := numberedName(name, n); !used[strings.ToLower(candidate)] {
			return candidate
		}
	}
}

// Folders returns the folders from the root of a space down to folderID, so
// a client can show and open where a file is. The space root is empty.
func (s *Service) Folders(ctx context.Context, actor accounts.User, spaceID, folderID string) ([]Folder, error) {
	allowed, err := s.policy.CanAccessSpace(ctx, actor, spaceID, false)
	if err != nil || !allowed {
		return nil, ErrForbidden
	}
	var folders []Folder
	for current := folderID; current != "" && len(folders) <= 4096; {
		var folder Folder
		var parentID string
		err := s.store.db.QueryRowContext(ctx, "SELECT id, name, parent_id FROM entries WHERE id = ? AND space_id = ? AND kind = 'directory' AND trashed = 0",
			current, spaceID).Scan(&folder.ID, &folder.Name, &parentID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, err
		}
		folders = append([]Folder{folder}, folders...)
		current = parentID
	}
	return folders, nil
}
