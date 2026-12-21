package photos

import (
	"context"
	"database/sql"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The owner review of the kinds on trial (docs/architecture/photo-memories.md#第-11-步主人评审)
// shows each reviewer the stories of those kinds their library showed them,
// as they saw them. tools/memoryreview reads them from a copy of the
// Catalog; the API never calls these.

// TrialLibrary is a library that tries the kinds on trial. Owner is a
// private library's owner, who reviews it; the shared library has none here,
// as its administrators are the accounts service's to know.
type TrialLibrary struct {
	ID    string      `json:"id"`
	Kind  LibraryKind `json:"kind"`
	Owner string      `json:"owner,omitempty"`
}

// TrialLibraries lists the libraries that try the kinds on trial.
func (s *Service) TrialLibraries(ctx context.Context) ([]TrialLibrary, error) {
	out := []TrialLibrary{}
	err := s.eachRow(ctx, `SELECT id, kind, IFNULL(owner_user_id, '') FROM libraries WHERE memory_trial ORDER BY kind, id`,
		nil, func(rows *sql.Rows) error {
			var lib TrialLibrary
			if err := rows.Scan(&lib.ID, &lib.Kind, &lib.Owner); err != nil {
				return err
			}
			out = append(out, lib)
			return nil
		})
	return out, err
}

// ReviewPhoto is a photo of a memory under review: the asset, its content
// object (the original's SHA-256) and the original's path under the library
// root, so that the review shows the very photo.
type ReviewPhoto struct {
	Asset
	Object string `json:"object"`
	File   string `json:"file"`
}

// ReviewMemory is a stored memory of a kind on trial as its reviewer read it
// in the app. TitleSource says whose the title is: local AI's ("model") or
// the template's ("template").
type ReviewMemory struct {
	Memory
	TitleSource string        `json:"titleSource"`
	Photos      []ReviewPhoto `json:"photos"`
}

// ReviewMemories returns the stories of the kinds on trial that the daily
// passes chose from since on in a library p reads, oldest first, each as p
// reads it in the app: filtered for p now, with the title and line p sees,
// its day standing for today. A library p does not read is ErrNotFound; one
// p may not switch the trial for, or that does not try the kinds, has none.
func (s *Service) ReviewMemories(ctx context.Context, p Principal, libraryID string, since memories.Date) ([]ReviewMemory, error) {
	lib, err := s.memoryLibrary(ctx, s.db, p, libraryID)
	if err != nil {
		return nil, err
	}
	out := []ReviewMemory{}
	if !canSetPeople(p, lib) {
		return out, nil
	}
	if on, err := memoryTrialOn(ctx, s.db, lib.id); err != nil || !on {
		return out, err
	}
	args := []any{lib.id}
	for _, kind := range trialKinds {
		args = append(args, kind)
	}
	stories, err := s.scanStories(ctx, storyColumns+`
WHERE s.library_id = ? AND s.shown = 1 AND s.kind IN (`+sqlitedb.Placeholders(len(trialKinds))+`) AND s.day >= ?
ORDER BY s.day, s.score DESC, s.story_key`, append(args, since.Format(dayLayout))...)
	if err != nil {
		return nil, err
	}
	filter, err := s.exitFilter(ctx, p, lib, SurfaceApp)
	if err != nil {
		return nil, err
	}
	for _, story := range stories {
		day, err := time.Parse(dayLayout, story.day)
		if err != nil {
			continue
		}
		filter.today = memories.DateOf(day)
		memory, assets, ok := filter.exit(ctx, s, p, story, SurfaceApp, s.localHour())
		if !ok {
			continue
		}
		source := "template"
		if filter.titleShown(story) {
			source = "model"
		}
		photos, err := s.reviewPhotos(ctx, assets)
		if err != nil {
			return nil, err
		}
		out = append(out, ReviewMemory{Memory: memory, TitleSource: source, Photos: photos})
	}
	return out, nil
}

// reviewPhotos adds each asset's content object and original.
func (s *Service) reviewPhotos(ctx context.Context, assets []Asset) ([]ReviewPhoto, error) {
	if len(assets) == 0 {
		return nil, nil
	}
	args := make([]any, len(assets))
	for i, asset := range assets {
		args[i] = asset.ID
	}
	objects := make(map[string]string, len(assets))
	err := s.eachRow(ctx, `SELECT id, object_id FROM assets WHERE id IN (`+sqlitedb.Placeholders(len(assets))+`)`, args,
		func(rows *sql.Rows) error {
			var id, object string
			if err := rows.Scan(&id, &object); err != nil {
				return err
			}
			objects[id] = object
			return nil
		})
	if err != nil {
		return nil, err
	}
	out := make([]ReviewPhoto, 0, len(assets))
	for _, asset := range assets {
		object := objects[asset.ID]
		if len(object) < 4 {
			continue
		}
		out = append(out, ReviewPhoto{Asset: asset, Object: object, File: objectPath(object)})
	}
	return out, nil
}
