package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's media of a Venus project's videos (#885): a frame for the
// shot cards and candidates (getVideoCutFrame), and the preview proxy the
// player plays (getVideoCutProxy; docs/architecture/venus-cut.md, decision 1).

// Proxies are the preview proxies of the projects' videos: 720p, H.264, 30
// frames a second, no sound, MP4, made in advance from each video a project
// is given and kept in VideoCut's project directory, deleted with the
// project (docs/architecture/venus-cut.md, decision 1, as #841 measured).
// They are made by step 10a (docs/architecture/venus-preview-proxy.md):
// each video a project is given waits in venus_proxies (#934) until the
// queue makes it (#935). The store opens those made in its directory
// (proxyFiles); Options.Proxies stands in for them in tests.
//
// Open is for the proxy GET .../proxy serves, which answers Range from the
// file. How each proxy stands also goes on the asset
// listVideoCutProjectAssets answers (VideoCutProjectAsset.proxy: pending,
// ready, failed), from venus_proxies.
type Proxies interface {
	// Open opens the proxy made of projectID's video assetID as the content
	// objectID: ErrProxyNotReady while it is being made or waits to be,
	// ErrProxyFailed when it could not be made. objectID is "" for a video
	// given before the project kept its content (#852 J1), which takes the
	// proxy there is.
	Open(ctx context.Context, projectID, assetID, objectID string) (*os.File, error)
}

// venusVideo is owner's project id's grant and the content it holds of its
// video assetID. ErrNotFound for a project owner does not have, the sample
// (its videos are made with it, #852 G7) and a video the project was not
// given.
func (s *Store) venusVideo(ctx context.Context, owner, id, assetID string) (grantID, object string, err error) {
	if id == VenusSampleID || assetID == "" {
		return "", "", domain.ErrNotFound
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return "", "", err
	}
	for _, file := range project.files {
		if file.AssetID == assetID {
			if domain.NASAssetID.MatchString(assetID) {
				if err := s.checkNAS(ctx, project.row.GrantID, assetID, file.ObjectID); err != nil {
					return "", "", err
				}
			}
			return project.row.GrantID, file.ObjectID, nil
		}
	}
	return "", "", domain.ErrNotFound
}

// VenusFrame is a frame of owner's project id's video assetID at ms
// milliseconds, as Thumbnail takes it: a JPEG 320 on its longer side. Any
// state once the video arrived: the start page's cover is one too. It is
// taken from the video's preview proxy once that is made, else from the
// original in the photo library, and kept in the project's proxy directory
// (frames/), so that each is taken once for every browser (12-08 demo: a 4K
// HEVC original took 1.9 s a frame, its proxy 0.2 s, and a colleague's
// browser waited for every cover anew). A video gone from the library, or no
// longer the content the project was given, is ErrNotFound; a grant revoked
// with the project too.
func (s *Store) VenusFrame(ctx context.Context, owner, id, assetID string, ms int64) ([]byte, error) {
	if ms < 0 || ms > math.MaxInt32 {
		return nil, domain.ErrInvalid
	}
	if s.editing == nil {
		return nil, domain.ErrJobsUnavailable
	}
	grantID, object, err := s.venusVideo(ctx, owner, id, assetID)
	if err != nil {
		return nil, err
	}
	name := frameName(assetID, ms)
	if frame, err := readKeptFrame(s.root, id, name, s.now()); err == nil {
		return frame, nil
	}
	frame, kept, err := s.takeVenusFrame(ctx, id, name, grantID, assetID, object, ms)
	if errors.Is(err, domain.ErrGrantRevoked) {
		return nil, domain.ErrNotFound
	}
	if err == nil && !kept {
		// Kept with the place given back: the next request takes a frame
		// meanwhile (#963 review).
		s.keepVenusFrame(ctx, id, name, frame)
	}
	return frame, err
}

// takeVenusFrame takes the frame VenusFrame names, holding one of the
// places to take frames in. The place is held before any video is opened, so
// that requests waiting for one hold no files (#963 review); one kept
// meanwhile is read instead (kept).
func (s *Store) takeVenusFrame(ctx context.Context, id, name, grantID, assetID, object string, ms int64) (frame []byte, kept bool, err error) {
	release, err := s.holdThumbnail(ctx)
	if err != nil {
		return nil, false, err
	}
	defer release()
	if frame, err := readKeptFrame(s.root, id, name, s.now()); err == nil {
		return frame, true, nil
	}
	if proxy, perr := s.proxies.Open(ctx, id, assetID, object); perr == nil {
		// A frame the proxy cannot give, as past its last, the original does.
		frame, _ = s.frameFrom(ctx, proxy, ms)
		_ = proxy.Close()
	}
	if frame == nil {
		frame, err = s.frameOf(ctx, grantID, assetID, object, ms)
	}
	return frame, false, err
}

// keepVenusFrame keeps project id's frame as name, within venusFramesBudget,
// and lets it go again should the project have been deleted while it was
// taken: its proxy directory was removed then, and is not to be left
// behind (#963 review), as a proxy made meanwhile is not.
func (s *Store) keepVenusFrame(ctx context.Context, id, name string, frame []byte) {
	// Within the volume's reserve, as every writer: past it the frame is
	// answered and not kept (#963 review).
	if ok, err := s.admits(s.root, int64(len(frame))); err != nil || !ok {
		return
	}
	if err := keepFrame(s.root, id, name, frame); err != nil {
		s.logger.Warn("a Venus frame could not be kept", "project", id, "error", err)
		return
	}
	// Looked at past the request's own end: a page gone meanwhile still
	// leaves no frames of a project deleted (#963 review).
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := s.db.VenusProjectByID(ctx, id); errors.Is(err, db.ErrNotFound) {
		s.removeProxies(id)
		return
	}
	if err := trimFrames(s.root, id, venusFramesBudget); err != nil {
		s.logger.Warn("a Venus project's kept frames could not be trimmed", "project", id, "error", err)
	}
}

// holdThumbnail waits for one of MaxThumbnails places to take a frame in,
// answering what gives it back.
func (s *Store) holdThumbnail(ctx context.Context) (func(), error) {
	select {
	case s.thumbnails <- struct{}{}:
		return func() { <-s.thumbnails }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// venusFramesBudget is how many bytes of frames a project keeps: past it,
// those used least recently go, down to three quarters of it (#963 review).
// Thumbnails are some 20 KB, so some 3000 of them.
const venusFramesBudget = 64 << 20

// framesDir holds the frames taken of a project's videos, in its proxy
// directory: removed with it (removeProxies), and kept by the sweep of
// proxies left over, which removes only the incoming ones of a project there.
const framesDir = "frames"

// frameName is the name the frame of video assetID at ms is kept under. A
// video given to a project keeps its content, so the same instant is the
// same frame.
func frameName(assetID string, ms int64) string {
	return fmt.Sprintf("%s@%d.jpg", assetID, ms)
}

// readKeptFrame reads the frame kept as name of project projectID, through an
// os.Root on its proxy directory, which keeps the name inside it, and notes
// it used now: the frames used least recently go first (trimFrames).
func readKeptFrame(root, projectID, name string, now time.Time) ([]byte, error) {
	dir, err := os.OpenRoot(proxyDir(root, projectID))
	if err != nil {
		return nil, err
	}
	defer func() { _ = dir.Close() }()
	frame, err := dir.ReadFile(filepath.Join(framesDir, name))
	if err == nil {
		_ = dir.Chtimes(filepath.Join(framesDir, name), now, now)
	}
	return frame, err
}

// trimFrames removes project projectID's kept frames used least recently
// while they come to more than budget bytes, down to three quarters of it.
// Frames being written (atomicfile.IsTemporary) are left be.
func trimFrames(root, projectID string, budget int64) error {
	dir, err := os.OpenRoot(filepath.Join(proxyDir(root, projectID), framesDir))
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	entries, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return err
	}
	type kept struct {
		name string
		size int64
		used time.Time
	}
	var frames []kept
	var total int64
	for _, entry := range entries {
		if atomicfile.IsTemporary(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue // gone meanwhile
		}
		frames = append(frames, kept{entry.Name(), info.Size(), info.ModTime()})
		total += info.Size()
	}
	if total <= budget {
		return nil
	}
	slices.SortFunc(frames, func(a, b kept) int { return a.used.Compare(b.used) })
	for _, frame := range frames {
		if total <= budget*3/4 {
			break
		}
		if err := dir.Remove(frame.name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		total -= frame.size
	}
	return nil
}

// keepFrame keeps frame as name of project projectID, as a cache file
// (atomicfile.WriteCache): written beside under a name of its own, then
// renamed, so that a reader never sees part of one, and two requests keeping
// the same instant at once never write the same file (#963 review).
func keepFrame(root, projectID, name string, frame []byte) error {
	if !filepath.IsLocal(name) || filepath.Base(name) != name {
		return fmt.Errorf("frame name %q: %w", name, domain.ErrInvalid)
	}
	dir := filepath.Join(proxyDir(root, projectID), framesDir)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	return atomicfile.WriteCache(filepath.Join(dir, name), frame, 0o640)
}

// VenusProxy opens the preview proxy of owner's project id's video assetID
// (getVideoCutProxy). ErrNotFound for a video not the project's;
// ErrProxyNotReady and ErrProxyFailed as Proxies say. One not ready moves
// ahead in the queue (#936, 决策 4); prefetch, the page fetching the next
// shot, moves its project alone.
func (s *Store) VenusProxy(ctx context.Context, owner, id, assetID string, prefetch bool) (*os.File, error) {
	_, object, err := s.venusVideo(ctx, owner, id, assetID)
	if err != nil {
		return nil, err
	}
	file, err := s.proxies.Open(ctx, id, assetID, object)
	if errors.Is(err, domain.ErrProxyNotReady) {
		s.wantProxy(ctx, id, assetID, prefetch)
	}
	return file, err
}

// proxiesDir holds the proxies made, proxies/<project-id>/<asset-id>.mp4
// (docs/architecture/venus-preview-proxy.md, 决策 6).
const proxiesDir = "proxies"

// proxyDir is where project projectID's proxies are kept in the store's
// directory root; proxyName is the name of its video assetID's in it. The
// video's id is the library's: what opens or writes a proxy does so through
// an os.Root on proxyDir, which keeps the name inside it whatever it is.
func proxyDir(root, projectID string) string { return filepath.Join(root, proxiesDir, projectID) }

func proxyName(assetID string) string { return assetID + ".mp4" }

// proxyFiles are the proxies made in the store's directory root, as
// venus_proxies has them.
type proxyFiles struct {
	db   *db.DB
	root string
}

// Open opens the proxy of projectID's video assetID once it is ready. A
// video the project holds as another content than the proxy was made of is
// ErrNotFound, as with its frames; either one "" is not compared.
func (p proxyFiles) Open(ctx context.Context, projectID, assetID, objectID string) (*os.File, error) {
	proxy, err := p.db.VenusProxy(ctx, projectID, assetID)
	if errors.Is(err, db.ErrNotFound) {
		return nil, domain.ErrProxyNotReady
	}
	if err != nil {
		return nil, err
	}
	switch proxy.State {
	case db.ProxyReady:
	case db.ProxyFailed:
		return nil, domain.ErrProxyFailed
	default:
		return nil, domain.ErrProxyNotReady
	}
	if objectID != "" && proxy.ObjectID != "" && objectID != proxy.ObjectID {
		return nil, domain.ErrNotFound
	}
	file, err := os.OpenInRoot(proxyDir(p.root, projectID), proxyName(assetID))
	if err != nil {
		return nil, fmt.Errorf("the ready proxy of %s's video %s cannot be opened: %w", projectID, assetID, err)
	}
	return file, nil
}

// frameOf is a frame of grant grantID's video assetID at ms milliseconds,
// a JPEG whose longer side is thumbnailEdge, taken by the FFmpeg Worker
// while the member waits. object is the content the project holds of it:
// another one is ErrNotFound, and "" takes the one there. A grant revoked is
// ErrGrantRevoked, as GrantError says.
func (s *Store) frameOf(ctx context.Context, grantID, assetID, object string, ms int64) ([]byte, error) {
	file, err := s.openContent(ctx, grantID, assetID, object)
	if errors.Is(err, domain.ErrNotFound) {
		return nil, err // there is no frame of it
	}
	if err != nil {
		return nil, domain.GrantError(err)
	}
	defer func() { _ = file.Close() }()
	return s.frameFrom(ctx, file, ms)
}

// openContent opens grant grantID's video assetID while it is still of
// content object, "" for any: one gone or of another content is ErrNotFound,
// and another error is as the photo library gave it.
func (s *Store) openContent(ctx context.Context, grantID, assetID, object string) (*os.File, error) {
	file, opened, err := s.grants.Open(ctx, grantID, assetID)
	if assetGone(err) {
		return nil, domain.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if object != "" && opened != object {
		return nil, errors.Join(domain.ErrNotFound, file.Close())
	}
	return file, nil
}

// frameFrom is a frame of the video in file at ms milliseconds, a JPEG whose
// longer side is thumbnailEdge, taken by the FFmpeg Worker while the member
// waits. The caller holds a place (holdThumbnail): MaxThumbnails at once.
func (s *Store) frameFrom(ctx context.Context, file *os.File, ms int64) ([]byte, error) {
	var frame []byte
	request := ffmpegworker.FramesRequest{Times: []float64{float64(ms) / 1000}, Format: ffmpegworker.FormatJPEG,
		LongEdge: thumbnailEdge, Quality: thumbnailQuality}
	_, err := s.editing.Frames(ffmpegworker.WithPriority(ctx, ffmpegworker.Interactive), file, request, func(jpeg []byte) error {
		if frame != nil {
			return errors.New("more than one frame")
		}
		frame = bytes.Clone(jpeg)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", domain.ErrMediaUnavailable, err)
	}
	if frame == nil {
		return nil, fmt.Errorf("%w: no frame", domain.ErrMediaUnavailable)
	}
	return frame, nil
}
