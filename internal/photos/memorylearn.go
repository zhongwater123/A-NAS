package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// The memories' learning (docs/architecture/photo-memories.md#学习), L2 and
// L3, for one library: what all its members did with its stories, pooled
// (decided 2026-12-14). It reads the members' own tables inside the pass
// and keeps nothing of them: what is learnt only orders the library's
// stories and weighs its photos. The product runs it only with
// memories.Options.Learn.

// memoryUse is what the members did with one story, member by member.
type memoryUse struct {
	opened, finished, kept, hidden, less bool
}

// memoryLearning reads the library's views and actions of the days before
// today into L2's arms and, from the photos the members kept, took out or
// deleted, L3's preference; photos are the pass's photos and objectOf their
// content objects.
func (s *Service) memoryLearning(ctx context.Context, library string, today memories.Date, objectOf map[string]string) (*memories.Learning, error) {
	uses, kept, removed, err := s.memoryUses(ctx, library, today)
	if err != nil {
		return nil, err
	}
	learning := &memories.Learning{Seed: library}
	for pair, u := range uses {
		learning.Observe(pair[1], u.opened, u.finished, u.kept, u.hidden, u.less)
	}

	// L3: the picks of the stories kept are positives; the photos taken out
	// and the picks since put in the trash are negatives.
	positives, inTrash, err := s.keptAndTrashedPicks(ctx, library, kept)
	if err != nil {
		return nil, err
	}
	if len(positives) < memories.LeastPositives {
		return learning, nil
	}
	negatives := append(removed, inTrash...)
	objects := map[string]string{}
	for _, asset := range append(slices.Clone(positives), negatives...) {
		if object, ok := objectOf[asset]; ok {
			objects[asset] = object
		}
	}
	if err := s.trashedObjects(ctx, library, negatives, objects); err != nil {
		return nil, err
	}
	vectors := func(assets []string) ([][]float32, error) {
		seen := map[string]bool{}
		var photos []*memories.Photo
		for _, asset := range assets {
			if _, ok := objects[asset]; ok && !seen[asset] {
				seen[asset] = true
				photos = append(photos, &memories.Photo{Key: asset})
			}
		}
		if err := s.memoryVectorLoader(ctx, objects)(photos); err != nil {
			return nil, err
		}
		out := make([][]float32, 0, len(photos))
		for _, p := range photos {
			out = append(out, p.Vector)
		}
		return out, nil
	}
	pos, err := vectors(positives)
	if err != nil {
		return nil, err
	}
	neg, err := vectors(negatives)
	if err != nil {
		return nil, err
	}
	learning.Preference = memories.NewPreference(pos, neg)
	return learning, nil
}

// memoryUses is, story by story and member by member, what the members did
// before today; kept are the stories kept, removed the photos taken out.
func (s *Service) memoryUses(ctx context.Context, library string, today memories.Date) (map[[2]string]*memoryUse, map[string]bool, []string, error) {
	uses := map[[2]string]*memoryUse{}
	use := func(account, key string) *memoryUse {
		u := uses[[2]string{account, key}]
		if u == nil {
			u = &memoryUse{}
			uses[[2]string{account, key}] = u
		}
		return u
	}
	err := s.eachRow(ctx, `SELECT account_id, story_key, opened_at IS NOT NULL, finished_at IS NOT NULL
FROM story_views WHERE library_id = ? AND day < ? AND shown_at IS NOT NULL ORDER BY account_id, story_key`, []any{library, today.Format(dayLayout)}, func(rows *sql.Rows) error {
		var account, key string
		var opened, finished bool
		if err := rows.Scan(&account, &key, &opened, &finished); err != nil {
			return err
		}
		u := use(account, key)
		u.opened = u.opened || opened
		u.finished = u.finished || finished
		return nil
	})
	if err != nil {
		return nil, nil, nil, err
	}
	kept := map[string]bool{}
	var removed []string
	err = s.eachRow(ctx, `SELECT account_id, story_key, kind, asset_id FROM story_actions
WHERE library_id = ? AND created_at < ? ORDER BY id`, []any{library, formatTime(today)}, func(rows *sql.Rows) error {
		var account, key, kind, asset string
		if err := rows.Scan(&account, &key, &kind, &asset); err != nil {
			return err
		}
		switch kind {
		case "open":
			use(account, key).opened = true
		case "finish":
			use(account, key).finished = true
		case "favorite", "album":
			use(account, key).kept = true
			kept[key] = true
		case "hide":
			use(account, key).hidden = true
		case "less":
			use(account, key).less = true
		case "remove":
			removed = append(removed, asset)
		}
		return nil
	})
	return uses, kept, removed, err
}

// keptAndTrashedPicks are the picks of the stories in kept, in a stable
// order, and the picks of any stored story now in the trash.
func (s *Service) keptAndTrashedPicks(ctx context.Context, library string, kept map[string]bool) (positives, inTrash []string, err error) {
	seen := map[string]bool{}
	var all []string
	err = s.eachRow(ctx, `SELECT story_key, picks FROM stories WHERE library_id = ? AND shown = 1 ORDER BY day, story_key`, []any{library}, func(rows *sql.Rows) error {
		var key, picks string
		if err := rows.Scan(&key, &picks); err != nil {
			return err
		}
		var assets []string
		if json.Unmarshal([]byte(picks), &assets) != nil {
			return nil
		}
		for _, asset := range assets {
			if kept[key] && !seen[asset] {
				seen[asset] = true
				positives = append(positives, asset)
			}
			all = append(all, asset)
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	trashed, err := s.strings(ctx, `SELECT id FROM assets WHERE library_id = ? AND trashed_at IS NOT NULL ORDER BY id`, library)
	if err != nil {
		return nil, nil, err
	}
	isTrashed := map[string]bool{}
	for _, id := range trashed {
		isTrashed[id] = true
	}
	added := map[string]bool{}
	for _, asset := range all {
		if isTrashed[asset] && !added[asset] {
			added[asset] = true
			inTrash = append(inTrash, asset)
		}
	}
	positives = slices.DeleteFunc(positives, func(asset string) bool { return isTrashed[asset] })
	return positives, inTrash, nil
}

// trashedObjects adds the content objects of the assets of the library the
// pass left out (the trash) to objects, those local AI may read.
func (s *Service) trashedObjects(ctx context.Context, library string, assets []string, objects map[string]string) error {
	for _, asset := range assets {
		if _, ok := objects[asset]; ok {
			continue
		}
		var object string
		err := s.db.QueryRowContext(ctx, `SELECT a.object_id FROM assets a WHERE a.id = ? AND a.library_id = ? AND `+
			inLocalAI("a.object_id"), asset, library).Scan(&object)
		if err == nil {
			objects[asset] = object
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	return nil
}

// memoryFeedback sets each photo's L3 feedback from the preference, reading
// the vectors a batch at a time and dropping them again.
func (s *Service) memoryFeedback(ctx context.Context, photos []*memories.Photo, objectOf map[string]string, preference *memories.Preference) error {
	if preference == nil {
		return nil
	}
	const batch = 500
	for start := 0; start < len(photos); start += batch {
		part := photos[start:min(start+batch, len(photos))]
		if err := s.loadMemoryVectors(ctx, objectOf, part); err != nil {
			return err
		}
		for _, p := range part {
			if p.Vector != nil {
				p.Feedback = new(preference.Score(p.Vector))
				p.Vector = nil
			}
		}
	}
	return nil
}
