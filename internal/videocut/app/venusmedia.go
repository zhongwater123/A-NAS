package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's media of a Venus project's videos (#885): a frame for the
// shot cards and candidates (getVideoCutFrame), and the preview proxy the
// player plays (getVideoCutProxy; docs/architecture/venus-cut.md, decision 1).

// Proxies are the preview proxies of the projects' videos: 720p, H.264, 30
// frames a second, no sound, MP4, made in advance from each video a project
// is given and kept in VideoCut's project directory, deleted with the
// project (docs/architecture/venus-cut.md, decision 1, as #841 measured).
// Making them is step 10a, which belongs to preprocessing and whose owner is
// still to be decided; until it is done the store has none (Options.Proxies
// is nil) and every proxy is ErrProxyNotReady.
//
// What 10a gives here: Open for the proxy GET .../proxy serves, which
// answers Range from the file. The proxy's state also goes on the asset
// listVideoCutProjectAssets answers (VideoCutProjectAsset.proxy: pending,
// ready, failed), required again once proxies are made; that list is 9b's
// (M7-4) and takes it from the same place.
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
			return project.row.GrantID, file.ObjectID, nil
		}
	}
	return "", "", domain.ErrNotFound
}

// VenusFrame is a frame of owner's project id's video assetID at ms
// milliseconds, as Thumbnail takes it: a JPEG 320 on its longer side, from
// the original in the photo library. Any state once the video arrived: the
// start page's cover is one too. A video gone from the library, or no longer
// the content the project was given, is ErrNotFound; a grant revoked with
// the project too.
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
	frame, err := s.frameOf(ctx, grantID, assetID, object, ms)
	if errors.Is(err, domain.ErrGrantRevoked) {
		return nil, domain.ErrNotFound
	}
	return frame, err
}

// VenusProxy opens the preview proxy of owner's project id's video assetID
// (getVideoCutProxy). ErrNotFound for a video not the project's;
// ErrProxyNotReady and ErrProxyFailed as Proxies say, and ErrProxyNotReady
// for every video while no proxies are made (step 10a).
func (s *Store) VenusProxy(ctx context.Context, owner, id, assetID string) (*os.File, error) {
	_, object, err := s.venusVideo(ctx, owner, id, assetID)
	if err != nil {
		return nil, err
	}
	if s.proxies == nil {
		return nil, domain.ErrProxyNotReady
	}
	return s.proxies.Open(ctx, id, assetID, object)
}

// frameOf is a frame of grant grantID's video assetID at ms milliseconds,
// a JPEG whose longer side is thumbnailEdge, taken by the FFmpeg Worker
// while the member waits. object is the content the project holds of it:
// another one is ErrNotFound, and "" takes the one there. A grant revoked is
// ErrGrantRevoked, as GrantError says.
func (s *Store) frameOf(ctx context.Context, grantID, assetID, object string, ms int64) ([]byte, error) {
	select {
	case s.thumbnails <- struct{}{}:
		defer func() { <-s.thumbnails }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	file, opened, err := s.grants.Open(ctx, grantID, assetID)
	if assetGone(err) {
		return nil, domain.ErrNotFound // there is no frame of it
	}
	if err != nil {
		return nil, domain.GrantError(err)
	}
	defer func() { _ = file.Close() }()
	if object != "" && opened != object {
		return nil, domain.ErrNotFound // the video is not the one the project holds
	}
	var frame []byte
	request := ffmpegworker.FramesRequest{Times: []float64{float64(ms) / 1000}, Format: ffmpegworker.FormatJPEG,
		LongEdge: thumbnailEdge, Quality: thumbnailQuality}
	_, err = s.editing.Frames(ffmpegworker.WithPriority(ctx, ffmpegworker.Interactive), file, request, func(jpeg []byte) error {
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
