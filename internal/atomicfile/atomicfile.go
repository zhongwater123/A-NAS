// Package atomicfile replaces files so that a crash or power cut at any point
// leaves either the previous file or the whole new one, never an empty or
// partial file (#272). renameio writes and syncs a temporary file beside the
// target and renames it into place. Write then syncs the directory too,
// without which the rename itself may be lost on a power cut: records need
// that, files that can be made again do not (WriteCache).
package atomicfile

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/google/renameio/v2"
)

// Write replaces path with data, whose mode is perm whatever the umask or an
// existing file's mode. It returns once the new file is on disk under its
// name.
func Write(path string, data []byte, perm os.FileMode) error {
	if err := WriteCache(path, data, perm); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(path))
}

// WriteCache is Write without the directory sync, for a cache: after a power
// cut path may still hold the previous file or none, which only means making
// it again. It saves one sync per write, about as much as the file's own.
func WriteCache(path string, data []byte, perm os.FileMode) error {
	pending, err := newPending(path, perm)
	if err != nil {
		return err
	}
	defer func() { _ = pending.Cleanup() }()
	if _, err := pending.Write(data); err != nil {
		return err
	}
	return pending.CloseAtomicallyReplace()
}

// IsTemporary tells a temporary file of Write or WriteCache in a directory
// they write to: one a write under way is filling, or one a crash left
// behind. Its name starts with a dot, so a directory whose own files never do
// can tell such files apart and remove the old ones.
func IsTemporary(name string) bool {
	return strings.HasPrefix(name, ".")
}

func newPending(path string, perm os.FileMode) (*renameio.PendingFile, error) {
	// Without WithTempDir, renameio probes os.TempDir on every call and may
	// write the temporary file there.
	return renameio.NewPendingFile(path, renameio.WithTempDir(filepath.Dir(path)), renameio.WithStaticPermissions(perm))
}

// SyncDir writes a directory's entries to disk, so that a file renamed into
// or removed from it stays that way after a power cut.
func SyncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	return dir.Sync()
}
