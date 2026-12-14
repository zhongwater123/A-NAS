package photos

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"io"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The memories' exits (docs/architecture/photo-memories.md#出口): whatever
// surface a memory reaches, it goes through exit, which is
// memories_controls.gate of the offline experiment. First the read's own
// filter (Policy, the trash, hidden people, the member's decisions), then
// the surface's rules: a reminder only by day, at most twice a week and
// three days apart, never about a person; the public screens (e-ink, the
// companion) only libraries whose owner allowed them, no person stories,
// every member's decisions, and in the morning no faces; a short film at
// least six photos.

// MemorySurface is where a memory is shown.
type MemorySurface string

const (
	// SurfaceApp is the memories row of AI 聚合 and its slideshow.
	SurfaceApp MemorySurface = "app"
	// SurfacePush is the memories' reminder.
	SurfacePush MemorySurface = "push"
	// SurfaceEink and SurfaceCompanion are the public screens, seen by
	// whoever is in the room.
	SurfaceEink      MemorySurface = "eink"
	SurfaceCompanion MemorySurface = "companion"
	// SurfaceVideo is a memory handed to the montage center as a film.
	SurfaceVideo MemorySurface = "video"
	// SurfaceRecap is the year's memories.
	SurfaceRecap MemorySurface = "recap"
)

// MemorySurfaces are the six surfaces.
var MemorySurfaces = []MemorySurface{SurfaceApp, SurfacePush, SurfaceEink, SurfaceCompanion, SurfaceVideo, SurfaceRecap}

// ErrInvalidMemorySurface is a surface the memories do not reach.
var ErrInvalidMemorySurface = errors.New("invalid memory surface")

func (m MemorySurface) valid() bool { return slices.Contains(MemorySurfaces, m) }

func (m MemorySurface) public() bool { return m == SurfaceEink || m == SurfaceCompanion }

// The surfaces' rules (memories_controls).
const (
	// PushFrom and PushUntil are the local hours a reminder may go out in.
	PushFrom, PushUntil = 9, 21
	// PushPerWeek reminders at most in any seven days, PushGapDays apart.
	PushPerWeek, PushGapDays = 2, 3
	// MorningFrom and MorningUntil are the local hours the public screens
	// show no faces.
	MorningFrom, MorningUntil = 5, 10
	// VideoMinPhotos is the fewest photos a memory goes to a film with.
	VideoMinPhotos = 6
)

var (
	pushKinds   = []string{"on_this_day", "event", "trip"}
	publicKinds = []string{"on_this_day", "event", "trip", "theme"}
)

// localHour is the NAS's hour now.
func (s *Service) localHour() int { return s.now().In(s.location).Hour() }

// exitFilter is the read's filter for p, made for surface: the public
// screens keep to every member's decisions about the library, not only
// p's, since whoever is in the room sees them.
func (s *Service) exitFilter(ctx context.Context, p Principal, lib library, surface MemorySurface) (*memoryFilter, error) {
	f, err := s.memoryFilter(ctx, p, lib)
	if err != nil || !surface.public() {
		return f, err
	}
	if f.publicScreens, err = publicScreensOn(ctx, s.db, lib.id); err != nil {
		return nil, err
	}
	err = s.eachRow(ctx, `SELECT scope, key FROM story_preferences WHERE library_id = ? AND decision = 'hidden'`,
		[]any{lib.id}, func(rows *sql.Rows) error {
			var scope, key string
			if err := rows.Scan(&scope, &key); err != nil {
				return err
			}
			f.hidden[scope+"\x1f"+key] = true
			return nil
		})
	return f, err
}

// exit passes one stored story through surface at the local hour: the
// memory and its photos as the surface may show them, or false.
func (f *memoryFilter) exit(ctx context.Context, s *Service, p Principal, story storedStory, surface MemorySurface, hour int) (Memory, []Asset, bool) {
	switch {
	case surface == SurfacePush && (!slices.Contains(pushKinds, story.kind) || hour < PushFrom || hour >= PushUntil):
		return Memory{}, nil, false
	case surface.public() && (!f.publicScreens || !slices.Contains(publicKinds, story.kind)):
		return Memory{}, nil, false
	}
	memory, assets, ok := f.apply(ctx, s, p, story)
	if !ok {
		return Memory{}, nil, false
	}
	if surface.public() && hour >= MorningFrom && hour < MorningUntil {
		faces, err := s.withFaces(ctx, assets)
		if err != nil {
			return Memory{}, nil, false
		}
		assets = slices.DeleteFunc(assets, func(a Asset) bool { return faces[a.ID] })
		if len(assets) == 0 {
			return Memory{}, nil, false
		}
		if !slices.ContainsFunc(assets, func(a Asset) bool { return a.ID == memory.CoverID }) {
			memory.CoverID = assets[0].ID
		}
		memory.Photos = len(assets)
	}
	if surface == SurfaceVideo && len(assets) < VideoMinPhotos {
		return Memory{}, nil, false
	}
	return memory, assets, true
}

// withFaces is which of the assets show a face (not a pet's).
func (s *Service) withFaces(ctx context.Context, assets []Asset) (map[string]bool, error) {
	if len(assets) == 0 {
		return nil, nil
	}
	args := make([]any, len(assets))
	for i, a := range assets {
		args[i] = a.ID
	}
	faces := map[string]bool{}
	err := s.eachRow(ctx, `SELECT DISTINCT a.id FROM assets a JOIN occurrences o ON o.object_id = a.object_id
WHERE o.kind = 'face' AND a.id IN (`+sqlitedb.Placeholders(len(args))+`)`, args, func(rows *sql.Rows) error {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		faces[id] = true
		return nil
	})
	return faces, err
}

func publicScreensOn(ctx context.Context, q queryer, libraryID string) (bool, error) {
	var on bool
	err := q.QueryRowContext(ctx, "SELECT public_screens FROM libraries WHERE id = ?", libraryID).Scan(&on)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	return on, err
}

// switchPublicScreens lets a library's memories go on the public screens,
// or takes them off. Nothing is stored for the screens, so off clears
// nothing: the next exit leaves the library out.
func (s *Service) switchPublicScreens(ctx context.Context, tx *sql.Tx, p Principal, lib library, on bool) error {
	if was, err := publicScreensOn(ctx, tx, lib.id); err != nil || was == on {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE libraries SET public_screens = ? WHERE id = ?", on, lib.id); err != nil {
		return err
	}
	action := "library.public_screens_on"
	if !on {
		action = "library.public_screens_off"
	}
	return s.audit(ctx, tx, p.UserID, action, lib.id, "")
}

// ScreenMemory is what the public screens show: the best of today's
// memories that may go on them, with its cover.
type ScreenMemory struct {
	Memory
	// Cover is a thumbnail of the memory's cover, a JPEG; another of its
	// photos when the cover has none yet.
	Cover []byte `json:"cover"`
}

// screenPrincipal is how ScreenMemory reads: the public screens, seeing the
// libraries whose owner put their memories on them.
const screenPrincipal = "screen:public"

// ScreenMemory is the memory the public screens show now, or nil: of the
// libraries whose owner turned public screens on, today's memory with the
// highest score that the e-ink exit lets through at this hour. Only the
// e-ink screens ask, through the family center, which the photo service
// knows by its process (photoservice); there is no member behind the
// question, so the exit keeps to every member's decisions.
func (s *Service) ScreenMemory(ctx context.Context) (*ScreenMemory, error) {
	var libs []library
	err := s.eachRow(ctx, `SELECT `+libraryColumns+` FROM libraries WHERE public_screens = 1 AND memories = 1
ORDER BY kind = 'shared' DESC, id`, nil, func(rows *sql.Rows) error {
		lib, err := scanLibrary(rows)
		libs = append(libs, lib)
		return err
	})
	if err != nil || len(libs) == 0 {
		return nil, err
	}
	p := Principal{UserID: screenPrincipal, Screen: true}
	for _, lib := range libs {
		p.screenLibraries = append(p.screenLibraries, lib.id)
	}
	var best *Memory
	var bestAssets []Asset
	bestScore := 0.0
	hour := s.localHour()
	for _, lib := range libs {
		stories, err := s.lastStories(ctx, lib.id, "")
		if err != nil {
			return nil, err
		}
		if len(stories) == 0 {
			continue
		}
		filter, err := s.exitFilter(ctx, p, lib, SurfaceEink)
		if err != nil {
			return nil, err
		}
		for _, story := range stories {
			if best != nil && story.score <= bestScore {
				continue
			}
			if memory, assets, ok := filter.exit(ctx, s, p, story, SurfaceEink, hour); ok {
				best, bestAssets, bestScore = &memory, assets, story.score
			}
		}
	}
	if best == nil {
		return nil, nil
	}
	// The cover first, then the others in order.
	slices.SortStableFunc(bestAssets, func(a, b Asset) int {
		return cmp.Compare(boolRank(a.ID != best.CoverID), boolRank(b.ID != best.CoverID))
	})
	for _, asset := range bestAssets {
		cover, err := s.thumbnailBytes(ctx, p, asset.ID)
		if errors.Is(err, ErrThumbnailUnavailable) || errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		memory := *best
		memory.CoverID = asset.ID
		return &ScreenMemory{Memory: memory, Cover: cover}, nil
	}
	return nil, nil
}

func boolRank(b bool) int {
	if b {
		return 1
	}
	return 0
}

// maxScreenCover bounds a thumbnail read for the screens; thumbnails are
// far smaller.
const maxScreenCover = 4 << 20

// thumbnailBytes reads asset's thumbnail as p may.
func (s *Service) thumbnailBytes(ctx context.Context, p Principal, assetID string) ([]byte, error) {
	content, err := s.Thumbnail(ctx, p, assetID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = content.Reader.Close() }()
	data, err := io.ReadAll(io.LimitReader(content.Reader, maxScreenCover+1))
	if err == nil && len(data) > maxScreenCover {
		err = ErrThumbnailUnavailable
	}
	return data, err
}

// MemorySettings are a member's own settings of the memories.
type MemorySettings struct {
	// Reminders says whether the member gets the memories' reminder.
	Reminders bool `json:"reminders"`
}

// MemorySettingsOf is p's settings; a member who never set them gets the
// reminder.
func (s *Service) MemorySettingsOf(ctx context.Context, p Principal) (MemorySettings, error) {
	if !memoryReader(p) {
		return MemorySettings{}, ErrForbidden
	}
	settings := MemorySettings{Reminders: true}
	err := s.db.QueryRowContext(ctx, `SELECT reminders FROM memory_settings WHERE account_id = ?`, p.UserID).
		Scan(&settings.Reminders)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return settings, err
}

// SetMemorySettings stores p's settings.
func (s *Service) SetMemorySettings(ctx context.Context, p Principal, settings MemorySettings) (MemorySettings, error) {
	if !memoryReader(p) {
		return MemorySettings{}, ErrForbidden
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO memory_settings(account_id, reminders) VALUES(?, ?)
ON CONFLICT(account_id) DO UPDATE SET reminders = excluded.reminders`, p.UserID, settings.Reminders)
	return settings, err
}

// MemoryReminder is today's reminder for p, or nil: today's best memory p
// may be reminded of, when the hour, the week's quota and p's settings
// allow. The first call of the day that finds one records it, so later
// calls return the same one and the quota counts it once; a reminder whose
// memory p may no longer see is nil.
func (s *Service) MemoryReminder(ctx context.Context, p Principal) (*Memory, error) {
	if !memoryReader(p) {
		return nil, nil
	}
	settings, err := s.MemorySettingsOf(ctx, p)
	if err != nil || !settings.Reminders {
		return nil, err
	}
	local := s.now().In(s.location)
	if local.Hour() < PushFrom || local.Hour() >= PushUntil {
		return nil, nil
	}
	today := memories.DateOf(local)
	day := today.Format(dayLayout)
	var library, key string
	err = s.db.QueryRowContext(ctx, `SELECT library_id, story_key FROM memory_reminders WHERE account_id = ? AND day = ?`,
		p.UserID, day).Scan(&library, &key)
	if err == nil {
		memory, err := s.SurfaceMemory(ctx, p, library, key, SurfacePush)
		if errors.Is(err, ErrNotFound) {
			return nil, nil
		}
		return &memory.Memory, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	sent, err := s.strings(ctx, `SELECT day FROM memory_reminders WHERE account_id = ? AND day > ? ORDER BY day`,
		p.UserID, today.AddDate(0, 0, -7).Format(dayLayout))
	if err != nil {
		return nil, err
	}
	if !reminderAllowed(today, sent) {
		return nil, nil
	}
	best, err := s.bestForPush(ctx, p)
	if err != nil || best == nil {
		return nil, err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO memory_reminders(account_id, day, library_id, story_key, sent_at)
VALUES(?, ?, ?, ?, ?) ON CONFLICT(account_id, day) DO NOTHING`, p.UserID, day, best.LibraryID, best.Key,
		formatTime(s.now())); err != nil {
		return nil, err
	}
	// Two calls at once: the one recorded first is today's.
	return s.MemoryReminder(ctx, p)
}

// reminderAllowed is the quota (memories_controls.PushBudget): fewer than
// PushPerWeek reminders in the seven days to today, none of them fewer than
// PushGapDays ago.
func reminderAllowed(today memories.Date, sent []string) bool {
	recent := 0
	for _, day := range sent {
		d, err := time.Parse(dayLayout, day)
		if err != nil {
			continue
		}
		ago := memories.Days(d, today)
		if ago >= 7 {
			continue
		}
		if ago < PushGapDays {
			return false
		}
		recent++
	}
	return recent < PushPerWeek
}

// bestForPush is the memory p may be reminded of with the highest score of
// the day, across p's libraries.
func (s *Service) bestForPush(ctx context.Context, p Principal) (*Memory, error) {
	libs, err := s.memoryLibraries(ctx, p)
	if err != nil {
		return nil, err
	}
	var best *Memory
	bestScore := 0.0
	for _, lib := range libs {
		stories, err := s.lastStories(ctx, lib.id, "")
		if err != nil || len(stories) == 0 {
			if err != nil {
				return nil, err
			}
			continue
		}
		filter, err := s.exitFilter(ctx, p, lib, SurfacePush)
		if err != nil {
			return nil, err
		}
		for _, story := range stories {
			if best != nil && story.score <= bestScore {
				continue
			}
			if memory, _, ok := filter.exit(ctx, s, p, story, SurfacePush, s.localHour()); ok {
				best, bestScore = &memory, story.score
			}
		}
	}
	return best, nil
}

// YearMemories are the memories of a year p reads (the recap): those the
// daily passes showed that year, each once, as complete as they still are,
// in the order they were shown. Ones hidden since, or with too few photos
// left, are not.
func (s *Service) YearMemories(ctx context.Context, p Principal, year int) ([]Memory, error) {
	if !p.valid() {
		return nil, ErrForbidden
	}
	out := []Memory{}
	if !memoryReader(p) {
		return out, nil
	}
	libs, err := s.memoryLibraries(ctx, p)
	if err != nil {
		return nil, err
	}
	from := time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, lib := range libs {
		stories, err := s.scanStories(ctx, storyColumns+`
WHERE s.library_id = ? AND s.shown = 1 AND s.day >= ? AND s.day < ? ORDER BY s.day, s.score DESC, s.story_key`,
			lib.id, from.Format(dayLayout), from.AddDate(1, 0, 0).Format(dayLayout))
		if err != nil {
			return nil, err
		}
		filter, err := s.exitFilter(ctx, p, lib, SurfaceRecap)
		if err != nil {
			return nil, err
		}
		seen := map[string]bool{}
		for _, story := range stories {
			if seen[story.key] {
				continue
			}
			seen[story.key] = true
			if memory, _, ok := filter.exit(ctx, s, p, story, SurfaceRecap, s.localHour()); ok {
				out = append(out, memory)
			}
		}
	}
	slices.SortStableFunc(out, func(a, b Memory) int {
		if a.Day != b.Day {
			if a.Day < b.Day {
				return -1
			}
			return 1
		}
		return 0
	})
	return out, nil
}
