// Package filepreview renders ordinary files through the isolated FFmpeg worker.
// Every request opens the source as its caller, including cache hits.
package filepreview

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hashicorp/golang-lru/v2/simplelru"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/mediatype"
)

var ErrUnsupported = errors.New("file has no rendered preview")

// MaxHEIFSource bounds a HEIC or HEIF picture rendered for a preview, in the
// file manager and in shares alike: a phone's photo takes a few MiB, and the
// worker reads the whole file (#222).
const MaxHEIFSource = 64 << 20

// ErrTooLarge reports a picture over MaxHEIFSource.
var ErrTooLarge = fmt.Errorf("%w: the picture is larger than 64 MiB", ErrUnsupported)

type Source interface {
	OpenContent(context.Context, accounts.User, string) (files.Content, error)
}

type Image struct {
	Data        []byte
	ContentType string
	ETag        string
}

// Maximum encoded size accepted from a worker or the persistent cache.
const maxPreviewBytes = 12 << 20

// The previews kept in memory, on top of the disk cache.
const (
	memoryMaxEntries = 64
	memoryMaxBytes   = 32 << 20
)

type Service struct {
	source Source
	worker ffmpegworker.Worker
	mu     sync.Mutex
	disk   *diskCache
	gate   chan struct{}
	// cache holds recent previews, least recently used first; bytes counts
	// their data.
	cache *simplelru.LRU[string, Image]
	bytes int
}

func New(source Source, worker ffmpegworker.Worker) *Service {
	s := &Service{source: source, worker: worker, gate: make(chan struct{}, 1)}
	// NewLRU fails only for a size that is not positive.
	s.cache, _ = simplelru.NewLRU(memoryMaxEntries, func(_ string, image Image) { s.bytes -= len(image.Data) })
	return s
}

func kind(name string) string {
	switch {
	case IsHEIF(name):
		return "heif"
	case mediatype.IsVideo(name):
		return "video"
	}
	return ""
}

// NewWithCache adds a disposable, bounded cache in the product state directory.
func NewWithCache(source Source, worker ffmpegworker.Worker, directory string) (*Service, error) {
	disk, err := openDiskCache(directory)
	if err != nil {
		return nil, err
	}
	service := New(source, worker)
	service.disk = disk
	return service, nil
}

// Render rechecks source access even on cache hits. Only cache misses wait for
// the decoder; the decode timeout starts after the cancellable queue wait.
func (s *Service) Render(ctx context.Context, actor accounts.User, id string, size int) (Image, error) {
	if size != 320 && size != 1600 {
		return Image{}, ffmpegworker.ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return Image{}, err
	}
	content, key, _, err := s.open(ctx, actor, id, size)
	if err != nil {
		return Image{}, err
	}
	_ = content.Reader.Close()
	if hit, ok := s.lookup(key); ok {
		return hit, nil
	}
	select {
	case s.gate <- struct{}{}:
		defer func() { <-s.gate }()
	case <-ctx.Done():
		return Image{}, ctx.Err()
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// Reopen after waiting: permissions, source revision, or the file itself may
	// have changed in the queue. Queued requests hold no source descriptors.
	content, key, format, err := s.open(ctx, actor, id, size)
	if err != nil {
		return Image{}, err
	}
	defer func() { _ = content.Reader.Close() }()
	if hit, ok := s.lookup(key); ok {
		return hit, nil
	}
	if s.worker == nil {
		return Image{}, ffmpegworker.ErrUnavailable
	}
	var result Image
	if format == "heif" {
		// The opened file's size, not the catalog's: the file may have
		// changed over SMB since the last reconcile.
		var info os.FileInfo
		if info, err = content.Reader.Stat(); err == nil {
			result.ContentType = "image/png"
			result.Data, err = RenderHEIF(ctx, s.worker, content.Reader, info.Size(), size)
		}
	} else {
		result.ContentType = "image/jpeg"
		var probe ffmpegworker.Probe
		probe, err = s.worker.Probe(ctx, content.Reader)
		if err == nil {
			at := math.Min(probe.Format.Duration/10, 10)
			if math.IsNaN(at) || math.IsInf(at, 0) || at < 0 {
				at = 0
			}
			result.Data, err = s.worker.Frame(ctx, content.Reader, at, size)
		}
	}
	if err != nil {
		return Image{}, err
	}
	if previewContentType(result.Data) != result.ContentType {
		return Image{}, ffmpegworker.ErrUnreadable
	}
	// A writer can edit an open source while the worker is decoding. Do not
	// associate that result with either revision; the next request retries.
	after, err := content.Reader.Stat()
	if err != nil {
		return Image{}, err
	}
	if revisionKey(actor.ID, id, format, size, after) != key {
		return Image{}, ffmpegworker.ErrUnreadable
	}
	result.ETag = imageTag(key, result.Data)
	s.remember(key, result)
	if s.disk != nil {
		s.disk.put(key, result.Data)
	}
	return result, nil
}

func (s *Service) open(ctx context.Context, actor accounts.User, id string, size int) (files.Content, string, string, error) {
	content, err := s.source.OpenContent(ctx, actor, id)
	if err != nil {
		return files.Content{}, "", "", err
	}
	format := kind(content.Name)
	info, err := content.Reader.Stat()
	if err == nil && (format == "" || !info.Mode().IsRegular()) {
		err = ErrUnsupported
	}
	key := ""
	if err == nil {
		key = revisionKey(actor.ID, id, format, size, info)
		if key == "" {
			err = ErrUnsupported
		}
	}
	if err != nil {
		_ = content.Reader.Close()
		return files.Content{}, "", "", err
	}
	return content, key, format, nil
}

func revisionKey(actor, id, format string, size int, info os.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	// Version the renderer as well as the source. ctime catches SMB writes that
	// preserve size and mtime; account identity prevents cross-user cache reuse.
	identity := fmt.Sprintf("preview-v1/%q/%q/%s/%d/%d/%d/%d/%d/%d", actor, id, format, size, stat.Dev, stat.Ino, stat.Ctim.Nano(), info.ModTime().UnixNano(), info.Size())
	return fmt.Sprintf("%x", sha256.Sum256([]byte(identity)))
}

func imageTag(key string, data []byte) string {
	return fmt.Sprintf("\"%s-%x\"", key, sha256.Sum256(data))
}

// IsHEIF reports whether name is a HEIC or HEIF picture.
func IsHEIF(name string) bool {
	extension := strings.ToLower(filepath.Ext(name))
	return extension == ".heic" || extension == ".heif"
}

// RenderHEIF renders a HEIC or HEIF picture of sizeBytes as a PNG of at most
// size pixels a side, for the file manager's previews and for shares'.
func RenderHEIF(ctx context.Context, worker ffmpegworker.Worker, source *os.File, sizeBytes int64, size int) ([]byte, error) {
	if sizeBytes > MaxHEIFSource {
		return nil, ErrTooLarge
	}
	data, err := worker.Image(ctx, source, size)
	if err != nil {
		return nil, err
	}
	if previewContentType(data) != "image/png" {
		return nil, ffmpegworker.ErrUnreadable
	}
	return data, nil
}

// previewContentType returns an empty string for an invalid preview.
func previewContentType(data []byte) string {
	if len(data) == 0 || len(data) > maxPreviewBytes {
		return ""
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 16_000_000 {
		return ""
	}
	return "image/" + format
}

func (s *Service) lookup(key string) (Image, bool) {
	s.mu.Lock()
	if hit, ok := s.cache.Get(key); ok {
		s.mu.Unlock()
		return hit, true
	}
	s.mu.Unlock()
	if s.disk != nil {
		data := s.disk.get(key)
		if contentType := previewContentType(data); contentType != "" {
			result := Image{Data: data, ContentType: contentType, ETag: imageTag(key, data)}
			s.remember(key, result)
			return result, true
		}
	}
	return Image{}, false
}

func (s *Service) remember(key string, result Image) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cache.Remove(key)
	for s.cache.Len() >= memoryMaxEntries || s.bytes+len(result.Data) > memoryMaxBytes {
		if _, _, ok := s.cache.RemoveOldest(); !ok {
			break
		}
	}
	s.cache.Add(key, result)
	s.bytes += len(result.Data)
}
