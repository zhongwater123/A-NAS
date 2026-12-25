package photoservice

import (
	"runtime"

	"github.com/prometheus/procfs"
)

// Two videos of the montage center's analysis at once need this much of the
// machine (docs/architecture/photo-ai.md#任务与调度): the AI Worker encodes
// with four threads while FFmpeg takes another video's frames, and with four
// processors that is no faster than one video after another. The kernel
// reports a little less memory than is fitted, so 7 GiB stands for 8 GB.
const (
	twoLaneProcessors = 8
	twoLaneMemory     = 7 << 30
)

// MontageLanes is how many videos the montage center's analysis works on at
// once on this machine (photos.Options.MontageLanes): two, or one where it
// is smaller or the size of its memory cannot be read. A third would mostly
// wait for the AI Worker, which encodes one frame at a time.
func MontageLanes() int {
	fs, err := procfs.NewDefaultFS()
	if err != nil {
		return 1
	}
	info, err := fs.Meminfo()
	if err != nil || info.MemTotalBytes == nil {
		return 1
	}
	// GOMAXPROCS counts the processors this process may use. It does not see
	// a quota further up, such as that of a container around systemd.
	return montageLanes(runtime.GOMAXPROCS(0), *info.MemTotalBytes)
}

func montageLanes(processors int, memory uint64) int {
	if processors < twoLaneProcessors || memory < twoLaneMemory {
		return 1
	}
	return 2
}
