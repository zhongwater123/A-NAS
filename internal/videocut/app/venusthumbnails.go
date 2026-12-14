package app

import (
	"bytes"
	"context"
	"errors"
	"image/jpeg"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// MaxVenusThumbnailBytes limits the small JPEGs saved during local import.
// The browser's first-frame canvas has a maximum side of 480 pixels.
const MaxVenusThumbnailBytes = 128 << 10
const maxVenusThumbnailSide = 480

// ErrVenusThumbnailSpace indicates that there is no confirmed space for the JPEG.
var ErrVenusThumbnailSpace = errors.New("cannot confirm room for the thumbnail outside the volume's reserve")

func (s *Store) SaveVenusThumbnail(ctx context.Context, owner, projectID, fileID string, image []byte) error {
	if projectID == VenusSampleID {
		return domain.ErrSampleReadOnly
	}
	if len(image) == 0 || len(image) > MaxVenusThumbnailBytes {
		return domain.ErrInvalid
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(image))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > maxVenusThumbnailSide || cfg.Height > maxVenusThumbnailSide {
		return domain.ErrInvalid
	}
	if _, err := jpeg.Decode(bytes.NewReader(image)); err != nil {
		return domain.ErrInvalid
	}
	room, roomErr := s.admits(s.root, int64(len(image)))
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		cutoff := s.reportCutoff()
		if roomErr == nil && room {
			return tx.SaveVenusThumbnail(ctx, owner, projectID, fileID, image, cutoff)
		}
		saved, err := tx.HasVenusThumbnail(ctx, owner, projectID, fileID, cutoff)
		if err != nil || saved {
			return err
		}
		return ErrVenusThumbnailSpace
	})
	if errors.Is(err, db.ErrNotFound) {
		return domain.ErrNotFound
	}
	return err
}

func (s *Store) VenusThumbnail(ctx context.Context, owner, projectID, fileID string) ([]byte, error) {
	image, err := s.db.VenusThumbnail(ctx, owner, projectID, fileID, s.reportCutoff())
	if errors.Is(err, db.ErrNotFound) {
		return nil, domain.ErrNotFound
	}
	return image, err
}
