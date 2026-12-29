// Package meminfo reads how much memory the system could still give out.
package meminfo

import (
	"errors"

	"github.com/prometheus/procfs"
)

// Available is the kernel's MemAvailable, in bytes.
func Available() (uint64, error) {
	fs, err := procfs.NewDefaultFS()
	if err != nil {
		return 0, err
	}
	info, err := fs.Meminfo()
	if err != nil {
		return 0, err
	}
	if info.MemAvailableBytes == nil {
		return 0, errors.New("no MemAvailable")
	}
	return *info.MemAvailableBytes, nil
}
