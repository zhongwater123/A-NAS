package files

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/errgroup"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files/nameindex"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// File Search finds files and folders by name in every space a member sees
// (docs/specs/basic-storage-and-sharing.md, docs/architecture/storage-and-
// files.md). Its index lives in files.db beside the entries it is derived
// from:
//
//   - entry_names maps an entry to the FTS document of its name, with the
//     folded name and its stem for checking and ranking candidates;
//   - entry_name_terms is the FTS4 table of name terms (nameindex) and of
//     one term for the entry's space, so that the space filter is applied
//     while the index is read, before the candidate limit;
//   - entry_names_pending lists the entries whose name changed or that went
//     into or out of the recycle bin, which leaves the index while it is
//     there. Triggers on entries fill it, so no write path can miss the
//     index; Go folds and
//     cuts the names, which SQL cannot, and empties it. The triggers insert
//     only missing rows rather than INSERT OR IGNORE: a statement inside a
//     trigger takes the conflict handling of the statement that fired it,
//     and the reconcile pass's upsert would turn the IGNORE into an abort.
//
// FTS4 rather than FTS5: mattn/go-sqlite3 builds FTS3 and FTS4 in by
// default, so every release, the older ones that take the database back
// with the Down included, can read and drop the table.
var nameIndexStep = sqlitedb.Step{
	Up: `
CREATE TABLE entry_names (
    docid INTEGER PRIMARY KEY,
    entry_id TEXT NOT NULL UNIQUE,
    space_id TEXT NOT NULL,
    folded TEXT NOT NULL,
    stem TEXT NOT NULL
);
CREATE INDEX entry_names_by_stem ON entry_names(stem, space_id);
CREATE VIRTUAL TABLE entry_name_terms USING fts4(bigrams, unigrams, space, prefix="1,2,3,4,6", tokenize=unicode61);
CREATE TABLE entry_names_pending (entry_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TRIGGER entry_names_on_insert AFTER INSERT ON entries BEGIN
    INSERT INTO entry_names_pending(entry_id) SELECT new.id
    WHERE NOT EXISTS (SELECT 1 FROM entry_names_pending WHERE entry_id = new.id);
END;
CREATE TRIGGER entry_names_on_rename AFTER UPDATE OF name, kind ON entries
WHEN old.name IS NOT new.name OR old.kind IS NOT new.kind BEGIN
    INSERT INTO entry_names_pending(entry_id) SELECT new.id
    WHERE NOT EXISTS (SELECT 1 FROM entry_names_pending WHERE entry_id = new.id);
END;
CREATE TRIGGER entry_names_on_trash AFTER UPDATE OF trashed ON entries
WHEN old.trashed IS NOT new.trashed BEGIN
    INSERT INTO entry_names_pending(entry_id) SELECT new.id
    WHERE NOT EXISTS (SELECT 1 FROM entry_names_pending WHERE entry_id = new.id);
END;
CREATE TRIGGER entry_names_on_delete AFTER DELETE ON entries BEGIN
    INSERT INTO entry_names_pending(entry_id) SELECT old.id
    WHERE NOT EXISTS (SELECT 1 FROM entry_names_pending WHERE entry_id = old.id);
END;
INSERT INTO entry_names_pending(entry_id) SELECT id FROM entries WHERE trashed = 0;`,
	Down: `
DROP TRIGGER entry_names_on_insert;
DROP TRIGGER entry_names_on_rename;
DROP TRIGGER entry_names_on_trash;
DROP TRIGGER entry_names_on_delete;
DROP TABLE entry_names_pending;
DROP TABLE entry_name_terms;
DROP TABLE entry_names;`,
}

const (
	// searchResults is how many matches a search returns.
	searchResults = 50
	// searchCandidates is how many documents a search reads from the index.
	// Past it the search reports itself truncated: the member types more.
	searchCandidates = 2000
	// searchScanWindow is how many of the names indexed last a query
	// without an index term is looked for in, whatever spaces they are in,
	// so that such a query costs as much at any catalog size.
	searchScanWindow = 20000
	// searchChecks is how many ranked matches a search checks as the member
	// through the file system before it stops and reports itself truncated;
	// searchCheckers of them at once.
	searchChecks   = 200
	searchCheckers = 8
	// searchesPerMember is how many searches of one member may run or wait
	// at once; one runs at a time. More are refused with ErrSearchBusy.
	searchesPerMember = 4
	// searchCatchUp is how many pending names a search indexes before it
	// reads, so that what a member just uploaded or renamed is found.
	searchCatchUp = 2000
	// nameIndexBatch is how many pending names one transaction indexes; the
	// catalog's single connection serves other writes between batches.
	nameIndexBatch = 500
	// nameIndexIdle is how long the background indexer waits when nothing
	// is pending.
	nameIndexIdle = 2 * time.Second
)

// SearchMatch is a file or folder File Search found.
type SearchMatch struct {
	ID         string    `json:"id"`
	SpaceID    string    `json:"spaceId"`
	ParentID   string    `json:"parentId,omitempty"`
	Name       string    `json:"name"`
	Kind       EntryKind `json:"kind"`
	SizeBytes  int64     `json:"sizeBytes"`
	ModifiedAt time.Time `json:"modifiedAt"`
	// Folders runs from the space root down to the folder that holds the
	// match, so that a client shows and opens where it is.
	Folders []Folder `json:"folders"`
}

// SearchResult is what one search returns.
type SearchResult struct {
	Items []SearchMatch `json:"items"`
	// Truncated says that more names matched than were read, checked or
	// returned.
	Truncated bool `json:"truncated"`
	// Indexing says that names wait to be indexed, as after an upgrade or a
	// large copy, so that some may be missing.
	Indexing bool `json:"indexing"`
}

// spaceTerm is the index term of a space: a word unicode61 keeps whole,
// whatever the space ID holds.
func spaceTerm(spaceID string) string {
	sum := sha256.Sum256([]byte(spaceID))
	return "s" + hex.EncodeToString(sum[:8])
}

// RunNameIndex keeps the name index current until ctx ends: it indexes
// pending names in batches and, when none are left, looks again shortly.
func (s *Service) RunNameIndex(ctx context.Context, logger *slog.Logger) {
	for {
		indexed, err := s.indexNames(ctx, nameIndexBatch)
		if err != nil && ctx.Err() == nil {
			logger.WarnContext(ctx, "file name index", "error", err)
		}
		if err == nil && indexed == nameIndexBatch {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(nameIndexIdle):
		}
	}
}

// indexNames brings up to limit pending entries into the name index, a
// batch per transaction, and returns how many it indexed.
func (s *Service) indexNames(ctx context.Context, limit int) (int, error) {
	done := 0
	for done < limit {
		batch := min(nameIndexBatch, limit-done)
		indexed := 0
		err := sqlitedb.WithTx(ctx, s.store.db, func(tx *sql.Tx) error {
			var err error
			indexed, err = indexNameBatch(ctx, tx, batch)
			return err
		})
		done += indexed
		if err != nil || indexed < batch {
			return done, err
		}
	}
	return done, nil
}

type pendingName struct {
	entryID, spaceID, name string
	kind                   EntryKind
	present, trashed       bool
}

func indexNameBatch(ctx context.Context, tx *sql.Tx, limit int) (int, error) {
	pending, err := pendingNames(ctx, tx, limit)
	if err != nil {
		return 0, err
	}
	for _, p := range pending {
		if err := indexName(ctx, tx, p); err != nil {
			return 0, err
		}
	}
	return len(pending), nil
}

// pendingNames reads what waits before any of it is written: the rows must
// be closed before the same transaction changes the tables they read.
func pendingNames(ctx context.Context, tx *sql.Tx, limit int) ([]pendingName, error) {
	rows, err := tx.QueryContext(ctx, `
SELECT p.entry_id, IFNULL(e.space_id, ''), IFNULL(e.name, ''), IFNULL(e.kind, ''), e.id IS NOT NULL, IFNULL(e.trashed, 0)
FROM entry_names_pending p LEFT JOIN entries e ON e.id = p.entry_id LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var pending []pendingName
	for rows.Next() {
		var p pendingName
		if err := rows.Scan(&p.entryID, &p.spaceID, &p.name, &p.kind, &p.present, &p.trashed); err != nil {
			return nil, err
		}
		pending = append(pending, p)
	}
	return pending, rows.Err()
}

// indexName brings one entry's documents up to date. A name indexed again
// gets a new docid, so that "indexed last" covers renames and restores; an
// entry in the recycle bin, or gone, has none.
func indexName(ctx context.Context, tx *sql.Tx, p pendingName) error {
	var docid int64
	err := tx.QueryRowContext(ctx, "SELECT docid FROM entry_names WHERE entry_id = ?", p.entryID).Scan(&docid)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		err = nil
	case err != nil:
		return err
	default:
		if _, err := tx.ExecContext(ctx, "DELETE FROM entry_name_terms WHERE docid = ?", docid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM entry_names WHERE docid = ?", docid); err != nil {
			return err
		}
	}
	if p.present && !p.trashed {
		folded := nameindex.Fold(p.name)
		stem := nameindex.Stem(folded, p.kind == EntryKindDirectory)
		var result sql.Result
		result, err = tx.ExecContext(ctx, "INSERT INTO entry_names(entry_id, space_id, folded, stem) VALUES (?, ?, ?, ?)",
			p.entryID, p.spaceID, folded, stem)
		if err == nil {
			docid, err = result.LastInsertId()
		}
		if err == nil {
			terms := nameindex.IndexTerms(folded)
			_, err = tx.ExecContext(ctx, "INSERT INTO entry_name_terms(docid, bigrams, unigrams, space) VALUES (?, ?, ?, ?)",
				docid, terms.Bigrams, terms.Unigrams, spaceTerm(p.spaceID))
		}
	}
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "DELETE FROM entry_names_pending WHERE entry_id = ?", p.entryID)
	return err
}

// ErrSearchBusy refuses a search while searchesPerMember of the same
// member's run or wait.
var ErrSearchBusy = errors.New("too many searches at once; retry when the earlier ones finish")

// memberSearches counts the searches of one member that run or wait; slot
// holds the one that runs.
type memberSearches struct {
	count int
	slot  chan struct{}
}

// startSearch waits for the member's turn to search and returns what ends
// it. The catalog has one connection, so a member's searches take turns
// rather than queue every other request behind them.
func (s *Service) startSearch(ctx context.Context, memberID string) (func(), error) {
	s.searchesMu.Lock()
	if s.searches == nil {
		s.searches = map[string]*memberSearches{}
	}
	member := s.searches[memberID]
	if member == nil {
		member = &memberSearches{slot: make(chan struct{}, 1)}
		s.searches[memberID] = member
	}
	if member.count >= searchesPerMember {
		s.searchesMu.Unlock()
		return nil, ErrSearchBusy
	}
	member.count++
	s.searchesMu.Unlock()
	leave := func() {
		s.searchesMu.Lock()
		member.count--
		if member.count == 0 {
			delete(s.searches, memberID)
		}
		s.searchesMu.Unlock()
	}
	select {
	case member.slot <- struct{}{}:
		return func() { <-member.slot; leave() }, nil
	case <-ctx.Done():
		leave()
		return nil, ctx.Err()
	}
}

// SearchNames finds the files and folders whose names hold every word of
// query in the spaces actor sees: the Shared space and the actor's own.
// Spaces an administrator reads through Administrative Viewing Mode are left
// out; the recycle bin and entries no pass has placed are too, and so is
// what the actor cannot reach through the file system, such as the files in
// a folder their permissions do not let them into. Exact names come first,
// then names that start with the query, then the rest, each newest first.
func (s *Service) SearchNames(ctx context.Context, actor accounts.User, query string) (SearchResult, error) {
	query = strings.Join(strings.Fields(query), " ")
	if query == "" || utf8.RuneCountInString(query) > 100 {
		return SearchResult{}, ErrInvalidQuery
	}
	spaces, err := s.policy.ListSpaces(ctx, actor)
	if errors.Is(err, accounts.ErrForbidden) {
		return SearchResult{}, ErrForbidden
	}
	if err != nil {
		return SearchResult{}, err
	}
	roots := map[string]string{}
	var visible []string
	for _, space := range spaces {
		if space.Viewing == nil {
			visible = append(visible, space.ID)
			roots[space.ID] = s.spaceRoot(space)
		}
	}
	result := SearchResult{Items: []SearchMatch{}}
	if len(visible) == 0 {
		return result, nil
	}
	// Matches are checked on the data volume, as listing a folder is.
	if !s.allowUnverifiedVolume && (s.volumeGuard == nil || s.volumeGuard.Check(ctx, s.volumeRoot, false) != nil) {
		return SearchResult{}, ErrVolumeUnavailable
	}
	finish, err := s.startSearch(ctx, actor.ID)
	if err != nil {
		return SearchResult{}, err
	}
	defer finish()
	// Catching up is a favour to names written a moment ago: when it fails,
	// the search still answers from the index, which says it is behind, and
	// RunNameIndex reports the failure.
	_, _ = s.indexNames(ctx, searchCatchUp)
	if ctx.Err() != nil {
		return SearchResult{}, ctx.Err()
	}
	if err := s.store.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM entry_names_pending)").Scan(&result.Indexing); err != nil {
		return SearchResult{}, err
	}
	folded := nameindex.Fold(query)
	docids, capped, err := s.searchCandidates(ctx, folded, visible)
	if err != nil {
		return SearchResult{}, err
	}
	ranked, err := s.searchMatches(ctx, folded, docids, visible)
	if err != nil {
		return SearchResult{}, err
	}
	matches, stopped, err := s.reachableMatches(ctx, roots, ranked)
	if err != nil {
		return SearchResult{}, err
	}
	result.Truncated = capped || stopped || len(matches) > searchResults
	if len(matches) > searchResults {
		matches = matches[:searchResults]
	}
	if err := s.searchFolders(ctx, matches); err != nil {
		return SearchResult{}, err
	}
	result.Items = append(result.Items, matches...)
	return result, nil
}

// searchCandidates returns the index documents that may match: those the
// FTS expression finds in the visible spaces, up to searchCandidates of
// them, and up to as many exact names, which the limit must not push out.
// Both take the names indexed last when there are more. A query without
// letters, digits or ideographs is looked for in the folded names, and so
// is one the FTS expression cannot parse: Go's letters follow a newer
// Unicode than the unicode61 tokenizer, so a few letters are separators to
// the index and leave an empty term. That scan reads only the
// searchScanWindow names indexed last, and is capped when there are more.
func (s *Service) searchCandidates(ctx context.Context, folded string, visible []string) ([]int64, bool, error) {
	spaces := make([]any, len(visible))
	for i, id := range visible {
		spaces[i] = id
	}
	inVisible := "space_id IN (" + sqlitedb.Placeholders(len(visible)) + ")"
	var docids []int64
	var err error
	if match := nameindex.Match(folded); match != "" {
		spaceTerms := make([]string, len(visible))
		for i, id := range visible {
			spaceTerms[i] = "space:" + spaceTerm(id)
		}
		docids, err = s.docids(ctx, "SELECT docid FROM entry_name_terms WHERE entry_name_terms MATCH ? ORDER BY docid DESC LIMIT ?",
			"("+match+") AND ("+strings.Join(spaceTerms, " OR ")+")", searchCandidates+1)
		if err != nil && ctx.Err() == nil && strings.Contains(err.Error(), "MATCH") {
			docids, err = nil, errNoMatchExpression
		}
	} else {
		err = errNoMatchExpression
	}
	windowFull := false
	if errors.Is(err, errNoMatchExpression) {
		// The inner query reads the window by docid whatever the spaces,
		// so an absent name costs searchScanWindow rows, not the catalog.
		docids, err = s.docids(ctx, "SELECT docid FROM (SELECT docid, space_id, folded FROM entry_names ORDER BY docid DESC LIMIT ?) WHERE "+
			inVisible+" AND instr(folded, ?) > 0 ORDER BY docid DESC LIMIT ?",
			append(append([]any{searchScanWindow}, spaces...), folded, searchCandidates+1)...)
		if err == nil {
			var older []int64
			older, err = s.docids(ctx, "SELECT docid FROM entry_names ORDER BY docid DESC LIMIT 1 OFFSET ?", searchScanWindow)
			windowFull = len(older) > 0
		}
	}
	if err != nil {
		return nil, false, err
	}
	capped := windowFull || len(docids) > searchCandidates
	if len(docids) > searchCandidates {
		docids = docids[:searchCandidates]
	}
	// An exact name is a folded name or a stem equal to the query; looking
	// stems up both ways reaches both through one index, and the condition
	// keeps report.docx out of the slots of report.pdf.
	exact, err := s.docids(ctx, "SELECT docid FROM entry_names WHERE stem IN (?, ?) AND "+inVisible+
		" AND (folded = ? OR stem = ?) ORDER BY docid DESC LIMIT ?",
		append(append([]any{folded, nameindex.Stem(folded, false)}, spaces...), folded, folded, searchCandidates)...)
	if err != nil {
		return nil, false, err
	}
	seen := make(map[int64]bool, len(docids))
	for _, docid := range docids {
		seen[docid] = true
	}
	for _, docid := range exact {
		if !seen[docid] {
			seen[docid] = true
			docids = append(docids, docid)
		}
	}
	return docids, capped, nil
}

// errNoMatchExpression sends a query to the scan of folded names.
var errNoMatchExpression = errors.New("no full-text expression for the query")

func (s *Service) docids(ctx context.Context, statement string, args ...any) ([]int64, error) {
	rows, err := s.store.db.QueryContext(ctx, statement, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []int64
	for rows.Next() {
		var docid int64
		if err := rows.Scan(&docid); err != nil {
			return nil, err
		}
		out = append(out, docid)
	}
	return out, rows.Err()
}

type rankedMatch struct {
	SearchMatch
	tier         int
	relativePath string
}

// searchMatches keeps the candidates whose folded names hold every word of
// the query and whose entries are in visible spaces, listed and placed,
// ranked.
func (s *Service) searchMatches(ctx context.Context, folded string, docids []int64, visible []string) ([]rankedMatch, error) {
	if len(docids) == 0 {
		return nil, nil
	}
	list, err := json.Marshal(docids)
	if err != nil {
		return nil, err
	}
	args := []any{string(list)}
	for _, id := range visible {
		args = append(args, id)
	}
	// CROSS JOIN keeps the candidate list as the outer loop: the planner
	// would otherwise walk an index of entries.
	rows, err := s.store.db.QueryContext(ctx, `
SELECT e.id, e.space_id, e.parent_id, e.name, e.kind, e.size_bytes, e.modified_at, e.relative_path
FROM json_each(?) j CROSS JOIN entry_names n ON n.docid = j.value CROSS JOIN entries e ON e.id = n.entry_id
WHERE e.space_id IN (`+sqlitedb.Placeholders(len(visible))+`) AND e.trashed = 0 AND `+placed, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	words := strings.Fields(folded)
	var ranked []rankedMatch
	for rows.Next() {
		var match rankedMatch
		var modified string
		if err := rows.Scan(&match.ID, &match.SpaceID, &match.ParentID, &match.Name, &match.Kind,
			&match.SizeBytes, &modified, &match.relativePath); err != nil {
			return nil, err
		}
		// The entry's name as it is now: the index may still hold the one
		// before a rename that waits to be indexed.
		name := nameindex.Fold(match.Name)
		stem := nameindex.Stem(name, match.Kind == EntryKindDirectory)
		if !holdsAll(name, words) {
			continue
		}
		switch {
		case name == folded || stem == folded:
			match.tier = 0
		case strings.HasPrefix(name, folded):
			match.tier = 1
		default:
			match.tier = 2
		}
		match.ModifiedAt, _ = time.Parse(time.RFC3339Nano, modified)
		ranked = append(ranked, match)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	slices.SortFunc(ranked, func(a, b rankedMatch) int {
		return cmp.Or(cmp.Compare(a.tier, b.tier), b.ModifiedAt.Compare(a.ModifiedAt), cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
	})
	return ranked, nil
}

// reachableMatches keeps, in rank order, the matches the member could find
// by listing folders through the file system, which production makes the
// File Broker acting as them: the catalog is shared by every member, but a
// folder's permissions may keep one from entering or listing it (ADR 0008).
// It checks until searchResults+1 are kept or searchChecks are checked;
// stopped says that it ran out of checks with matches left. A folder that
// refuses one match refuses all in it, so the others are left out unasked:
// one closed folder does not use up the checks.
func (s *Service) reachableMatches(ctx context.Context, roots map[string]string, ranked []rankedMatch) ([]SearchMatch, bool, error) {
	out := make([]SearchMatch, 0, min(len(ranked), searchResults+1))
	closed, asked := map[string]bool{}, map[string]bool{}
	checks, next := 0, 0
	for next < len(ranked) && len(out) <= searchResults {
		batch := ranked[next:min(len(ranked), next+searchResults+1-len(out))]
		next += len(batch)
		found := make([]reach, len(batch))
		waiting := make([]int, len(batch))
		for i := range waiting {
			waiting[i] = i
		}
		stopped := false
		// The first round asks for one match of each folder not asked about
		// before, the second for the rest of those that are not closed.
		for len(waiting) > 0 && !stopped {
			var round, later []int
			first := map[string]bool{}
			for _, i := range waiting {
				root, path, ok := matchPath(roots, batch[i])
				folder := filepath.Dir(path)
				switch {
				case !ok || underClosed(closed, root, folder):
				case asked[folder] || !first[folder]:
					first[folder] = true
					round = append(round, i)
				default:
					later = append(later, i)
				}
			}
			if left := searchChecks - checks; len(round) > left {
				round, stopped = round[:left], true
			}
			checks += len(round)
			group, groupCtx := errgroup.WithContext(ctx)
			group.SetLimit(searchCheckers)
			for _, i := range round {
				root, path, _ := matchPath(roots, batch[i])
				group.Go(func() (err error) {
					found[i], err = s.reaches(groupCtx, root, path)
					return err
				})
			}
			if err := group.Wait(); err != nil {
				return nil, false, err
			}
			for _, i := range round {
				_, path, _ := matchPath(roots, batch[i])
				asked[filepath.Dir(path)] = true
				if found[i] == reachClosed {
					closed[filepath.Dir(path)] = true
				}
			}
			waiting = later
		}
		for i, match := range batch {
			if found[i] == reachYes {
				out = append(out, match.SearchMatch)
			}
		}
		if stopped {
			return out, true, nil
		}
	}
	return out, false, nil
}

// matchPath is where match is and the root of its space; ok is false when
// the path does not lie below that root.
func matchPath(roots map[string]string, match rankedMatch) (root, path string, ok bool) {
	root = roots[match.SpaceID]
	path = filepath.Join(root, filepath.FromSlash(match.relativePath))
	return root, path, root != "" && withinRoot(root, path)
}

// underClosed says whether folder, or one above it up to root, is closed.
func underClosed(closed map[string]bool, root, folder string) bool {
	for ; withinRoot(root, folder); folder = filepath.Dir(folder) {
		if closed[folder] {
			return true
		}
		if folder == root {
			break
		}
	}
	return false
}

// reach is what asking for one match as the member told.
type reach int

const (
	reachNo     reach = iota // it is no longer at its path, or not asked
	reachClosed              // nor is anything else in its folder: they may not list one above it, or it was replaced
	reachYes
)

// reaches says whether the member finds the entry at path by browsing from
// root: that they can list every folder above it. A folder that only lets
// them through (x without r) would not show them its names, so the results
// do not either. An entry that is no longer there is left out too, until a
// pass finds where it went; so is one whose folder was replaced by a file or
// a symbolic link, which the File Broker reports as an unsupported type.
func (s *Service) reaches(ctx context.Context, root, path string) (reach, error) {
	_, err := s.fs.LstatListed(ctx, root, path)
	switch {
	case err == nil:
		return reachYes, nil
	case errors.Is(err, fs.ErrPermission),
		errors.Is(err, ErrUnsupportedType), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ELOOP):
		return reachClosed, nil
	case errors.Is(err, ErrForbidden), errors.Is(err, fs.ErrNotExist), errors.Is(err, ErrNotFound):
		return reachNo, nil
	}
	return reachNo, err
}

func holdsAll(name string, words []string) bool {
	for _, word := range words {
		if !strings.Contains(name, word) {
			return false
		}
	}
	return true
}

type searchFolder struct{ name, parentID string }

// searchFolders fills in the folders above each match, reading each folder
// once however many matches it holds.
func (s *Service) searchFolders(ctx context.Context, matches []SearchMatch) error {
	known := map[string]searchFolder{}
	wanted := map[string]bool{}
	for _, match := range matches {
		if match.ParentID != "" {
			wanted[match.ParentID] = true
		}
	}
	for depth := 0; len(wanted) > 0 && depth < 4096; depth++ {
		ids := make([]any, 0, len(wanted))
		for id := range wanted {
			ids = append(ids, id)
		}
		wanted = map[string]bool{}
		level, err := s.folderLevel(ctx, ids)
		if err != nil {
			return err
		}
		maps.Copy(known, level)
		for _, f := range level {
			if _, seen := known[f.parentID]; f.parentID != "" && !seen {
				wanted[f.parentID] = true
			}
		}
	}
	for i := range matches {
		folders := []Folder{}
		for id := matches[i].ParentID; id != "" && len(folders) <= 4096; {
			f, ok := known[id]
			if !ok {
				break
			}
			folders = append(folders, Folder{ID: id, Name: f.name})
			id = f.parentID
		}
		slices.Reverse(folders)
		matches[i].Folders = folders
	}
	return nil
}

// folderLevel reads one level of folders above the matches.
func (s *Service) folderLevel(ctx context.Context, ids []any) (map[string]searchFolder, error) {
	rows, err := s.store.db.QueryContext(ctx, "SELECT id, name, parent_id FROM entries WHERE id IN ("+
		sqlitedb.Placeholders(len(ids))+") AND kind = 'directory' AND trashed = 0", ids...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	level := map[string]searchFolder{}
	for rows.Next() {
		var id string
		var f searchFolder
		if err := rows.Scan(&id, &f.name, &f.parentID); err != nil {
			return nil, err
		}
		level[id] = f
	}
	return level, rows.Err()
}
