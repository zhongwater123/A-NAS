package family

import (
	"context"
	"errors"
	"strconv"
	"strings"
)

// The memories page is what a memories screen shows
// (docs/specs/eink-screens-second-batch.md, “回忆”): one of today's memories
// from the photo service, with its cover. Which memory, which photos and
// whether any may go on a screen in a shared room are the photo service's
// to decide (docs/architecture/photo-memories.md#出口); the family center
// only lays out what it is given and keeps nothing of it.

// The words of a memories screen without a memory.
const (
	memoryNone     = "今天没有回忆"
	memoryNoneHint = "在相册的 AI 设置里打开“回忆上公共屏”后，这里放往年今天的照片"
)

// MemoryPage is what a memories screen says: a memory's title, why it is
// today's and how many photos it has, and its cover; without a memory,
// Title and Why say so and Cover is empty.
type MemoryPage struct {
	Story   string `json:"story,omitempty"`
	Title   string `json:"title"`
	Why     string `json:"why"`
	Photos  string `json:"photos,omitempty"`
	CoverID string `json:"coverId,omitempty"`
	Cover   []byte `json:"-"`
}

// Key names what the page shows, as Board.Key does: the memory, its cover
// and its words.
func (p MemoryPage) Key() string {
	return pictureKey(strings.Join([]string{"memory", p.Story, p.CoverID, p.Title, p.Why, p.Photos}, "\n"))
}

// ScreenMemory asks the photo service for the memory the public screens
// show now. Without a photo service there is none; a photo service that
// does not answer is ErrPhotosUnavailable, and the screen keeps what it
// shows until it asks again.
func (s *Store) ScreenMemory(ctx context.Context) (MemoryPage, error) {
	none := MemoryPage{Title: memoryNone, Why: memoryNoneHint}
	if s.photos == nil {
		return none, nil
	}
	memory, err := s.photos.ScreenMemory(ctx)
	if err != nil {
		return MemoryPage{}, errors.Join(ErrPhotosUnavailable, err)
	}
	if memory == nil {
		return none, nil
	}
	page := MemoryPage{Story: memory.Key, Title: memory.Title, Why: memory.Why, CoverID: memory.CoverID, Cover: memory.Cover}
	if memory.Photos > 0 {
		page.Photos = strconv.Itoa(memory.Photos) + " 张照片"
	}
	return page, nil
}
