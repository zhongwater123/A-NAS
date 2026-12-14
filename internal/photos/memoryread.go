package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// Reading the memories (docs/architecture/photo-memories.md#权限): the
// stories the daily pass stored are filtered again on every read, by the
// current Policy, the trash, hidden people and the reader's own decisions;
// the pass's result is not trusted. What a member does with a memory is
// stored for that member only and never enters the activity record (L1).

// ErrInvalidMemoryAction is an action the memories do not take.
var ErrInvalidMemoryAction = errors.New("invalid memory action")

// Memory is one of today's memories as a member sees it.
type Memory struct {
	LibraryID string `json:"libraryId"`
	// Key names the story; it stays the same when the story is chosen again.
	Key  string `json:"key"`
	Kind string `json:"kind"`
	// Day is the day the daily pass chose it, local time (YYYY-MM-DD).
	Day   string `json:"day"`
	Title string `json:"title"`
	// Why is one line on why it is shown today.
	Why     string `json:"why"`
	CoverID string `json:"coverId"`
	Photos  int    `json:"photos"`
}

// MemoryDetail is a memory with its photos in capture order.
type MemoryDetail struct {
	Memory
	Assets []Asset `json:"assets"`
}

// MemoryActionKinds are the actions a member may record (spec "行为"):
// shown, open and finish are views; hide, less and remove are decisions the
// next reads and passes keep to; favorite is recorded only.
var MemoryActionKinds = []string{"shown", "open", "finish", "hide", "less", "remove", "favorite"}

// MemoryAction is what a member did with a memory.
type MemoryAction struct {
	Kind    string
	AssetID string
}

// MemoryPreference is one of a member's decisions about the memories.
type MemoryPreference struct {
	ID        string `json:"id"`
	LibraryID string `json:"libraryId"`
	// Scope is story, kind, person, theme or asset; Key what it names.
	Scope     string    `json:"scope"`
	Key       string    `json:"key"`
	Decision  string    `json:"decision"`
	CreatedAt time.Time `json:"createdAt"`
}

// memoryReader says whether p reads memories at all: a member does, for
// itself; an assistant, a project grant and Administrative Viewing Mode do
// not.
func memoryReader(p Principal) bool { return p.valid() && !p.Assistant && !p.Grant && !p.Screen }

// memoryLibraries is the libraries whose memories p reads: its own private
// library and the shared one.
func (s *Service) memoryLibraries(ctx context.Context, p Principal) ([]library, error) {
	own, hasOwn, err := s.ownLibrary(ctx, p)
	if err != nil {
		return nil, err
	}
	shared, err := s.libraryByID(ctx, s.db, s.sharedLibraryID)
	if err != nil {
		return nil, err
	}
	if hasOwn {
		return []library{own, shared}, nil
	}
	return []library{shared}, nil
}

// memoryLibrary is a library whose memories p reads, or ErrNotFound: one it
// sees only through Administrative Viewing Mode has none for p.
func (s *Service) memoryLibrary(ctx context.Context, q queryer, p Principal, libraryID string) (library, error) {
	if !p.valid() {
		return library{}, ErrForbidden
	}
	lib, err := s.visibleLibrary(ctx, q, p, libraryID)
	if err != nil {
		return library{}, err
	}
	if !memoryReader(p) || viewingOnly(p, lib) {
		return library{}, ErrNotFound
	}
	return lib, nil
}

// Memories returns today's memories in the libraries p reads: the stories
// of each library's last daily pass, filtered for p. With viewing set (an
// administrator viewing another member's library) there are none.
func (s *Service) Memories(ctx context.Context, p Principal, viewing string) ([]Memory, error) {
	return s.SurfaceMemories(ctx, p, viewing, SurfaceApp)
}

// SurfaceMemories returns today's memories in the libraries p reads as one
// surface may show them now (memoryexit.go), best first within a library.
func (s *Service) SurfaceMemories(ctx context.Context, p Principal, viewing string, surface MemorySurface) ([]Memory, error) {
	if !surface.valid() {
		return nil, ErrInvalidMemorySurface
	}
	if !p.valid() {
		return nil, ErrForbidden
	}
	out := []Memory{}
	if viewing != "" || !memoryReader(p) {
		return out, nil
	}
	libs, err := s.memoryLibraries(ctx, p)
	if err != nil {
		return nil, err
	}
	for _, lib := range libs {
		stories, err := s.lastStories(ctx, lib.id, "")
		if err != nil {
			return nil, err
		}
		if len(stories) == 0 {
			continue
		}
		filter, err := s.exitFilter(ctx, p, lib, surface)
		if err != nil {
			return nil, err
		}
		for _, story := range stories {
			if memory, _, ok := filter.exit(ctx, s, p, story, surface, s.localHour()); ok {
				out = append(out, memory)
			}
		}
	}
	return out, nil
}

// Memory returns one memory of a library with its photos, filtered for p
// as Memories filters it; a memory p may not see is ErrNotFound.
func (s *Service) Memory(ctx context.Context, p Principal, libraryID, key string) (MemoryDetail, error) {
	return s.SurfaceMemory(ctx, p, libraryID, key, SurfaceApp)
}

// SurfaceMemory returns one memory as a surface may show it now.
func (s *Service) SurfaceMemory(ctx context.Context, p Principal, libraryID, key string, surface MemorySurface) (MemoryDetail, error) {
	if !surface.valid() {
		return MemoryDetail{}, ErrInvalidMemorySurface
	}
	lib, err := s.memoryLibrary(ctx, s.db, p, libraryID)
	if err != nil {
		return MemoryDetail{}, err
	}
	stories, err := s.lastStories(ctx, lib.id, key)
	if err != nil {
		return MemoryDetail{}, err
	}
	if len(stories) == 0 {
		return MemoryDetail{}, ErrNotFound
	}
	filter, err := s.exitFilter(ctx, p, lib, surface)
	if err != nil {
		return MemoryDetail{}, err
	}
	memory, assets, ok := filter.exit(ctx, s, p, stories[0], surface, s.localHour())
	if !ok {
		return MemoryDetail{}, ErrNotFound
	}
	return MemoryDetail{Memory: memory, Assets: assets}, nil
}

// storedStory is a row of stories the daily pass chose.
type storedStory struct {
	day, key, kind string
	anchor         time.Time
	picks          []string
	cover          string
	candidates     int
	score          float64
	// title is the reader's title written from the story's facts, or "";
	// titlePeople the people it names (memorytitles.go).
	title       string
	titlePeople []string
}

// lastStories reads the stories a library's last daily pass chose; with key,
// only that story, from the last day it was chosen, so that a memory opened
// from yesterday's notification still opens.
func (s *Service) lastStories(ctx context.Context, library, key string) ([]storedStory, error) {
	columns := storyColumns
	query := columns + `
WHERE s.library_id = ? AND s.shown = 1 AND s.day = (SELECT day FROM memory_runs WHERE library_id = ?) ORDER BY s.score DESC, s.story_key`
	args := []any{library, library}
	if key != "" {
		query = columns + `
WHERE s.library_id = ? AND s.shown = 1 AND s.story_key = ? ORDER BY s.day DESC LIMIT 1`
		args = []any{library, key}
	}
	return s.scanStories(ctx, query, args...)
}

// storyColumns are what scanStories reads, from stories s and story_titles t.
const storyColumns = `SELECT s.day, s.story_key, s.kind, s.anchor_date, s.picks, s.cover_asset_id, s.candidates, s.score,
IFNULL(t.title, ''), IFNULL(t.people, '[]') FROM stories s LEFT JOIN story_titles t ON t.library_id = s.library_id
AND t.story_key = s.story_key AND t.facts = s.facts AND t.source = 'model'`

// scanStories reads the stored stories a query of storyColumns returns.
func (s *Service) scanStories(ctx context.Context, query string, args ...any) ([]storedStory, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []storedStory
	for rows.Next() {
		var story storedStory
		var anchor, picks, people string
		if err := rows.Scan(&story.day, &story.key, &story.kind, &anchor, &picks, &story.cover, &story.candidates,
			&story.score, &story.title, &people); err != nil {
			return nil, err
		}
		if json.Unmarshal([]byte(people), &story.titlePeople) != nil {
			story.title = ""
		}
		if story.anchor, err = time.Parse(dayLayout, anchor); err != nil {
			continue
		}
		if json.Unmarshal([]byte(picks), &story.picks) != nil {
			continue
		}
		out = append(out, story)
	}
	return out, errors.Join(rows.Err(), rows.Close())
}

// memoryFilter is what a read leaves out of a library's stories for p.
type memoryFilter struct {
	lib library
	// peopleOn says whether the library recognises people and pets;
	// publicScreens, read for the public surfaces only, whether its owner
	// lets its memories go on them.
	peopleOn, publicScreens bool
	// trialShown says whether stories of the kinds on trial show: the
	// product makes them, or the library tries them (memorytrial.go).
	trialShown bool
	// hidden is p's decisions by scope and key; less is not read here.
	hidden map[string]bool
	// hiddenPeople is the library's hidden people; showingHidden the
	// photos (content objects) one of them is in.
	hiddenPeople  map[string]bool
	showingHidden map[string]bool
	names         map[string]string
	labels        map[string]string
	today         memories.Date
	// location is the NAS's time zone, in which photos have their day.
	location *time.Location
}

func (s *Service) memoryFilter(ctx context.Context, p Principal, lib library) (*memoryFilter, error) {
	f := &memoryFilter{lib: lib, location: s.location, hidden: map[string]bool{}, hiddenPeople: map[string]bool{}, showingHidden: map[string]bool{},
		names: map[string]string{}, labels: map[string]string{}, today: memories.DateOf(s.now().In(s.location))}
	var err error
	if err := s.db.QueryRowContext(ctx, `SELECT people FROM libraries WHERE id = ?`, lib.id).Scan(&f.peopleOn); err != nil {
		return nil, err
	}
	opts, err := s.memoryOptions(ctx, lib.id)
	if err != nil {
		return nil, err
	}
	f.trialShown = opts.PeopleAndThemes
	if f.hidden, err = s.hiddenDecisions(ctx, p, lib.id); err != nil {
		return nil, err
	}
	if f.peopleOn {
		if f.names, f.hiddenPeople, err = s.libraryPeople(ctx, lib.id); err != nil {
			return nil, err
		}
		showing, err := s.strings(ctx, `SELECT DISTINCT o.object_id FROM person_occurrences po
JOIN occurrences o ON o.id = po.occurrence_id JOIN people pe ON pe.id = po.person_id
WHERE po.library_id = ? AND pe.hidden = 1`, lib.id)
		if err != nil {
			return nil, err
		}
		for _, object := range showing {
			f.showingHidden[object] = true
		}
	}
	for _, label := range s.labels.Labels {
		f.labels[label.ID] = label.Name
	}
	return f, nil
}

// hiddenDecisions is p's decisions to hide, by scope and key.
func (s *Service) hiddenDecisions(ctx context.Context, p Principal, library string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT scope, key FROM story_preferences
WHERE account_id = ? AND library_id = ? AND decision = 'hidden'`, p.UserID, library)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hidden := map[string]bool{}
	for rows.Next() {
		var scope, key string
		if err := rows.Scan(&scope, &key); err != nil {
			return nil, err
		}
		hidden[scope+"\x1f"+key] = true
	}
	return hidden, errors.Join(rows.Err(), rows.Close())
}

// libraryPeople is a library's people's names and its hidden people.
func (s *Service) libraryPeople(ctx context.Context, library string) (names map[string]string, hidden map[string]bool, err error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, hidden FROM people WHERE library_id = ?`, library)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	names, hidden = map[string]string{}, map[string]bool{}
	for rows.Next() {
		var id, name string
		var isHidden bool
		if err := rows.Scan(&id, &name, &isHidden); err != nil {
			return nil, nil, err
		}
		names[id] = name
		if isHidden {
			hidden[id] = true
		}
	}
	return names, hidden, errors.Join(rows.Err(), rows.Close())
}

// storyPeople is the people a person story is about, from its key.
func storyPeople(kind, key string) []string {
	if kind != "person" {
		return nil
	}
	parts := strings.Split(key, ":")
	if len(parts) < 2 {
		return nil
	}
	return strings.Split(parts[1], "+")
}

// storyTheme is the label a theme story is about, from its key.
func storyTheme(kind, key string) string {
	if kind != "theme" {
		return ""
	}
	parts := strings.Split(key, ":")
	if len(parts) < 2 {
		return ""
	}
	return parts[1]
}

// minimumShown is how many photos a memory needs after the read's filters:
// the kind's minimum (the gate's, memories_controls.MIN_PHOTOS), or as many
// as the pass chose when it chose fewer.
func minimumShown(kind string, chosen int) int {
	least := memories.MinEventPhotos
	if kind == "on_this_day" {
		least = memories.MinOnThisDay
	}
	return max(min(least, chosen), memories.MinShownPicks)
}

// apply filters one stored story for p: whether it is shown, and with
// which photos.
func (f *memoryFilter) apply(ctx context.Context, s *Service, p Principal, story storedStory) (Memory, []Asset, bool) {
	if f.hidden["story\x1f"+story.key] || f.hidden["kind\x1f"+story.kind] ||
		!f.trialShown && slices.Contains(trialKinds, story.kind) {
		return Memory{}, nil, false
	}
	people := storyPeople(story.kind, story.key)
	if story.kind == "person" && !f.peopleOn {
		return Memory{}, nil, false
	}
	for _, person := range people {
		if f.hiddenPeople[person] || f.hidden["person\x1f"+person] {
			return Memory{}, nil, false
		}
	}
	if theme := storyTheme(story.kind, story.key); theme != "" && f.hidden["theme\x1f"+theme] {
		return Memory{}, nil, false
	}
	assets, err := s.memoryAssets(ctx, p, f.lib.id, story.picks)
	if err != nil {
		return Memory{}, nil, false
	}
	objects := make([]string, len(assets))
	for i, asset := range assets {
		objects[i] = asset.objectID
	}
	blocked, err := s.blockedForMemories(ctx, objects)
	if err != nil {
		return Memory{}, nil, false
	}
	kept := assets[:0]
	for _, asset := range assets {
		if f.showingHidden[asset.objectID] || f.hidden["asset\x1f"+asset.ID] || blocked[asset.objectID] {
			continue
		}
		kept = append(kept, asset)
	}
	if len(kept) < minimumShown(story.kind, len(story.picks)) {
		return Memory{}, nil, false
	}
	out := make([]Asset, len(kept))
	cover := kept[0].ID
	for i, record := range kept {
		out[i] = record.Asset
		if record.ID == story.cover {
			cover = story.cover
		}
	}
	title, why := f.lines(story, out)
	if f.titleShown(story) {
		title = story.title
	}
	return Memory{LibraryID: f.lib.id, Key: story.key, Kind: story.kind, Day: story.day, Title: title, Why: why,
		CoverID: cover, Photos: len(out)}, out, true
}

// memoryAssets reads a story's photos that p sees in the library, outside
// the trash, in the story's order.
func (s *Service) memoryAssets(ctx context.Context, p Principal, library string, picks []string) ([]assetRecord, error) {
	if len(picks) == 0 {
		return nil, nil
	}
	args := []any{library}
	for _, id := range picks {
		args = append(args, id)
	}
	records, err := s.queryAssets(ctx, s.db, "WHERE "+listedAssets(p, "a")+" AND a.library_id = ? AND a.id IN ("+
		sqlitedb.Placeholders(len(picks))+")", args...)
	if err != nil {
		return nil, err
	}
	if err := s.addDuplicateHints(ctx, s.db, p, records); err != nil {
		return nil, err
	}
	at := make(map[string]int, len(picks))
	for i, id := range picks {
		at[id] = i
	}
	slices.SortFunc(records, func(a, b assetRecord) int { return at[a.ID] - at[b.ID] })
	return records, nil
}

// lines is a memory's title and its line on why it is shown today: the
// templates that stand until local AI writes the titles (step 6), and that
// stay when it cannot. The title says how long ago; the line under it says
// when, so that the two never repeat each other.
func (f *memoryFilter) lines(story storedStory, assets []Asset) (title, why string) {
	var first, last time.Time
	for _, asset := range assets {
		if asset.TakenAt == nil {
			continue
		}
		if first.IsZero() || asset.TakenAt.Before(first) {
			first = *asset.TakenAt
		}
		if asset.TakenAt.After(last) {
			last = *asset.TakenAt
		}
	}
	// An "on this day" story is anchored on today; the photos say how long ago.
	taken := story.anchor
	if !first.IsZero() {
		taken = first
	}
	years := f.today.Year() - taken.Year()
	ago := ""
	if years > 0 {
		ago = fmt.Sprintf("%d 年前的", years)
	}
	when := dateSpan(taken.In(f.location), last.In(f.location))
	if first.IsZero() {
		when = dateSpan(story.anchor, story.anchor)
	}
	switch story.kind {
	case "on_this_day":
		if ago == "" {
			return "往年的今天", when
		}
		return ago + "今天", when
	case "trip":
		if !first.IsZero() {
			from, to := memories.DateOf(first.In(f.location)), memories.DateOf(last.In(f.location))
			when += fmt.Sprintf("，出门 %d 天", int(to.Sub(from).Hours()/24)+1)
		}
		return ago + "出游", when
	case "event":
		return ago + "这几天", when
	case "person":
		people := storyPeople(story.kind, story.key)
		var names []string
		for _, person := range people {
			if name := f.names[person]; name != "" {
				names = append(names, name)
			}
		}
		who := strings.Join(names, "和")
		switch {
		case strings.HasPrefix(story.key, "person_together:"):
			return who + "在一起", fmt.Sprintf("%d 年，%s的合影", taken.Year(), who)
		case strings.HasPrefix(story.key, "person_years:"):
			return who + "这些年", who + "这些年的照片"
		}
		return who + "最近", who + "最近的照片"
	case "theme":
		name := f.labels[storyTheme(story.kind, story.key)]
		return fmt.Sprintf("%d 年的%s", taken.Year(), name), "你拍过不少这类照片"
	}
	return "回忆", "往日的照片"
}

// titleShown says whether the story's title from the reader stands: every
// person it names is still named so, the library still recognises people,
// and none of them is hidden, from the library or by the member. Otherwise
// the template stands.
func (f *memoryFilter) titleShown(story storedStory) bool {
	if story.title == "" {
		return false
	}
	for _, person := range story.titlePeople {
		name := f.names[person]
		if !f.peopleOn || name == "" || f.hiddenPeople[person] || f.hidden["person\x1f"+person] ||
			!strings.Contains(story.title, name) {
			return false
		}
	}
	return true
}

// RecordMemoryAction records what p did with a memory it sees. hide, less
// and remove also store p's decision and return it, so that it can be
// undone; the others return nil.
func (s *Service) RecordMemoryAction(ctx context.Context, p Principal, libraryID, key string,
	action MemoryAction) (*MemoryPreference, error) {
	if !slices.Contains(MemoryActionKinds, action.Kind) {
		return nil, ErrInvalidMemoryAction
	}
	if (action.Kind == "remove") != (action.AssetID != "") {
		return nil, ErrInvalidMemoryAction
	}
	detail, err := s.Memory(ctx, p, libraryID, key)
	if err != nil {
		return nil, err
	}
	if action.AssetID != "" && !slices.ContainsFunc(detail.Assets, func(a Asset) bool { return a.ID == action.AssetID }) {
		return nil, ErrNotFound
	}
	now := formatTime(s.now())
	var preference *MemoryPreference
	err = s.withTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO story_actions(account_id, library_id, story_key, kind, asset_id, created_at)
VALUES(?, ?, ?, ?, ?, ?)`, p.UserID, libraryID, key, action.Kind, action.AssetID, now); err != nil {
			return err
		}
		column := map[string]string{"shown": "shown_at", "open": "opened_at", "finish": "finished_at"}[action.Kind]
		if column != "" {
			if _, err := tx.ExecContext(ctx, `INSERT INTO story_views(account_id, library_id, story_key, day, `+column+`)
VALUES(?, ?, ?, ?, ?) ON CONFLICT(account_id, library_id, story_key, day) DO UPDATE SET `+column+` = IFNULL(`+column+`, excluded.`+column+`)`,
				p.UserID, libraryID, key, detail.Day, now); err != nil {
				return err
			}
		}
		var scope, value, decision string
		switch action.Kind {
		case "hide":
			scope, value, decision = "story", key, "hidden"
		case "less":
			scope, value, decision = "kind", detail.Kind, "less"
		case "remove":
			scope, value, decision = "asset", action.AssetID, "hidden"
		default:
			return nil
		}
		id := s.randomID("memorypref")
		if _, err := tx.ExecContext(ctx, `INSERT INTO story_preferences(id, account_id, library_id, scope, key, decision, created_at)
VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, library_id, scope, key, decision) DO NOTHING`,
			id, p.UserID, libraryID, scope, value, decision, now); err != nil {
			return err
		}
		found, err := scanPreference(tx.QueryRowContext(ctx, `SELECT id, library_id, scope, key, decision, created_at
FROM story_preferences WHERE account_id = ? AND library_id = ? AND scope = ? AND key = ? AND decision = ?`,
			p.UserID, libraryID, scope, value, decision))
		preference = &found
		return err
	})
	if err != nil {
		return nil, err
	}
	return preference, nil
}

func scanPreference(row *sql.Row) (MemoryPreference, error) {
	var preference MemoryPreference
	var created string
	if err := row.Scan(&preference.ID, &preference.LibraryID, &preference.Scope, &preference.Key, &preference.Decision,
		&created); err != nil {
		return MemoryPreference{}, err
	}
	preference.CreatedAt, _ = parseTime(created)
	return preference, nil
}

// DeleteMemoryPreference undoes one of p's own decisions; another member's
// is ErrNotFound, as one that does not exist.
func (s *Service) DeleteMemoryPreference(ctx context.Context, p Principal, id string) error {
	if !memoryReader(p) {
		return ErrNotFound
	}
	result, err := s.db.ExecContext(ctx, `DELETE FROM story_preferences WHERE id = ? AND account_id = ?`, id, p.UserID)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return errors.Join(err, ErrNotFound)
	}
	return nil
}

// SaveMemoryAsAlbum makes a memory p sees into an album of its library,
// named name or, without one, the memory's title, holding its photos as p
// sees them. p must be able to add albums to the library.
func (s *Service) SaveMemoryAsAlbum(ctx context.Context, p Principal, libraryID, key, name string) (Album, error) {
	detail, err := s.Memory(ctx, p, libraryID, key)
	if err != nil {
		return Album{}, err
	}
	if strings.TrimSpace(name) == "" {
		name = detail.Title
	}
	album, err := s.CreateAlbum(ctx, p, libraryID, name)
	if err != nil {
		return Album{}, err
	}
	for _, asset := range detail.Assets {
		if _, err := s.AddToAlbum(ctx, p, album.ID, asset.ID); err != nil {
			return Album{}, err
		}
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO story_actions(account_id, library_id, story_key, kind, created_at)
VALUES(?, ?, ?, 'album', ?)`, p.UserID, libraryID, key, formatTime(s.now())); err != nil {
		return Album{}, err
	}
	record, err := s.visibleAlbum(ctx, s.db, p, album.ID)
	if err != nil {
		return Album{}, err
	}
	return record.Album, nil
}

// PruneMemoryActivity deletes the members' views and actions older than
// MemoryStoryDays and returns how many; their decisions stay.
func (s *Service) PruneMemoryActivity(ctx context.Context) (int64, error) {
	cutoff := s.now().AddDate(0, 0, -MemoryStoryDays)
	views, err := s.db.ExecContext(ctx, `DELETE FROM story_views WHERE day < ?`, cutoff.In(s.location).Format(dayLayout))
	if err != nil {
		return 0, err
	}
	actions, err := s.db.ExecContext(ctx, `DELETE FROM story_actions WHERE created_at < ?`, formatTime(cutoff))
	if err != nil {
		return 0, err
	}
	a, _ := views.RowsAffected()
	b, _ := actions.RowsAffected()
	return a + b, nil
}

func memoriesOn(ctx context.Context, q queryer, libraryID string) (bool, error) {
	var on bool
	err := q.QueryRowContext(ctx, "SELECT memories FROM libraries WHERE id = ?", libraryID).Scan(&on)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	return on, err
}

// switchMemories turns a library's memories on or off. Off deletes the
// stories made there and its runs, so that the next pass after turning on
// makes the day's again; what members decided stays (story_preferences),
// and so do views and actions until they expire.
func (s *Service) switchMemories(ctx context.Context, tx *sql.Tx, p Principal, lib library, on bool) error {
	if was, err := memoriesOn(ctx, tx, lib.id); err != nil || was == on {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE libraries SET memories = ? WHERE id = ?", on, lib.id); err != nil {
		return err
	}
	action := "library.memories_on"
	if !on {
		action = "library.memories_off"
		for _, statement := range []string{
			"DELETE FROM stories WHERE library_id = ?",
			"DELETE FROM story_titles WHERE library_id = ?",
			"DELETE FROM memory_runs WHERE library_id = ?",
			// What was shown, opened and watched goes; the member's
			// decisions (hide, less, remove) and what they kept (albums,
			// favourites) stay (I3).
			"DELETE FROM story_views WHERE library_id = ?",
			"DELETE FROM story_actions WHERE library_id = ? AND kind IN ('shown', 'open', 'finish')",
		} {
			if _, err := tx.ExecContext(ctx, statement, lib.id); err != nil {
				return err
			}
		}
	}
	return s.audit(ctx, tx, p.UserID, action, lib.id, "")
}

// dateSpan writes the days from first to last as a reader says them:
// 2023 年 10 月 8 日, 2023 年 10 月 8–10 日, 2023 年 12 月 30 日–1 月 2 日,
// or both years when they differ.
func dateSpan(first, last time.Time) string {
	day := func(t time.Time) string { return fmt.Sprintf("%d 月 %d 日", t.Month(), t.Day()) }
	start := fmt.Sprintf("%d 年 %s", first.Year(), day(first))
	switch {
	case last.IsZero() || last.Before(first) || last.YearDay() == first.YearDay() && last.Year() == first.Year():
		return start
	case last.Year() != first.Year():
		return fmt.Sprintf("%s–%d 年 %s", start, last.Year(), day(last))
	case last.Month() == first.Month():
		return fmt.Sprintf("%d 年 %d 月 %d–%d 日", first.Year(), first.Month(), first.Day(), last.Day())
	}
	return start + "–" + day(last)
}
