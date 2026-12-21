package media

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/files"
)

const (
	// fullScanInterval is how often every library is scanned in the
	// background; opening the media center also scans stale libraries.
	fullScanInterval = 15 * time.Minute
	frameWidth       = 640
	processBatch     = 50
)

// Run scans libraries and reads pending videos until ctx ends.
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	var lastScan time.Time
	for {
		if s.now().Sub(lastScan) >= fullScanInterval {
			s.scanAll(ctx)
			s.pruneCache(ctx)
			lastScan = s.now()
		}
		s.processPending(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-s.kick:
		}
	}
}

type pendingVideo struct {
	id, entryID  string
	probe, frame string
	duration     float64
	hasPoster    bool
	// The revision of the file this work describes. A scan that finds the
	// file changed resets the states to pending; the processor's result
	// for the old revision must not overwrite that.
	size     int64
	modified string
}

// processPending probes durations and codecs and takes a frame of every
// pending video, one at a time, as a user who can read it. This is
// background work: it waits while the media worker serves people.
func (s *Service) processPending(ctx context.Context) {
	if s.processor == nil {
		return
	}
	ctx = ffmpegworker.WithPriority(ctx, ffmpegworker.Background)
	libraries, err := s.allLibraries(ctx)
	if err != nil {
		return
	}
	for _, library := range libraries {
		session, ok := s.sessionFor(ctx, library)
		if !ok {
			continue
		}
		attempted := map[string]bool{}
		for ctx.Err() == nil {
			pending, err := s.pendingVideos(ctx, library.ID)
			if err != nil || len(pending) == 0 {
				break
			}
			stop := true
			for _, video := range pending {
				if attempted[video.id] {
					continue
				}
				attempted[video.id], stop = true, false
				if err := s.processVideo(asUser(ctx, session), session.User, video); err != nil {
					if errors.Is(err, ErrUnavailable) || errors.Is(err, files.ErrVolumeUnavailable) || errors.Is(err, files.ErrForbidden) || ctx.Err() != nil {
						stop = true
						break
					}
				}
			}
			if stop {
				break
			}
		}
	}
}

func (s *Service) pendingVideos(ctx context.Context, libraryID string) ([]pendingVideo, error) {
	rows, err := s.store.db.QueryContext(ctx, `
SELECT id, entry_id, probe_state, frame_state, duration, poster_entry <> '' OR backdrop_entry <> '' OR thumb_entry <> '',
size_bytes, modified_at
FROM videos WHERE library_id = ? AND (probe_state = 'pending' OR frame_state = 'pending') ORDER BY added_at DESC LIMIT ?`, libraryID, processBatch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pending []pendingVideo
	for rows.Next() {
		var video pendingVideo
		if err := rows.Scan(&video.id, &video.entryID, &video.probe, &video.frame, &video.duration, &video.hasPoster,
			&video.size, &video.modified); err != nil {
			return nil, err
		}
		pending = append(pending, video)
	}
	return pending, rows.Err()
}

// processVideo reads one video. Errors that would repeat for the same file
// mark it failed; errors of the environment leave it pending.
func (s *Service) processVideo(ctx context.Context, actor accounts.User, video pendingVideo) error {
	content, err := s.files.OpenContent(ctx, actor, video.entryID)
	if err != nil {
		if errors.Is(err, files.ErrNotFound) {
			_, _ = s.settle(ctx, video, "probe_state = 'failed', probe_error = 'missing', frame_state = 'failed'")
			return nil
		}
		return err
	}
	defer func() { _ = content.Reader.Close() }()
	duration := video.duration
	if video.probe == "pending" {
		info, err := s.processor.Probe(ctx, content.Reader)
		switch {
		case errors.Is(err, ErrUnavailable) || ctx.Err() != nil:
			return ErrUnavailable
		case err != nil:
			_, err = s.settle(ctx, video, "probe_state = 'failed', probe_error = ?, frame_state = 'failed'", truncate(err.Error(), 300))
			return err
		}
		encoded, _ := json.Marshal(info)
		width, height, hdr := 0, 0, ""
		if info.Video != nil {
			width, height, hdr = info.Video.Width, info.Video.Height, info.Video.HDR
		}
		duration = info.Duration
		frame := video.frame
		if info.Video == nil {
			frame = "none"
		}
		current, err := s.settle(ctx, video, "probe_state = 'ready', probe_error = '', probe = ?, duration = ?, width = ?, height = ?, hdr = ?, frame_state = ?",
			string(encoded), info.Duration, width, height, hdr, frame)
		if err != nil || !current {
			return err
		}
		video.frame = frame
	}
	if video.frame != "pending" {
		return nil
	}
	if s.cacheDir == "" {
		_, err := s.settle(ctx, video, "frame_state = 'none'")
		return err
	}
	image, err := s.processor.Frame(ctx, content.Reader, frameTime(duration), frameWidth)
	switch {
	case errors.Is(err, ErrUnavailable) || ctx.Err() != nil:
		return ErrUnavailable
	case err != nil:
		_, err = s.settle(ctx, video, "frame_state = 'failed'")
		return err
	}
	// Once frame_state is 'ready' nothing renders the frame again, so its
	// name, not only its content, must survive a power cut.
	if err := atomicfile.Write(s.framePath(video.id), image, 0o600); err != nil {
		return err
	}
	_, err = s.settle(ctx, video, "frame_state = 'ready'")
	return err
}

// settle records what the processor found about the revision of a video
// it read. It reports false, and changes nothing, when the row no longer
// describes that revision: a scan saw the file change meanwhile and made
// the video pending again, so the next pass reads the new file.
func (s *Service) settle(ctx context.Context, video pendingVideo, set string, args ...any) (bool, error) {
	result, err := s.store.db.ExecContext(ctx, "UPDATE videos SET "+set+" WHERE id = ? AND size_bytes = ? AND modified_at = ?",
		append(args, video.id, video.size, video.modified)...)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed == 1, err
}

// frameTime skips opening titles: a tenth into the video, at most ten
// minutes in.
func frameTime(duration float64) float64 {
	if duration <= 0 || math.IsNaN(duration) {
		return 0
	}
	return math.Min(duration*0.1, 600)
}

func (s *Service) framePath(videoID string) string {
	return filepath.Join(s.cacheDir, "frames", cacheName(videoID)+".jpg")
}

// cacheName turns a resource ID into a file name.
func cacheName(id string) string {
	name := make([]rune, 0, len(id))
	for _, r := range id {
		if r == ':' || r == '/' || r == '\\' {
			r = '_'
		}
		name = append(name, r)
	}
	return string(name)
}

func (s *Service) dropFrames(ids []string) {
	if s.cacheDir == "" {
		return
	}
	for _, id := range ids {
		_ = os.Remove(s.framePath(id))
		matches, _ := filepath.Glob(filepath.Join(s.cacheDir, "subtitles", cacheName(id)+"-*"))
		for _, match := range matches {
			_ = os.Remove(match)
		}
	}
}

func truncate(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	return value[:limit]
}

// pruneCache removes what the cache keeps for what the catalog no longer
// has: resized artwork no title refers to, and the frames and converted
// subtitles of videos that are gone. Deleting a library or an account drops
// its videos' files at once; a frame or subtitle that work already under way
// wrote after that goes here. The folders are listed before the catalog is
// read: a file listed was written after its video was added, so a video the
// read does not find is gone.
func (s *Service) pruneCache(ctx context.Context) {
	if s.cacheDir == "" {
		return
	}
	folders := map[string][]os.DirEntry{}
	for _, folder := range []string{"artwork", "frames", "subtitles"} {
		folders[folder], _ = os.ReadDir(filepath.Join(s.cacheDir, folder))
	}
	images, err := s.cacheKeys(ctx, `
SELECT poster_entry FROM videos UNION SELECT backdrop_entry FROM videos UNION SELECT thumb_entry FROM videos
UNION SELECT poster_entry FROM shows UNION SELECT backdrop_entry FROM shows`)
	if err != nil {
		return
	}
	videos, err := s.cacheKeys(ctx, "SELECT id FROM videos")
	if err != nil {
		return
	}
	// Names are <entry>--<size>-<modified>.jpg and <entry>--undecodable-<modified>
	// in artwork, <video>.jpg in frames and <video>-<track>-<modified>.vtt in
	// subtitles; cache names of IDs have no "-".
	keys := map[string]func(name string) bool{
		"artwork":   func(name string) bool { key, _, _ := strings.Cut(name, "--"); return images[key] },
		"frames":    func(name string) bool { return videos[strings.TrimSuffix(name, ".jpg")] },
		"subtitles": func(name string) bool { key, _, _ := strings.Cut(name, "-"); return videos[key] },
	}
	for folder, entries := range folders {
		for _, entry := range entries {
			if keys[folder](entry.Name()) || writing(entry) {
				continue
			}
			_ = os.Remove(filepath.Join(s.cacheDir, folder, entry.Name()))
		}
	}
}

// cacheKeys reads the IDs a query lists as cache names. A read cut short is
// an error: what was not read could still be in use.
func (s *Service) cacheKeys(ctx context.Context, query string) (map[string]bool, error) {
	rows, err := s.store.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := map[string]bool{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil && id != "" {
			keys[cacheName(id)] = true
		}
	}
	return keys, errors.Join(rows.Err(), rows.Close())
}

// writing tells a temporary file of atomicfile that may still be in use: one
// older than an hour was left by a crash.
func writing(entry os.DirEntry) bool {
	if !atomicfile.IsTemporary(entry.Name()) {
		return false
	}
	info, err := entry.Info()
	return err == nil && time.Since(info.ModTime()) < time.Hour
}
