package files

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// VolumeGuard proves that volumeRoot is the intended mounted data volume before
// any space directory is created or accessed. Production callers must provide
// one; tests must opt in explicitly if they use a temporary ordinary directory.
type VolumeGuard interface {
	Check(context.Context, string, bool) error
}

type BtrfsVolumeGuard struct {
	ExpectedFilesystemUUID func(context.Context) (string, error)
}

func (g BtrfsVolumeGuard) Check(ctx context.Context, volumeRoot string, write bool) error {
	info, err := os.Lstat(volumeRoot)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return ErrVolumeUnavailable
	}
	var stats syscall.Statfs_t
	if err := syscall.Statfs(volumeRoot, &stats); err != nil || uint64(stats.Type) != unix.BTRFS_SUPER_MAGIC {
		return ErrVolumeUnavailable
	}
	if write && stats.Flags&unix.ST_RDONLY != 0 {
		return ErrVolumeUnavailable
	}
	contents, err := os.ReadFile(filepath.Join(volumeRoot, ".a-nas-volume.json"))
	if err != nil {
		return ErrVolumeUnavailable
	}
	var marker struct {
		FilesystemUUID string `json:"filesystemUuid"`
		FormatVersion  int    `json:"formatVersion"`
	}
	if json.Unmarshal(contents, &marker) != nil || marker.FormatVersion != 1 || strings.TrimSpace(marker.FilesystemUUID) == "" {
		return ErrVolumeUnavailable
	}
	if g.ExpectedFilesystemUUID == nil {
		return ErrVolumeUnavailable
	}
	expected, err := g.ExpectedFilesystemUUID(ctx)
	if err != nil || strings.TrimSpace(expected) == "" || marker.FilesystemUUID != expected {
		return ErrVolumeUnavailable
	}
	return nil
}
