package family

import (
	"context"
	"errors"
	"maps"
	"time"
)

// Photos is the photo service as seen by one caller. Every answer is
// authorized by the photo service's own Policy for that caller (ADR 0029):
// the family center never decides who may see a photo.
type Photos interface {
	// Lookup returns those of ids that actor can see outside the trash,
	// keyed by asset ID. Unknown, trashed and hidden assets are absent.
	Lookup(ctx context.Context, actor Actor, ids []string) (map[string]Photo, error)
	// ScreenMemory is the memory the public screens show now, or nil. No
	// member asks: the photo service knows the family service by its
	// process and answers by its Policy for the public screens.
	ScreenMemory(ctx context.Context) (*ScreenMemory, error)
	// SelectSpan picks a memory out of ids, the photos of a baby's channel,
	// taken from from (inclusive) to to (exclusive) on the device's clock,
	// by the memories' rules; nil when there is none, ErrMemoriesOff when
	// the photo service picks none now. Only photos of the shared library
	// that actor can see count. Asked with no ids it only says whether it
	// picks them: nil or ErrMemoriesOff.
	SelectSpan(ctx context.Context, actor Actor, ids []string, from, to time.Time) (*SpanPicks, error)
}

// ScreenMemory is a memory for the public screens: its words and its
// cover, a JPEG thumbnail.
type ScreenMemory struct {
	Key, Title, Why, CoverID string
	Photos                   int
	Cover                    []byte
}

// Photo is what a channel needs to know about a photo or video.
type Photo struct {
	ID      string
	TakenAt *time.Time
	// ImportedAt is when the photo was uploaded, which dates a photo that
	// does not say when it was taken.
	ImportedAt time.Time
	Video      bool
	// Shared reports whether the asset is in the shared library; channels
	// hold only shared photos.
	Shared bool
}

// lookupBatch bounds the IDs sent in one request to the photo service.
const lookupBatch = 500

// lookup asks Photos about ids in batches. Without a photo service, no
// photo is visible.
func (s *Store) lookup(ctx context.Context, actor Actor, ids []string) (map[string]Photo, error) {
	found := map[string]Photo{}
	if len(ids) == 0 {
		return found, nil
	}
	if s.photos == nil {
		return nil, ErrPhotosUnavailable
	}
	for start := 0; start < len(ids); start += lookupBatch {
		batch, err := s.photos.Lookup(ctx, actor, ids[start:min(start+lookupBatch, len(ids))])
		if err != nil {
			return nil, ErrPhotosUnavailable
		}
		maps.Copy(found, batch)
	}
	return found, nil
}

// readable asks Photos which of ids actor can see, to show them. When the
// photo service cannot answer, known is false and every stored photo stands:
// pages show placeholders until the photo service is back, and it still
// authorizes every thumbnail and original. Writes that name photos use
// lookup, and refuse instead.
func (s *Store) readable(ctx context.Context, actor Actor, ids []string) (visible map[string]Photo, known bool, err error) {
	visible, err = s.lookup(ctx, actor, ids)
	if errors.Is(err, ErrPhotosUnavailable) {
		return nil, false, nil
	}
	return visible, err == nil, err
}
