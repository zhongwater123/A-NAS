package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/photos/textread"
)

// The memories' titles, memories-title/v1 (docs/architecture/photo-memories.md#标题):
// while the library is quiet, the text reader describes each key photo of a
// story shown today from its grid thumbnail and writes the title from the
// facts the daily pass kept (stories.facts), with the offline experiment's
// checks, in the AI Worker. The photo service checks the title again for
// what concerns privacy before storing it: no name of the library's people
// the facts do not give, hidden ones included, and no number textread
// masks. A story without a title, or whose title fails, shows its template
// (memoryFilter.lines); the page never waits for the model.

const (
	// titleTemplate and titlePhotoTemplate are the Worker's prompts; an
	// answer under another is a Worker that changed.
	titleTemplate      = "memories-title/v1"
	titlePhotoTemplate = "memories-photo/v1"
	// titleIdentitySuffix is what a title is besides the reader and the
	// facts: both prompts and the grid thumbnail the photos are read from.
	titleIdentitySuffix = "|tpl=" + titleTemplate + ",photo=" + titlePhotoTemplate + ",thumb=w512q82"
	// titleWidth is the longest title, in the experiment's width
	// (memories_titles.TITLE_MAX): an ASCII character counts half.
	titleWidth = 16
	// titleAttempts is how many times a story's title is tried when the
	// Worker fails for no reason of the story's; its template stands after.
	titleAttempts = 3
)

func titleIdentity(reader string) string { return reader + titleIdentitySuffix }

// titleStory is a story shown today that has no title from the reader.
type titleStory struct {
	library, key, day, facts string
}

// titleDue is the condition for a story of a library's last run whose title
// is missing or was written by another reader or from other facts.
const titleDue = `FROM stories s JOIN memory_runs r ON r.library_id = s.library_id AND r.day = s.day
JOIN libraries l ON l.id = s.library_id AND l.memories = 1
LEFT JOIN story_titles t ON t.library_id = s.library_id AND t.story_key = s.story_key
WHERE s.shown = 1 AND s.facts <> '' AND (t.story_key IS NULL OR t.identity <> ? OR t.facts <> s.facts)`

// titlesDue reports whether a story waits for a title by reader.
func (s *Service) titlesDue(ctx context.Context, reader string) (bool, error) {
	var due bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 `+titleDue+`)`, titleIdentity(reader)).Scan(&due)
	return due, err
}

// nextTitle is the next story waiting for a title by reader, or nil.
func (s *Service) nextTitle(ctx context.Context, reader string) (*titleStory, error) {
	var story titleStory
	err := s.db.QueryRowContext(ctx, `SELECT s.library_id, s.story_key, s.day, s.facts `+titleDue+`
ORDER BY s.score DESC, s.library_id, s.story_key LIMIT 1`, titleIdentity(reader)).Scan(&story.library, &story.key,
		&story.day, &story.facts)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &story, err
}

// titleCard is a story's request to the Worker with the names it may use,
// by person ID, and its key photos' content objects.
type titleCard struct {
	request TitleRequest
	allowed map[string]string // person ID: name, the facts' people and subjects
	objects []string
	// people is every named person of the library, hidden ones included.
	people map[string]string
	// skip says why the story keeps its template without asking the model.
	skip string
}

// titleCard names the people and the label of a story's facts as they are
// now: a subject hidden or no longer named keeps the story's template, and
// so does a label the product no longer has.
func (s *Service) titleCard(ctx context.Context, story titleStory) (titleCard, error) {
	var facts memories.TitleFacts
	if err := json.Unmarshal([]byte(story.facts), &facts); err != nil {
		return titleCard{}, err
	}
	card := titleCard{allowed: map[string]string{}, people: map[string]string{}}
	var peopleOn bool
	var places string
	if err := s.db.QueryRowContext(ctx, `SELECT l.people, r.places FROM libraries l JOIN memory_runs r ON r.library_id = l.id
WHERE l.id = ?`, story.library).Scan(&peopleOn, &places); err != nil {
		return titleCard{}, err
	}
	if err := json.Unmarshal([]byte(places), &card.request.Places); err != nil {
		return titleCard{}, err
	}
	names, hidden := map[string]string{}, map[string]bool{}
	if peopleOn {
		var err error
		if names, hidden, err = s.libraryPeople(ctx, story.library); err != nil {
			return titleCard{}, err
		}
	}
	for id, name := range names {
		if name == "" {
			continue
		}
		card.people[id] = name
		if !hidden[id] {
			card.request.Names = append(card.request.Names, name)
		}
	}
	slices.Sort(card.request.Names)
	visible := func(id string) string {
		if hidden[id] {
			return ""
		}
		return names[id]
	}
	people := []memories.Count{}
	for _, count := range facts.People {
		if name := visible(count.Name); name != "" {
			people = append(people, memories.Count{Name: name, Count: count.Count})
			card.allowed[count.Name] = name
		}
	}
	subjects := []string{}
	for _, id := range facts.Subjects {
		name := visible(id)
		if name == "" {
			card.skip = "a subject is hidden or has no name"
		}
		subjects = append(subjects, name)
		card.allowed[id] = name
	}
	label := ""
	if facts.Label != "" {
		for _, l := range s.labels.Labels {
			if l.ID == facts.Label {
				label = l.Name
			}
		}
		if label == "" {
			card.skip = "the label is unknown"
		}
	}
	request := map[string]any{
		"kind": facts.Kind, "key": story.key, "today": story.day, "start": facts.Start, "end": facts.End,
		"photos": facts.Photos, "people": people, "cities": facts.Cities, "located": facts.Located,
		"homeCities": facts.HomeCities, "subjects": subjects, "destinations": facts.Destinations,
		"destinationDays": facts.DestinationDays, "countries": facts.Countries,
	}
	if label != "" {
		request["label"] = label
	}
	if facts.Days > 0 {
		request["days"] = facts.Days
	}
	if facts.Visit > 0 {
		request["visit"], request["previousVisit"] = facts.Visit, facts.PreviousVisit
	}
	if facts.MainLevel != "" {
		request["mainLevel"] = facts.MainLevel
	}
	var err error
	if card.request.Facts, err = json.Marshal(request); err != nil {
		return titleCard{}, err
	}
	for _, photo := range facts.KeyPhotos {
		card.request.Photos = append(card.request.Photos, TitlePhoto{TakenAt: photo.TakenAt, Place: photo.Place,
			Lat: photo.Lat, Lon: photo.Lon})
		var object string
		err := s.db.QueryRowContext(ctx, `SELECT object_id FROM assets WHERE id = ? AND library_id = ? AND trashed_at IS NULL`,
			photo.Asset, story.library).Scan(&object)
		if errors.Is(err, sql.ErrNoRows) {
			card.skip = "a key photo is gone"
			continue
		}
		if err != nil {
			return titleCard{}, err
		}
		card.objects = append(card.objects, object)
	}
	if len(card.objects) == 0 {
		card.skip = "no key photo"
	}
	return card, nil
}

// thumbnails opens the key photos' grid thumbnails as sealed in-memory
// files, so that the Worker reads only them; ok is false when one has none.
func (s *Service) thumbnails(objects []string) (files []*os.File, ok bool, err error) {
	for _, object := range objects {
		file, err := s.root.Open(derivedPath(thumbnailDerivation, object))
		if errors.Is(err, fs.ErrNotExist) {
			closeAll(files)
			return nil, false, nil
		}
		if err != nil {
			closeAll(files)
			return nil, false, err
		}
		data, err := io.ReadAll(io.LimitReader(file, 4<<20))
		_ = file.Close()
		if err == nil {
			var sealed *os.File
			if sealed, err = memoryFile(data); err == nil {
				files = append(files, sealed)
			}
		}
		if err != nil {
			closeAll(files)
			return nil, false, err
		}
	}
	return files, true, nil
}

func closeAll(files []*os.File) {
	for _, file := range files {
		_ = file.Close()
	}
}

// titleProblem is why the photo service does not show a title the Worker
// wrote, or "": too long, a name of the library's people the facts do not
// give (hidden ones included), or a number textread masks. It also returns
// the people the title names.
func titleProblem(title string, card titleCard) (problem string, named []string) {
	if title == "" || displayWidth(title) > titleWidth {
		return "the title is empty or too long", nil
	}
	if textread.MaskNumbers(title, func(textread.Number) string { return "#" }) != title {
		return "the title holds a number textread masks", nil
	}
	for id, name := range card.people {
		if utf8.RuneCountInString(name) < 2 || !strings.Contains(title, name) {
			continue
		}
		if card.allowed[id] != name {
			return "the title names a person the facts do not give", nil
		}
		named = append(named, id)
	}
	slices.Sort(named)
	return "", named
}

// displayWidth is memories_titles.width: an ASCII character is half a
// Chinese one.
func displayWidth(text string) float64 {
	width := 0.0
	for _, r := range text {
		if r < 128 {
			width += 0.5
		} else {
			width++
		}
	}
	return width
}

// storeTitle records a story's title, or its template with why.
func (s *Service) storeTitle(ctx context.Context, story titleStory, reader, title, source string, people []string,
	why string) error {
	if source != "model" {
		title, people = "", nil
	}
	named, err := json.Marshal(append([]string{}, people...))
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO story_titles(library_id, story_key, facts, title, source, identity, people, error, created_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM stories WHERE library_id = ? AND story_key = ? AND facts = ?)
ON CONFLICT(library_id, story_key) DO UPDATE SET facts = excluded.facts, title = excluded.title, source = excluded.source,
identity = excluded.identity, people = excluded.people, error = excluded.error, created_at = excluded.created_at`,
		story.library, story.key, story.facts, title, source, titleIdentity(reader), string(named), why, formatTime(s.now()),
		story.library, story.key, story.facts)
	return err
}

// memoryTitle titles one story shown today, in the reading phase, while the
// library is quiet. It reports whether it claimed one, which ends the round,
// and whether it did any work.
func (r *aiRunner) memoryTitle(ctx context.Context, embedder Embedder, gate Gate, info EmbedderInfo) (claimed, processed bool, err error) {
	lib := r.lib
	titler, ok := embedder.(MemoryTitler)
	if !ok || info.OCR == "" {
		return false, false, nil
	}
	story, err := lib.nextTitle(ctx, info.OCR)
	if err != nil || story == nil {
		return false, false, err
	}
	card, err := lib.titleCard(ctx, *story)
	if err != nil {
		return true, false, err
	}
	if card.skip != "" {
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, card.skip)
	}
	detector, _ := embedder.(Detector)
	if open, reason := gate.Open(ctx, info.OCRMemoryBytes); !open {
		r.progress.set(AIPaused, reason, "")
		r.releaseModels(ctx, detector, reason)
		return reason != "memory_for_models", false, nil
	}
	files, found, err := lib.thumbnails(card.objects)
	if err != nil {
		return true, false, err
	}
	if !found {
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, "a key photo has no thumbnail")
	}
	defer closeAll(files)
	r.switchPhase(ctx, detector, true)
	r.progress.set(AIWorking, "", info.Model)
	working, stop := context.WithCancel(ctx)
	defer stop()
	stopWatching := watchGate(working, gate.Open, info.OCRMemoryBytes, stop)
	r.markReaderLoaded()
	model, template, captions, err := titler.DescribePhotos(working, files)
	var title WrittenTitle
	titleTemplateFound := ""
	if err == nil && model == info.OCR && template == titlePhotoTemplate {
		for i, caption := range captions {
			card.request.Photos[i].Caption = caption
		}
		if !slices.Contains(captions, nil) {
			model, titleTemplateFound, title, err = titler.WriteTitle(working, card.request)
		}
	}
	paused := stopWatching()
	stop()
	switch {
	case ctx.Err() != nil, paused != "":
		if paused != "" {
			r.progress.set(AIPaused, paused, "")
			r.releaseModels(ctx, detector, paused)
		}
		return true, false, nil
	case errors.Is(err, ErrAIUnavailable) || (err == nil && model != info.OCR):
		r.forgetModels()
		return true, false, nil
	case errors.Is(err, ErrAIRejected) || errors.Is(err, ErrAIInvalidResult):
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, err.Error())
	case err != nil:
		if r.titleFailed(*story) < titleAttempts {
			return true, true, nil
		}
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, jobErrorIO)
	case template != titlePhotoTemplate:
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, "unsupported caption template")
	case slices.Contains(captions, nil):
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, "a key photo has no caption")
	case titleTemplateFound != titleTemplate:
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, "unsupported title template")
	case title.Source != "model":
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, "the checks rejected both answers")
	}
	text := strings.TrimSpace(title.Title)
	problem, named := titleProblem(text, card)
	if problem != "" {
		return true, true, lib.storeTitle(ctx, *story, info.OCR, "", "template", nil, problem)
	}
	return true, true, lib.storeTitle(ctx, *story, info.OCR, text, "model", named, "")
}

// titleFailed counts a failure of story's title for no reason of its own
// and returns how many there have been since the service started.
func (r *aiRunner) titleFailed(story titleStory) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.titleFailures == nil {
		r.titleFailures = map[string]int{}
	}
	key := story.library + "\x1f" + story.key + "\x1f" + story.facts
	r.titleFailures[key]++
	return r.titleFailures[key]
}
