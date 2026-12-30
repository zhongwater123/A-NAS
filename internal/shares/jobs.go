package shares

import (
	"context"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

var errCommitRecord = errors.New("target published but task state could not be recorded")

func selectedEntries(r *record, ids []string) ([]Entry, error) {
	if len(ids) == 0 || len(ids) > MaxEntries {
		return nil, ErrInvalid
	}
	entries := r.Share.Entries
	// Duplicate request IDs count toward the limit, but select each entry once.
	requested := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		requested[id] = struct{}{}
	}
	out := make([]Entry, 0, len(requested))
	var folders []string
	hasNestedSelection := false
	// The published manifest has one entry per generated ID.
	for _, e := range entries {
		if _, ok := requested[e.ID]; !ok {
			continue
		}
		out = append(out, e)
		if e.IsDir {
			folders = append(folders, e.Path+"/")
		}
		hasNestedSelection = hasNestedSelection || strings.Contains(e.Path, "/")
		if len(out) == len(requested) {
			break
		}
	}
	if len(out) != len(requested) {
		return nil, ErrInvalid
	}

	sortEntriesByPath(out)
	if len(out) == len(entries) || (len(folders) == 0 && !hasNestedSelection) {
		return out, nil
	}
	// Keep only disjoint, slash-terminated subtree prefixes. Once sorted,
	// the predecessor of an entry's path is its only possible subtree match.
	slices.Sort(folders)
	roots := folders[:0]
	for _, folder := range folders {
		if len(roots) == 0 || !strings.HasPrefix(folder, roots[len(roots)-1]) {
			roots = append(roots, folder)
		}
	}

	// Only explicit selections are needed to find ancestors: any directory
	// inside a selected subtree will already be included by its root.
	picks := out
	for _, e := range entries {
		if _, ok := requested[e.ID]; ok {
			continue
		}
		if inSelectedSubtree(roots, e.Path) || (e.IsDir && hasNestedSelection && hasSelectedDescendant(picks, e.Path)) {
			out = append(out, e)
		}
	}
	if len(out) > len(picks) {
		sortEntriesByPath(out)
	}
	return out, nil
}

func inSelectedSubtree(roots []string, path string) bool {
	switch len(roots) {
	case 0:
		return false
	case 1:
		return strings.HasPrefix(path, roots[0])
	default:
		i, _ := slices.BinarySearch(roots, path)
		return i > 0 && strings.HasPrefix(path, roots[i-1])
	}
}

func hasSelectedDescendant(picks []Entry, path string) bool {
	prefix := path + "/"
	i := sort.Search(len(picks), func(i int) bool { return picks[i].Path >= prefix })
	return i < len(picks) && strings.HasPrefix(picks[i].Path, prefix)
}

func sortEntriesByPath(entries []Entry) {
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Path, b.Path) })
}

func (s *Store) Save(ctx context.Context, u User, shareID string, req SaveRequest) (Job, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.access(ctx, u, shareID)
	if err != nil {
		return Job{}, err
	}
	if recipient(r, u.ID) == nil {
		return Job{}, ErrNotFound
	}
	if !validKey(req.RequestID) || req.Target.RootID == "" || len(req.Target.RootID) > 4096 || len(req.Target.ParentID) > 4096 {
		return Job{}, ErrInvalid
	}
	req.Target.ShareID = ""
	req.Target.JobID = ""
	key := requestKey(u.ID, "save", req.RequestID)
	digest := hash(struct {
		ShareID string
		Request SaveRequest
	}{shareID, req})
	for _, existing := range s.records {
		if old, ok := existing.Requests[key]; ok {
			if old.Hash != digest {
				return Job{}, ErrConflict
			}
			return copyJob(existing.Jobs[old.ID].Job), nil
		}
	}
	if !s.isActive(r) {
		return Job{}, ErrInactive
	}
	if len(s.running) >= s.options.MaxTasks {
		return Job{}, ErrBusy
	}
	if err = s.volume(ctx); err != nil {
		return Job{}, err
	}
	entries, err := selectedEntries(r, req.EntryIDs)
	if err != nil {
		return Job{}, err
	}
	job := Job{ID: newID(), ShareID: shareID, UserID: u.ID, Status: "running", CreatedAt: s.now(), EntryIDs: []string{}, CompletedIDs: []string{}}
	for _, e := range entries {
		job.EntryIDs = append(job.EntryIDs, e.ID)
		job.BytesTotal += e.Size
	}
	target := req.Target
	target.ShareID = shareID
	target.JobID = job.ID
	r.Jobs[job.ID] = &storedJob{Job: job, Target: target}
	r.Requests[key] = requestRecord{Hash: digest, ID: job.ID}
	if err = s.persist(r); err != nil {
		delete(r.Jobs, job.ID)
		delete(r.Requests, key)
		return Job{}, err
	}
	taskCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.running[job.ID] = running{shareID: shareID, cancel: cancel, save: true, ctx: taskCtx, user: u}
	s.wg.Add(1)
	go s.save(taskCtx, u, shareID, job.ID, entries, r.Share.Entries, target)
	return copyJob(job), nil
}
func copyJob(j Job) Job {
	j.EntryIDs = append([]string{}, j.EntryIDs...)
	j.CompletedIDs = append([]string{}, j.CompletedIDs...)
	return j
}
func (s *Store) jobAllowed(ctx context.Context, u User, r *record, j *storedJob) error {
	if err := s.authorize(ctx, u); err != nil {
		return err
	}
	if r.Share.Status == "revoked" || j.Job.Status != "running" {
		return ErrInactive
	}
	active, err := s.options.Active(ctx, r.Share.Sender.ID)
	if err != nil {
		return err
	}
	if !active {
		return ErrUnauthorized
	}
	return s.volume(ctx)
}
func nonemptyFolders(manifest []Entry) map[string]bool {
	// Required folders are published before their children. Only a folder
	// that was empty in the full share is itself a saved item.
	hasChildren := map[string]bool{}
	for _, e := range manifest {
		for parent := path.Dir(e.Path); parent != "." && !hasChildren[parent]; parent = path.Dir(parent) {
			hasChildren[parent] = true
		}
	}
	return hasChildren
}

// Older versions marked a recipient saved on the first published node.
// Correct that flag only when the complete job history proves that every
// published node was a nonempty folder. Unknown IDs are not proof.
func correctFolderReceipts(r *record) {
	var candidates map[string]*Recipient
	for i := range r.Share.Recipients {
		p := &r.Share.Recipients[i]
		if p.Saved && !p.SaveUncertain && p.SavedFiles == 0 && len(r.Saved[p.UserID]) == 0 {
			if candidates == nil {
				candidates = make(map[string]*Recipient)
			}
			candidates[p.UserID] = p
		}
	}
	if len(candidates) == 0 {
		return
	}
	parents := nonemptyFolders(r.Share.Entries)
	shells := make(map[string]bool, len(parents))
	for _, e := range r.Share.Entries {
		if e.IsDir && parents[e.Path] {
			shells[e.ID] = true
		}
	}
	for _, j := range r.Jobs {
		user := j.Job.UserID
		p := candidates[user]
		if p == nil {
			continue
		}
		for _, id := range j.Job.CompletedIDs {
			if !shells[id] {
				p.Saved = true
				delete(candidates, user)
				break
			}
			p.Saved = false
		}
	}
}

// publishedEntry is one entry a save job published into its target.
type publishedEntry struct {
	id string
	// marksSaved: a file, or a folder that was empty in the full share,
	// shows that the recipient saved something. isFile: it counts as a
	// saved file.
	marksSaved, isFile bool
}

// confirmPublished counts an entry a save job published, once.
func confirmPublished(r *record, j *storedJob, e publishedEntry) {
	if slices.Contains(j.Job.CompletedIDs, e.id) {
		return
	}
	j.Job.CompletedIDs = append(j.Job.CompletedIDs, e.id)
	user := j.Job.UserID
	p := recipient(r, user)
	if p == nil {
		return
	}
	if e.marksSaved {
		p.Saved = true
	}
	if r.Saved == nil {
		r.Saved = map[string]map[string]bool{}
	}
	if r.Saved[user] == nil {
		r.Saved[user] = map[string]bool{}
	}
	if e.isFile {
		r.Saved[user][e.id] = true
	}
	p.SavedFiles = len(r.Saved[user])
}

func (s *Store) save(ctx context.Context, u User, shareID, jobID string, entries, manifest []Entry, target Target) {
	defer s.wg.Done()
	hasChildren := nonemptyFolders(manifest)
	allowed := map[string]Entry{}
	for _, e := range entries {
		allowed[e.ID] = e
	}
	open := func(id string) (io.ReadCloser, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		r := s.records[shareID]
		if err := s.jobAllowed(ctx, u, r, r.Jobs[jobID]); err != nil {
			return nil, err
		}
		e, ok := allowed[id]
		if !ok || e.IsDir {
			return nil, ErrNotFound
		}
		file, err := os.Open(filepath.Join(s.dir, shareID, id))
		if err != nil {
			return nil, err
		}
		return &jobReader{ReadCloser: file, ctx: ctx, store: s, user: u, shareID: shareID, jobID: jobID}, nil
	}
	commit := func(id string, publish func() error) error {
		s.mu.Lock()
		defer s.mu.Unlock()
		r := s.records[shareID]
		j := r.Jobs[jobID]
		e, ok := allowed[id]
		if !ok || publish == nil {
			return ErrInvalid
		}
		if err := s.jobAllowed(ctx, u, r, j); err != nil {
			return err
		}
		if slices.Contains(j.Job.CompletedIDs, id) {
			return ErrConflict
		}
		if err := publish(); err != nil {
			return err
		}
		published := publishedEntry{id: id, marksSaved: !e.IsDir || !hasChildren[e.Path], isFile: !e.IsDir}
		confirmPublished(r, j, published)
		if err := s.recordPublished(r, jobID, published); err != nil {
			return errors.Join(errCommitRecord, err)
		}
		return nil
	}
	progress := func(bytes int64) {
		s.mu.Lock()
		defer s.mu.Unlock()
		j := s.records[shareID].Jobs[jobID]
		if bytes > 0 {
			j.Job.BytesDone += bytes
			if j.Job.BytesDone > j.Job.BytesTotal {
				j.Job.BytesDone = j.Job.BytesTotal
			}
		}
	}
	err := s.options.Backend.Save(ctx, u, target, entries, open, commit, progress)
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.records[shareID]
	j := r.Jobs[jobID]
	if err == nil {
		err = s.jobAllowed(ctx, u, r, j)
	}
	if err == nil && len(j.Job.CompletedIDs) != len(entries) {
		err = errors.New("save did not publish all entries")
	}
	if err != nil {
		j.Job.Status = "failed"
		j.Job.Error = "Unable to save share: " + safeError(err)
		if r.Share.Status == "revoked" || errors.Is(err, context.Canceled) {
			j.Job.Status = "cancelled"
		}
		if s.interruptReason != "" && r.Share.Status != "revoked" {
			j.Job.Status = "interrupted"
			j.Job.Error = s.interruptReason
		}
		if errors.Is(err, ErrPublicationUnknown) {
			j.Job.Status = "interrupted"
			j.Job.Error = "Publication could not be confirmed; complete target files may exist and the saved count may be incomplete"
			recipient(r, u.ID).SaveUncertain = true
		}
	} else {
		j.Job.Status = "completed"
		j.Job.BytesDone = j.Job.BytesTotal
	}
	now := s.now()
	j.Job.FinishedAt = &now
	delete(s.running, jobID)
	if persistErr := s.persist(r); persistErr != nil {
		if j.Job.Status == "interrupted" {
			j.Job.Error += "; task state could not be recorded"
		} else {
			j.Job.Status = "failed"
			j.Job.Error = "Task state could not be recorded; completed files remain saved"
		}
		_ = s.persist(r)
	}
	_ = s.cleanupLocked(ctx, r)
}
func (s *Store) Job(ctx context.Context, u User, id string) (Job, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.authorize(ctx, u); err != nil {
		return Job{}, err
	}
	for _, r := range s.records {
		if j := r.Jobs[id]; j != nil && j.Job.UserID == u.ID {
			if _, err := s.access(ctx, u, r.Share.ID); err != nil {
				return Job{}, err
			}
			return copyJob(j.Job), nil
		}
	}
	return Job{}, ErrNotFound
}
func (s *Store) Jobs(ctx context.Context, u User, shareID string) ([]Job, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.access(ctx, u, shareID)
	if err != nil {
		return nil, err
	}
	if recipient(r, u.ID) == nil {
		return nil, ErrNotFound
	}
	out := []Job{}
	for _, job := range r.Jobs {
		if job.Job.UserID == u.ID {
			out = append(out, copyJob(job.Job))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out, nil
}

type jobReader struct {
	io.ReadCloser
	ctx            context.Context
	store          *Store
	user           User
	shareID, jobID string
}

func (r *jobReader) Read(p []byte) (int, error) {
	r.store.mu.Lock()
	share := r.store.records[r.shareID]
	err := r.store.jobAllowed(r.ctx, r.user, share, share.Jobs[r.jobID])
	r.store.mu.Unlock()
	if err != nil {
		return 0, err
	}
	return r.ReadCloser.Read(p)
}
