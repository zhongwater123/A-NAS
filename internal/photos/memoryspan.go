package photos

import (
	"context"
	"errors"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// MaxSpanPhotos bounds the photos one SelectSpan chooses among: a few years
// of a busy baby channel.
const MaxSpanPhotos = 5000

// ErrInvalidSpan means a SelectSpan's days do not make a span; ErrSpansOff
// that the shared library picks none now.
var (
	ErrInvalidSpan = errors.New("invalid memory span")
	ErrSpansOff    = errors.New("the babies' memories are off")
)

// SpanRequest names the photos to pick a memory from and the days whose
// photos count, From inclusive and To exclusive, as YYYY-MM-DD on the
// NAS's clock.
type SpanRequest struct {
	AssetIDs []string `json:"assetIds"`
	From     string   `json:"from"`
	To       string   `json:"to"`
}

// SpanPicks is the memory picked: its photos in capture order and its
// cover, one of them.
type SpanPicks struct {
	Picks   []string `json:"picks"`
	CoverID string   `json:"coverId"`
}

// SelectSpan picks a memory out of photos the caller names, by the daily
// pass's rules (K1, S2, V1, K5), for R7's baby memories: the family center
// names a channel's photos and a month of life, and never learns more of
// them than which were picked (docs/architecture/photo-memories.md#宝宝月龄r7).
//
// Only photos of the shared library the caller sees count, since every
// member of the family is shown the memory; a photo the caller cannot see is
// as absent as one that does not exist. Photos taken outside the span,
// without a capture time, and those the daily pass leaves out (videos,
// screenshots, documents, sensitive pictures, hidden people) do not count
// either. With fewer than memories.MinShownPicks photos to pick there is no
// memory: nil. With the shared library's memories off, or the babies'
// memories neither reviewed (memories.Product.BabyMonths) nor on trial
// there (memorytrial.go), it answers ErrSpansOff: the family center then
// keeps no answer, and the memory comes as soon as they are turned on.
// Asked with no photos it only says that: ErrSpansOff or nil, so that the
// family center shows a kept memory only while they are on.
func (s *Service) SelectSpan(ctx context.Context, p Principal, request SpanRequest) (*SpanPicks, error) {
	if !memoryReader(p) {
		return nil, ErrForbidden
	}
	if len(request.AssetIDs) > MaxSpanPhotos {
		return nil, ErrTooManyIDs
	}
	from, errFrom := time.Parse(time.DateOnly, request.From)
	to, errTo := time.Parse(time.DateOnly, request.To)
	if errFrom != nil || errTo != nil || !from.Before(to) {
		return nil, ErrInvalidSpan
	}
	opts, err := s.memoryOptions(ctx, s.sharedLibraryID)
	if err != nil {
		return nil, err
	}
	var on bool
	if err := s.db.QueryRowContext(ctx, `SELECT memories FROM libraries WHERE id = ?`, s.sharedLibraryID).Scan(&on); err != nil {
		return nil, err
	}
	if !on || !opts.BabyMonths {
		return nil, ErrSpansOff
	}
	seen := map[string]bool{}
	for start := 0; start < len(request.AssetIDs); start += MaxLookup {
		found, err := s.Lookup(ctx, p, request.AssetIDs[start:min(start+MaxLookup, len(request.AssetIDs))])
		if err != nil {
			return nil, err
		}
		for _, item := range found {
			if item.Shared {
				seen[item.Asset.ID] = true
			}
		}
	}
	if len(seen) < memories.MinShownPicks {
		return nil, nil
	}
	all, objectOf, err := s.memoryPhotos(ctx, s.sharedLibraryID, seen)
	if err != nil {
		return nil, err
	}
	var inSpan []*memories.Photo
	for _, photo := range all {
		if photo.Timed() && !photo.TakenAt.Before(from) && photo.TakenAt.Before(to) {
			inSpan = append(inSpan, photo)
		}
	}
	picks, cover, ok := memories.Span(inSpan, opts, s.memoryVectorLoader(ctx, objectOf))
	if !ok {
		return nil, nil
	}
	return &SpanPicks{Picks: picks, CoverID: cover}, nil
}
