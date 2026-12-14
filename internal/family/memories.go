package family

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

// Baby memories (R7, docs/architecture/photo-memories.md#宝宝月龄r7): on a
// baby's 满月, 百天, every full month before the first birthday, 周岁 and
// every later birthday, the photo service picks the channel's photos of
// that span of life by the memories' rules. The family center works out the
// days, keeps the picks and shows them to the family; the photo service
// never learns whose photos it picked.

const (
	// memoryWindow is how many days a memory stays in its baby's channel;
	// the photos' AI 聚合 shows it on its day only.
	memoryWindow = 7
	// memoryRetry is how long a day with nothing to pick waits before it is
	// asked again: photos of the day may still be added.
	memoryRetry = time.Hour
	// minMemoryPhotos is the fewest photos a member must see of a memory
	// for it to be shown (memories.MinShownPicks).
	minMemoryPhotos = 3
	// maxMemoryPhotos bounds the channel photos one memory is picked from
	// (photos.MaxSpanPhotos).
	maxMemoryPhotos = 5000
)

// SpanPicks is a memory the photo service picked: its photos in capture
// order and its cover, one of them.
type SpanPicks struct {
	Picks   []string
	CoverID string
}

// memoryDay is one of a baby's memory days and the span of life whose
// photos it recalls, From inclusive and To exclusive.
type memoryDay struct {
	Key           string
	Day, From, To time.Time
	Title, Why    string
}

// memoryDays lists the memory days of a baby born on birth that may fall
// near today: 满月, every full month to the eleventh, 百天, 周岁, and the
// birthdays around today's age.
func memoryDays(birth, today time.Time) []memoryDay {
	days := []memoryDay{{Key: "month-1", Day: addMonths(birth, 1), From: birth, To: addMonths(birth, 1),
		Title: "满月", Why: "出生后的第一个月"}}
	for month := 2; month <= 11; month++ {
		days = append(days, memoryDay{Key: fmt.Sprintf("month-%d", month), Day: addMonths(birth, month),
			From: addMonths(birth, month-1), To: addMonths(birth, month),
			Title: fmt.Sprintf(" %d 个月了", month), Why: fmt.Sprintf("出生后第 %d 个月", month)})
	}
	hundred := birth.AddDate(0, 0, 99)
	days = append(days,
		memoryDay{Key: "day-100", Day: hundred, From: birth, To: hundred, Title: "百天", Why: "出生后的一百天"},
		memoryDay{Key: "year-1", Day: addMonths(birth, 12), From: birth, To: addMonths(birth, 12),
			Title: "周岁", Why: "出生后的第一年"})
	age := today.Year() - birth.Year()
	for years := max(2, age-1); years <= min(100, age+1); years++ {
		days = append(days, memoryDay{Key: fmt.Sprintf("birthday-%d", years), Day: addMonths(birth, 12*years),
			From: addMonths(birth, 12*(years-1)), To: addMonths(birth, 12*years),
			Title: fmt.Sprintf(" %d 岁生日", years), Why: fmt.Sprintf("%d 岁到 %d 岁这一年", years-1, years)})
	}
	return days
}

// latestMemoryDay is the baby's latest memory day of the last memoryWindow
// days, today included.
func latestMemoryDay(birth, today time.Time) (memoryDay, bool) {
	var latest memoryDay
	found := false
	for _, day := range memoryDays(birth, today) {
		if day.Day.After(today) || today.Sub(day.Day) >= memoryWindow*24*time.Hour {
			continue
		}
		if !found || day.Day.After(latest.Day) {
			latest, found = day, true
		}
	}
	return latest, found
}

// BabyMemory is a baby's memory of a span of life as one member is shown
// it: only the photos that member can see.
type BabyMemory struct {
	BabyID   string `json:"babyId"`
	BabyName string `json:"babyName"`
	// Key names the memory among all memories, the photos' included:
	// "baby:" with the baby's ID and the day's key, as "month-3".
	Key string `json:"key"`
	// Day is the memory's day, YYYY-MM-DD; Today reports whether it is today.
	Day     string   `json:"day"`
	Today   bool     `json:"today"`
	Title   string   `json:"title"`
	Why     string   `json:"why"`
	CoverID string   `json:"coverId"`
	Photos  []string `json:"photos"`
}

// Memories lists the latest memory of each baby from the last
// memoryWindow days, newest first, as actor is shown them. A day's photos
// are picked the first time a member asks, with that member's session, and
// kept; each member is then shown only the picks they can see, and none
// when fewer than minMemoryPhotos remain.
func (s *Store) Memories(ctx context.Context, actor Actor) ([]BabyMemory, error) {
	if _, _, err := s.requireMember(ctx, s.db, actor); err != nil {
		return nil, err
	}
	babies, err := s.babies(ctx, s.db, false)
	if err != nil {
		return nil, err
	}
	today := s.today()
	shown := []BabyMemory{}
	for _, baby := range babies {
		birth, ok := parseDate(baby.BirthDate)
		if !ok {
			continue
		}
		day, ok := latestMemoryDay(birth, today)
		if !ok {
			continue
		}
		picked, err := s.memoryPicks(ctx, actor, baby.ID, day)
		if err != nil {
			return nil, err
		}
		if picked == nil {
			continue
		}
		visible, err := s.lookup(ctx, actor, picked.Picks)
		if err != nil {
			return nil, err
		}
		memory := BabyMemory{BabyID: baby.ID, BabyName: baby.Name, Key: "baby:" + baby.ID + ":" + day.Key,
			Day: day.Day.Format(dateLayout), Today: day.Day.Equal(today), Title: baby.Name + day.Title, Why: day.Why,
			Photos: []string{}}
		for _, id := range picked.Picks {
			if photo, ok := visible[id]; ok && !photo.Video {
				memory.Photos = append(memory.Photos, id)
			}
		}
		if len(memory.Photos) < minMemoryPhotos {
			continue
		}
		memory.CoverID = memory.Photos[0]
		if slices.Contains(memory.Photos, picked.CoverID) {
			memory.CoverID = picked.CoverID
		}
		shown = append(shown, memory)
	}
	slices.SortStableFunc(shown, func(a, b BabyMemory) int { return cmp.Compare(b.Day, a.Day) })
	return shown, nil
}

// memoryPicks is the kept pick of a baby's memory day, picked now when
// there is none: none yet, kept for another birth date, or an empty pick
// older than memoryRetry. nil means there is nothing to show. A kept pick
// is shown only while the photo service picks the babies' memories, so
// that turning them off hides it at once (spansOn).
func (s *Store) memoryPicks(ctx context.Context, actor Actor, babyID string, day memoryDay) (*SpanPicks, error) {
	var storedDay, picks, cover, pickedAt string
	err := s.db.QueryRowContext(ctx, `SELECT day, picks, cover_id, picked_at FROM baby_memories
WHERE baby_id = ? AND memory_key = ?`, babyID, day.Key).Scan(&storedDay, &picks, &cover, &pickedAt)
	switch {
	case err == nil && storedDay == day.Day.Format(dateLayout):
		var kept []string
		if json.Unmarshal([]byte(picks), &kept) == nil && (len(kept) > 0 || s.now().Sub(parseTime(pickedAt)) < memoryRetry) {
			if len(kept) == 0 {
				return nil, nil
			}
			if err := s.spansOn(ctx, actor, day); errors.Is(err, ErrMemoriesOff) {
				return nil, nil
			} else if err != nil {
				return nil, err
			}
			return &SpanPicks{Picks: kept, CoverID: cover}, nil
		}
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return nil, err
	}
	ids, err := s.channelPhotosIn(ctx, babyID, day)
	if err != nil {
		return nil, err
	}
	if len(ids) < minMemoryPhotos {
		return nil, nil
	}
	if s.photos == nil {
		return nil, ErrPhotosUnavailable
	}
	picked, err := s.photos.SelectSpan(ctx, actor, ids, day.From, day.To)
	if errors.Is(err, ErrMemoriesOff) {
		// Nothing is kept: the memory comes as soon as they are on.
		return nil, nil
	}
	if err != nil {
		return nil, ErrPhotosUnavailable
	}
	kept := SpanPicks{Picks: []string{}}
	if picked != nil {
		kept = *picked
	}
	encoded, err := json.Marshal(kept.Picks)
	if err != nil {
		return nil, err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO baby_memories(baby_id, memory_key, day, picks, cover_id, picked_at)
VALUES(?, ?, ?, ?, ?, ?)
ON CONFLICT(baby_id, memory_key) DO UPDATE SET day = excluded.day, picks = excluded.picks, cover_id = excluded.cover_id,
    picked_at = excluded.picked_at`,
		babyID, day.Key, day.Day.Format(dateLayout), string(encoded), kept.CoverID, formatTime(s.now())); err != nil {
		return nil, err
	}
	if len(kept.Picks) == 0 {
		return nil, nil
	}
	return &kept, nil
}

// spansOn asks the photo service whether it picks the babies' memories now:
// asked with no photos, it only says so. ErrMemoriesOff means it does not.
func (s *Store) spansOn(ctx context.Context, actor Actor, day memoryDay) error {
	if s.photos == nil {
		return ErrPhotosUnavailable
	}
	_, err := s.photos.SelectSpan(ctx, actor, nil, day.From, day.To)
	if err != nil && !errors.Is(err, ErrMemoriesOff) {
		return ErrPhotosUnavailable
	}
	return err
}

// channelPhotosIn lists the photos of a baby's channel that may have been
// taken in the day's span: the album's photos, not videos, whose capture
// time is unknown here or within a day of the span (the photo service
// knows each photo's time on the device's clock, and has the last word).
func (s *Store) channelPhotosIn(ctx context.Context, babyID string, day memoryDay) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT DISTINCT p.asset_id FROM record_photos p JOIN records r ON r.id = p.record_id
WHERE r.baby_id = ? AND r.deleted_at IS NULL AND p.role = 'album' AND p.video = 0
    AND (p.taken_at IS NULL OR (p.taken_at >= ? AND p.taken_at < ?))
ORDER BY p.taken_at IS NULL, p.taken_at, p.asset_id LIMIT ?`,
		babyID, formatTime(day.From.AddDate(0, 0, -1)), formatTime(day.To.AddDate(0, 0, 1)), maxMemoryPhotos)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
