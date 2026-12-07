package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
)

// ProxyWorker is the FFmpeg Worker's proxy operation (#933): Client and
// Local provide it, and WorkerProxyMaker makes a ProxyMaker of it.
type ProxyWorker interface {
	Proxy(ctx context.Context, file *os.File) (*ffmpegworker.ProxyStream, error)
}

// WorkerProxyMaker is the ProxyMaker that asks worker, its answers as the
// queue takes them (workerProxyError).
func WorkerProxyMaker(worker ProxyWorker) ProxyMaker { return workerProxies{worker} }

type workerProxies struct{ worker ProxyWorker }

func (w workerProxies) Proxy(ctx context.Context, source *os.File) (float64, io.ReadCloser, error) {
	stream, err := w.worker.Proxy(ctx, source)
	if err != nil {
		// A nil stream, not a nil *ProxyStream in the interface.
		return 0, nil, workerProxyError(err)
	}
	return stream.Duration, workerProxyStream{stream}, nil
}

// workerProxyStream reads the proxy, its errors as workerProxyError.
type workerProxyStream struct{ *ffmpegworker.ProxyStream }

func (s workerProxyStream) Read(p []byte) (int, error) {
	n, err := s.ProxyStream.Read(p)
	return n, workerProxyError(err)
}

// errProxyWorkerAway: the FFmpeg Worker could not be reached or was busy
// before it took the proxy, or is one from before the proxy operation
// that does not know it, as while an update replaces it
// (internal/videocut/AGENTS.md): the queue waits for it, the try not
// counted, rather than failing every proxy waiting as worker_failed.
var errProxyWorkerAway = errors.New("the FFmpeg Worker is not there to make the proxy")

// workerProxyError is how the queue takes what the worker answered: an
// original it cannot read, or one whose proxy goes over its bound, as
// ErrProxyUnreadable, failed at once; a worker not reached, busy, or not
// knowing the operation (oldWorker) as
// errProxyWorkerAway. A worker lost after it took the proxy
// (ffmpegworker.ErrInterrupted), or failing, counts a try. io.EOF and nil
// stay as they are, and so does ctx's error.
func workerProxyError(err error) error {
	switch {
	case err == nil, errors.Is(err, io.EOF):
		// The stream's end as the worker's stream says it, for io.Copy.
		return err
	case errors.Is(err, ffmpegworker.ErrUnreadable), errors.Is(err, ffmpegworker.ErrTooLarge):
		return fmt.Errorf("%w: %w", ErrProxyUnreadable, err)
	case errors.Is(err, ffmpegworker.ErrInterrupted):
		return err
	case errors.Is(err, ffmpegworker.ErrUnavailable), oldWorker(err):
		return fmt.Errorf("%w: %w", errProxyWorkerAway, err)
	}
	return err
}

// oldWorker says whether err is a worker from before the proxy operation
// refusing it. The protocol has no code of its own for that, only the
// message ffmpegworker's Request.Validate gives; any other refusal, such
// as a file not passed, is this side's fault and counts a try, rather
// than waiting for a worker that will never take it.
func oldWorker(err error) bool {
	return errors.Is(err, ffmpegworker.ErrInvalid) && strings.Contains(err.Error(), "unknown operation")
}

// The FFmpeg Worker's clients provide the proxy operation.
var (
	_ ProxyWorker = ffmpegworker.Client{}
	_ ProxyWorker = ffmpegworker.Local{}
)
