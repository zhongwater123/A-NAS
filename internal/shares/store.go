package shares

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

type requestRecord struct {
	Hash      string
	ID        string
	MessageID int64
}
type storedJob struct {
	Job    Job
	Target Target
}
type event struct {
	Notification Notification
	To           string
}
type record struct {
	Share          Share
	Threads        map[string][]Message
	Jobs           map[string]*storedJob
	Requests       map[string]requestRecord
	Events         []event
	Saved          map[string]map[string]bool
	ContentRemoved bool
	dirty          bool
}
type running struct {
	shareID string
	cancel  context.CancelFunc
	save    bool
	ctx     context.Context
	user    User
}
type Store struct {
	mu              sync.Mutex
	db              *sql.DB
	dir             string
	options         Options
	records         map[string]*record
	running         map[string]running
	streams         map[string]*contentReader
	nextEvent       int64
	wg              sync.WaitGroup
	life            context.Context // Ends when the store stops.
	stop            context.CancelFunc
	closed          bool
	interruptReason string
	fenced          map[string]bool // Acknowledgements belong only to this bridge/store generation.
}

func Open(dbPath, contentDir string, options Options) (*Store, error) {
	if dbPath == "" || contentDir == "" || options.Backend == nil || options.Active == nil {
		return nil, ErrInvalid
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.MaxTasks <= 0 {
		options.MaxTasks = 4
	}
	if options.CheckVolume != nil {
		if err := options.CheckVolume(context.Background()); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(contentDir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(contentDir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrInvalid
	}
	db, err := sqlitedb.Open(dbPath, sqlitedb.Options{Durable: true})
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, dir: contentDir, options: options, records: map[string]*record{}, running: map[string]running{}, streams: map[string]*contentReader{}}
	s.fenced = map[string]bool{}
	s.life, s.stop = context.WithCancel(context.Background())
	// The store asks the account service while it holds mu. Those questions end
	// when the store stops, so Close and Interrupt never wait on that service.
	s.options.Active = func(ctx context.Context, id string) (bool, error) {
		ctx, done := s.whileOpen(ctx)
		defer done()
		return options.Active(ctx, id)
	}
	if lookup := options.ActiveAccounts; lookup != nil {
		s.options.ActiveAccounts = func(ctx context.Context) (map[string]bool, error) {
			ctx, done := s.whileOpen(ctx)
			defer done()
			return lookup(ctx)
		}
	}
	if authorize := options.Authorize; authorize != nil {
		s.options.Authorize = func(ctx context.Context, u User) error {
			ctx, done := s.whileOpen(ctx)
			defer done()
			return authorize(ctx, u)
		}
	}
	if err = sqlitedb.Migrate(context.Background(), db, databaseSchema); err != nil {
		_ = db.Close()
		return nil, err
	}
	rows, err := db.Query(`SELECT document FROM share_documents`)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			break
		}
		var r record
		if err = json.Unmarshal(raw, &r); err != nil {
			break
		}
		s.records[r.Share.ID] = &r
		for _, e := range r.Events {
			if e.Notification.ID > s.nextEvent {
				s.nextEvent = e.Notification.ID
			}
		}
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	replayed, err := s.loadPublished()
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	for _, r := range s.records {
		// Writing the document folds the replayed progress into it.
		changed := replayed[r.Share.ID]
		if r.Share.Status == "preparing" {
			r.Share.Status = "failed"
			r.Share.Error = "Preparation interrupted by service restart"
			changed = true
		}
		for _, j := range r.Jobs {
			if j.Job.Status == "running" {
				j.Job.Status = "interrupted"
				j.Job.Error = "Save interrupted by service restart; complete target files may exist and the saved count may be incomplete"
				if p := recipient(r, j.Job.UserID); p != nil {
					p.SaveUncertain = true
				}
				now := s.now()
				j.Job.FinishedAt = &now
				changed = true
			}
		}
		correctFolderReceipts(r)
		if changed {
			if err = s.persist(r); err != nil {
				_ = db.Close()
				return nil, err
			}
		}
	}
	// Only generated object directories are managed; unknown files are untouched.
	children, err := os.ReadDir(s.dir)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	for _, child := range children {
		if validID(child.Name()) && s.records[child.Name()] == nil {
			if err = os.RemoveAll(filepath.Join(s.dir, child.Name())); err != nil {
				_ = db.Close()
				return nil, err
			}
		}
	}
	s.wg.Go(func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-s.life.Done():
				return
			case <-ticker.C:
				_ = s.Maintain(s.life)
			}
		}
	})
	return s, nil
}

// whileOpen is ctx, ended also when the store stops.
func (s *Store) whileOpen(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(s.life, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}

func (s *Store) Close() error {
	// First end what holds mu while it waits on another service.
	s.stop()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	for _, r := range s.running {
		r.cancel()
	}
	for _, r := range s.streams {
		r.stop()
	}
	s.mu.Unlock()
	s.wg.Wait()
	return s.db.Close()
}

// Interrupt stops this store generation without restarting or expanding any
// accepted task. A fresh store/bridge handshake is required before new work.
func (s *Store) Interrupt(reason string) error {
	// As in Close, before mu: what holds it may be waiting on another service.
	s.stop()
	s.mu.Lock()
	if !s.closed {
		s.interruptReason = reason
	}
	s.mu.Unlock()
	return s.Close()
}
func (s *Store) now() time.Time { return s.options.Now().UTC() }
func (s *Store) persist(r *record) error {
	r.dirty = true
	if err := s.volume(context.Background()); err != nil {
		return err
	}
	raw, err := json.Marshal(r)
	if err != nil {
		return err
	}
	// The document holds the save progress recorded since it was last
	// written, so those rows go with the same commit.
	err = sqlitedb.WithTx(context.Background(), s.db, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO share_documents(id,document) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document`, r.Share.ID, raw); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM share_save_progress WHERE share_id = ?`, r.Share.ID)
		return err
	})
	if err == nil {
		r.dirty = false
	}
	return err
}

// recordPublished keeps one entry a save job published, already counted in
// memory, as a row of its own. Writing the whole document for every entry
// made a save of n files write O(n²) bytes (2000 files: 0.8 GB), each
// commit with a full sync while every share waited for mu.
func (s *Store) recordPublished(r *record, jobID string, e publishedEntry) error {
	err := s.volume(context.Background())
	if err == nil {
		_, err = s.db.Exec(`INSERT INTO share_save_progress(share_id, job_id, entry_id, marks_saved, is_file) VALUES(?,?,?,?,?)`,
			r.Share.ID, jobID, e.id, e.marksSaved, e.isFile)
	}
	if err != nil {
		// The next write of the document, or Close, keeps it instead.
		r.dirty = true
	}
	return err
}

// loadPublished applies the save progress recorded after each document was
// last written, in the order it was published, and names the shares it
// changed.
func (s *Store) loadPublished() (map[string]bool, error) {
	rows, err := s.db.Query(`SELECT share_id, job_id, entry_id, marks_saved, is_file FROM share_save_progress ORDER BY rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	replayed := map[string]bool{}
	for rows.Next() {
		var shareID, jobID string
		var e publishedEntry
		if err := rows.Scan(&shareID, &jobID, &e.id, &e.marksSaved, &e.isFile); err != nil {
			return nil, err
		}
		r := s.records[shareID]
		if r == nil {
			continue
		}
		replayed[shareID] = true
		if j := r.Jobs[jobID]; j != nil {
			confirmPublished(r, j, e)
		}
	}
	return replayed, rows.Err()
}
func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func validID(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}
func validText(text string, empty bool) bool {
	return utf8.ValidString(text) && len(text) <= MaxMessageBytes && (empty || strings.TrimSpace(text) != "")
}
func validKey(key string) bool {
	return len(key) > 0 && len(key) <= 128 && utf8.ValidString(key) && !strings.ContainsRune(key, 0)
}
func hash(value any) string {
	raw, _ := json.Marshal(value)
	v := sha256.Sum256(raw)
	return hex.EncodeToString(v[:])
}
func requestKey(user, op, key string) string { return hash([]string{user, op, key}) }
func (s *Store) authorize(ctx context.Context, u User) error {
	return s.authorizeUsing(ctx, u, s.options.Active)
}

func (s *Store) authorizeUsing(ctx context.Context, u User, lookup activeLookup) error {
	if s.closed {
		return ErrInactive
	}
	if u.ID == "" {
		return ErrUnauthorized
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.options.Authorize != nil {
		if err := s.options.Authorize(ctx, u); err != nil {
			return err
		}
	}
	active, err := lookup(ctx, u.ID)
	if err != nil {
		return err
	}
	if !active {
		return ErrUnauthorized
	}
	return nil
}
func (s *Store) volume(ctx context.Context) error {
	if s.options.CheckVolume != nil {
		return s.options.CheckVolume(ctx)
	}
	return nil
}

// CheckStorage lets the process supervisor withdraw its API when the opened
// volume identity changes; individual content operations also check it.
func (s *Store) CheckStorage(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrInactive
	}
	return s.volume(ctx)
}
func (s *Store) isActive(r *record) bool {
	return r.Share.Status == "published" && r.Share.ExpiresAt != nil && s.now().Before(*r.Share.ExpiresAt)
}
func recipient(r *record, id string) *Recipient {
	for i := range r.Share.Recipients {
		if r.Share.Recipients[i].UserID == id {
			return &r.Share.Recipients[i]
		}
	}
	return nil
}
func (s *Store) access(ctx context.Context, u User, id string) (*record, error) {
	lookup, err := s.activeAccounts(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.authorizeUsing(ctx, u, lookup); err != nil {
		return nil, err
	}
	return s.accessAuthorized(ctx, u, id, lookup)
}

// accessAuthorized shares the request's account snapshot after caller
// authorization. Lists need not repeat the session lookup for every item.
func (s *Store) accessAuthorized(ctx context.Context, u User, id string, lookup activeLookup) (*record, error) {
	r := s.records[id]
	if r == nil || (r.Share.Sender.ID != u.ID && recipient(r, u.ID) == nil) {
		return nil, ErrNotFound
	}
	if r.Share.Sender.ID != u.ID && (r.Share.Status == "preparing" || r.Share.Status == "failed") {
		return nil, ErrNotFound
	}
	if r.ContentRemoved || (r.Share.Status != "published" && r.Share.Status != "preparing") {
		return r, nil
	}
	active, err := lookup(ctx, r.Share.Sender.ID)
	if err != nil {
		return nil, err
	}
	if !active && (r.Share.Status == "published" || r.Share.Status == "preparing") {
		s.revokeLocked(r, "Sender account is unavailable")
		if err = errors.Join(s.persist(r), s.fence(ctx, r.Share.ID)); err != nil {
			return nil, err
		}
	}
	return r, nil
}
func (s *Store) view(r *record, u User) Share {
	v := r.Share
	v.Entries = append([]Entry{}, r.Share.Entries...)
	v.Recipients = []Recipient{}
	for _, p := range r.Share.Recipients {
		if u.ID == r.Share.Sender.ID || p.UserID == u.ID {
			v.Recipients = append(v.Recipients, p)
		}
	}
	v.Status = s.viewStatus(r)
	return v
}

func (s *Store) viewStatus(r *record) string {
	if r.Share.Status == "published" && !s.isActive(r) {
		return "expired"
	}
	return r.Share.Status
}

func (s *Store) Create(ctx context.Context, u User, req CreateRequest) (Share, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.authorize(ctx, u); err != nil {
		return Share{}, err
	}
	if !validKey(req.RequestID) || !validText(req.Message, true) || len(req.SourceIDs) == 0 || len(req.SourceIDs) > 100 || len(req.RecipientIDs) == 0 || len(req.RecipientIDs) > 100 {
		return Share{}, ErrInvalid
	}
	key := requestKey(u.ID, "create", req.RequestID)
	digest := hash(req)
	for _, r := range s.records {
		if old, ok := r.Requests[key]; ok {
			if old.Hash != digest {
				return Share{}, ErrConflict
			}
			return s.view(r, u), nil
		}
	}
	if len(s.running) >= s.options.MaxTasks {
		return Share{}, ErrBusy
	}
	if err := s.volume(ctx); err != nil {
		return Share{}, err
	}
	seen := map[string]bool{}
	recipients := []Recipient{}
	for _, id := range req.RecipientIDs {
		if id == u.ID || id == "" || seen[id] {
			return Share{}, ErrInvalid
		}
		active, err := s.options.Active(ctx, id)
		if err != nil {
			return Share{}, err
		}
		if !active {
			return Share{}, ErrInvalid
		}
		seen[id] = true
		recipients = append(recipients, Recipient{UserID: id})
	}
	for _, id := range req.SourceIDs {
		if id == "" || len(id) > 4096 {
			return Share{}, ErrInvalid
		}
	}
	r := &record{Share: Share{ID: newID(), Sender: u, Status: "preparing", CreatedAt: s.now(), Entries: []Entry{}, Recipients: recipients}, Threads: map[string][]Message{}, Jobs: map[string]*storedJob{}, Requests: map[string]requestRecord{}, Saved: map[string]map[string]bool{}}
	r.Requests[key] = requestRecord{Hash: digest, ID: r.Share.ID}
	if err := s.persist(r); err != nil {
		return Share{}, err
	}
	s.records[r.Share.ID] = r
	taskCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.running[r.Share.ID] = running{shareID: r.Share.ID, cancel: cancel, ctx: taskCtx, user: u}
	s.wg.Add(1)
	go s.prepare(taskCtx, u, r.Share.ID, req)
	return s.view(r, u), nil
}
func validPath(p string) bool {
	if p == "" || len(p) > 4096 || !utf8.ValidString(p) || strings.ContainsAny(p, "\\\x00:") || strings.HasPrefix(p, "/") || path.Clean(p) != p {
		return false
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == "." || part == ".." || part == "" || len(part) > 255 {
			return false
		}
	}
	return true
}
func (s *Store) prepare(ctx context.Context, u User, id string, req CreateRequest) {
	defer s.wg.Done()
	entries := []Entry{}
	names := map[string]bool{}
	var total int64
	err := s.volume(ctx)
	if err == nil {
		err = os.Mkdir(filepath.Join(s.dir, id), 0700)
	}
	if err == nil {
		err = s.options.Backend.Capture(ctx, u, req.SourceIDs, func(e Entry, reader io.Reader) error {
			s.mu.Lock()
			authErr := s.authorize(ctx, u)
			s.mu.Unlock()
			if authErr != nil {
				return authErr
			}
			if err := s.volume(ctx); err != nil {
				return err
			}
			if !validPath(e.Path) || e.Size < 0 || names[e.Path] || len(entries) >= MaxEntries {
				return ErrInvalid
			}
			names[e.Path] = true
			e.ID = newID()
			if !e.IsDir {
				if reader == nil {
					return ErrInvalid
				}
				file, err := os.OpenFile(filepath.Join(s.dir, id, e.ID), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
				if err != nil {
					return err
				}
				n, err := captureFile(ctx, file, reader, e.Size, s.options.RequireClone)
				if err == nil {
					err = file.Sync()
				}
				if err == nil {
					err = file.Chmod(0400)
				}
				closeErr := file.Close()
				if err == nil {
					err = closeErr
				}
				if err != nil {
					return err
				}
				if n != e.Size {
					return errors.New("source content changed during capture")
				}
				total += n
			} else {
				e.Size = 0
			}
			entries = append(entries, e)
			s.mu.Lock()
			r := s.records[id]
			r.Share.PreparedBytes = total
			s.mu.Unlock()
			return nil
		})
	}
	// Blob data and directory entries reach storage before their manifest.
	if err == nil {
		err = s.volume(ctx)
	}
	if err == nil {
		err = syncDirectory(filepath.Join(s.dir, id))
	}
	if err == nil {
		err = syncDirectory(s.dir)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.records[id]
	delete(s.running, id)
	if err == nil {
		err = s.authorize(ctx, u)
	}
	if r.Share.Status == "revoked" {
		err = ErrInactive
	}
	if err == nil && len(entries) == 0 {
		err = ErrInvalid
	}
	if err != nil {
		if r.Share.Status != "revoked" {
			r.Share.Status = "failed"
			r.Share.Error = "Unable to prepare share: " + safeError(err)
			if s.interruptReason != "" {
				r.Share.Error = s.interruptReason
			}
		}
	} else {
		now := s.now()
		expires := now.Add(7 * 24 * time.Hour)
		r.Share.Status = "published"
		r.Share.PublishedAt = &now
		r.Share.ExpiresAt = &expires
		r.Share.Entries = entries
		for _, p := range r.Share.Recipients {
			r.Threads[p.UserID] = []Message{}
			if req.Message != "" {
				m := Message{ID: 1, Sender: u, Text: req.Message, CreatedAt: now}
				r.Threads[p.UserID] = append(r.Threads[p.UserID], m)
				thread := recipient(r, p.UserID)
				thread.LastMessage = 1
				// The sender wrote the note, so it is never unread on their side.
				thread.SenderReadThrough = 1
			}
			s.event(r, p.UserID, p.UserID, "share", 0)
		}
	}
	if persistErr := s.persist(r); persistErr != nil {
		r.Share.Status = "failed"
		r.Share.Error = "Unable to persist prepared share"
		r.Events = nil
		_ = s.persist(r)
	}
	_ = s.cleanupLocked(ctx, r)
}
func safeError(err error) string {
	switch {
	case errors.Is(err, errCommitRecord):
		return "file was saved but its task state could not be recorded"
	case errors.Is(err, context.Canceled):
		return "operation stopped"
	case errors.Is(err, ErrUnauthorized):
		return "session or account unavailable"
	case errors.Is(err, ErrInactive):
		return "share withdrawn"
	case errors.Is(err, ErrBridgeChanged):
		return "file service restarted; retry the operation"
	case errors.Is(err, ErrInvalid):
		return "invalid or changed source content"
	case errors.Is(err, os.ErrPermission):
		return "permission denied"
	default:
		return "storage or file operation failed"
	}
}
func (s *Store) Get(ctx context.Context, u User, id string, markViewed bool) (Share, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.access(ctx, u, id)
	if err != nil {
		return Share{}, err
	}
	if markViewed && u.ID != r.Share.Sender.ID {
		p := recipient(r, u.ID)
		if p.ViewedAt == nil {
			now := s.now()
			p.ViewedAt = &now
			if err = s.persist(r); err != nil {
				p.ViewedAt = nil
				return Share{}, err
			}
		}
	}
	return s.view(r, u), nil
}

// ListPage returns one page of visible shares. Account checks still run for
// the complete history, but only the returned page copies files and recipients.
func (s *Store) ListPage(ctx context.Context, u User, direction string, offset int64, limit int) (SharePage, error) {
	if offset < 0 || limit < 1 || limit > MaxPage {
		return SharePage{}, ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	lookup, err := s.activeAccounts(ctx)
	if err != nil {
		return SharePage{}, err
	}
	if err := s.authorizeUsing(ctx, u, lookup); err != nil {
		return SharePage{}, err
	}
	if direction != "sent" && direction != "received" {
		return SharePage{}, ErrInvalid
	}
	var records []*record
	if err := s.visitListed(ctx, u, direction, lookup, func(r *record) {
		records = append(records, r)
	}); err != nil {
		return SharePage{}, err
	}
	slices.SortFunc(records, func(a, b *record) int {
		if order := b.Share.CreatedAt.Compare(a.Share.CreatedAt); order != 0 {
			return order
		}
		return strings.Compare(a.Share.ID, b.Share.ID)
	})
	// Keep offsets as int64, including on builds where int is narrower.
	end := int64(len(records))
	start := min(offset, end)
	next := int64(0)
	if int64(limit) < end-start {
		end = start + int64(limit)
		next = end
	}
	items := make([]Share, 0, end-start)
	for _, r := range records[start:end] {
		items = append(items, s.view(r, u))
	}
	return SharePage{Items: items, NextOffset: next}, nil
}

// visitListed visits the shares u can see in the direction, in no order.
func (s *Store) visitListed(ctx context.Context, u User, direction string, lookup activeLookup, visit func(*record)) error {
	for id, r := range s.records {
		if (direction == "sent" && r.Share.Sender.ID == u.ID) || (direction == "received" && recipient(r, u.ID) != nil) {
			r, err := s.accessAuthorized(ctx, u, id, lookup)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			visit(r)
		}
	}
	return nil
}

// Unread counts the shares of each list that have news for u, over all of
// them: the share window reads the lists a page at a time.
func (s *Store) Unread(ctx context.Context, u User) (UnreadCounts, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	lookup, err := s.activeAccounts(ctx)
	if err != nil {
		return UnreadCounts{}, err
	}
	if err := s.authorizeUsing(ctx, u, lookup); err != nil {
		return UnreadCounts{}, err
	}
	now := s.now()
	count := func(direction string) (int, error) {
		n := 0
		err := s.visitListed(ctx, u, direction, lookup, func(r *record) {
			// Only inspect the conversation cursors, not the file entries.
			v := r.Share
			v.Status = s.viewStatus(r)
			if unread(v, u.ID, now) {
				n++
			}
		})
		return n, err
	}
	var counts UnreadCounts
	if counts.Received, err = count("received"); err != nil {
		return UnreadCounts{}, err
	}
	if counts.Sent, err = count("sent"); err != nil {
		return UnreadCounts{}, err
	}
	return counts, nil
}

// unread says whether an already visible share has news for userID: a
// received share still open that they have not opened, or messages past
// their read cursor in a conversation of it. The share window marks list
// rows by the same rule (isUnread in web/src/shares/format.ts);
// testdata/unread.json holds the cases both sides check.
func unread(v Share, userID string, now time.Time) bool {
	sender := v.Sender.ID == userID
	open := v.Status == "published" && (v.ExpiresAt == nil || now.Before(*v.ExpiresAt))
	for _, p := range v.Recipients {
		read := p.SenderReadThrough
		if !sender {
			if p.UserID != userID {
				continue
			}
			if open && p.ViewedAt == nil {
				return true
			}
			read = p.ReadThrough
		}
		if p.LastMessage > read {
			return true
		}
	}
	return false
}
func (s *Store) revokeLocked(r *record, reason string) {
	r.Share.Status = "revoked"
	r.Share.Error = reason
	for _, run := range s.running {
		if run.shareID == r.Share.ID {
			run.cancel()
		}
	}
	for _, reader := range s.streams {
		if reader.shareID == r.Share.ID {
			reader.stop()
		}
	}
}
func (s *Store) Revoke(ctx context.Context, u User, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.access(ctx, u, id)
	if err != nil {
		return err
	}
	if u.ID != r.Share.Sender.ID {
		return ErrNotFound
	}
	s.revokeLocked(r, "")
	if err = errors.Join(s.persist(r), s.fence(ctx, r.Share.ID)); err != nil {
		return err
	}
	return s.cleanupLocked(ctx, r)
}

// A remote publisher must acknowledge a per-share barrier before revocation
// can be reported as complete; a lost commit response must not race a later
// publication after this method returns. Local Backends share our mutex.
func (s *Store) fence(ctx context.Context, shareID string) error {
	if s.fenced[shareID] {
		return nil
	}
	if backend, ok := s.options.Backend.(interface {
		Fence(context.Context, string) error
	}); ok {
		open, done := s.whileOpen(ctx)
		defer done()
		bounded, cancel := context.WithTimeout(open, 10*time.Second)
		defer cancel()
		if err := backend.Fence(bounded, shareID); err != nil {
			return err
		}
	}
	s.fenced[shareID] = true
	return nil
}
func (s *Store) cleanupLocked(ctx context.Context, r *record) error {
	if r.ContentRemoved || r.Share.Status == "preparing" || s.isActive(r) {
		return nil
	}
	for _, run := range s.running {
		if run.shareID == r.Share.ID {
			return nil
		}
	}
	if err := s.volume(ctx); err != nil {
		return err
	}
	if !validID(r.Share.ID) {
		return ErrInvalid
	}
	if err := os.RemoveAll(filepath.Join(s.dir, r.Share.ID)); err != nil {
		return err
	}
	r.ContentRemoved = true
	return s.persist(r)
}
func (s *Store) Maintain(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	lookup, err := s.activeAccounts(ctx)
	if err != nil {
		// A failed batch lookup is not permission to keep previously accepted
		// work alive. Preserve the fail-closed behavior of per-user checks.
		for _, stream := range s.streams {
			stream.stop()
		}
		for _, run := range s.running {
			run.cancel()
		}
		return err
	}
	var all error
	for _, r := range s.records {
		if r.dirty {
			all = errors.Join(all, s.persist(r))
		}
		if r.ContentRemoved && (r.Share.Status != "revoked" || s.fenced[r.Share.ID]) {
			continue
		}
		active, err := lookup(ctx, r.Share.Sender.ID)
		if err != nil {
			all = errors.Join(all, err)
			continue
		}
		if !active && (r.Share.Status == "published" || r.Share.Status == "preparing") {
			s.revokeLocked(r, "Sender account is unavailable")
			all = errors.Join(all, s.persist(r))
		}
		if r.Share.Status == "revoked" {
			if err = s.fence(ctx, r.Share.ID); err != nil {
				all = errors.Join(all, err)
				continue
			}
		}
		if !s.isActive(r) {
			for _, stream := range s.streams {
				if stream.shareID == r.Share.ID {
					stream.stop()
				}
			}
		}
		all = errors.Join(all, s.cleanupLocked(ctx, r))
	}
	for _, stream := range s.streams {
		if err := s.authorizeUsing(stream.ctx, stream.user, lookup); err != nil {
			stream.stop()
		}
	}
	for _, run := range s.running {
		if err := s.authorizeUsing(run.ctx, run.user, lookup); err != nil {
			run.cancel()
		}
	}
	return all
}
func (s *Store) event(r *record, to, thread, kind string, message int64) {
	s.nextEvent++
	r.Events = append(r.Events, event{To: to, Notification: Notification{ID: s.nextEvent, ShareID: r.Share.ID, RecipientID: thread, Kind: kind, MessageID: message, CreatedAt: s.now()}})
}

// String is intentionally free of content paths and session credentials.
func (s *Store) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return fmt.Sprintf("shares.Store(%d shares)", len(s.records))
}

// databaseSchema is the share catalog's (sqlitedb.Migrate). Its baseline is the
// structure from before steps; a change is a new step with the Down that undoes
// it (ADR 0034).
var databaseSchema = sqlitedb.Schema{
	Name:     "the share catalog",
	Baseline: sqlitedb.Statements(`CREATE TABLE IF NOT EXISTS share_documents(id TEXT PRIMARY KEY, document BLOB NOT NULL)`),
	Steps: []sqlitedb.Step{{
		// Save progress not yet in its share's document (recordPublished).
		Up: `CREATE TABLE share_save_progress(
share_id TEXT NOT NULL REFERENCES share_documents(id) ON DELETE CASCADE,
job_id TEXT NOT NULL,
entry_id TEXT NOT NULL,
marks_saved INTEGER NOT NULL,
is_file INTEGER NOT NULL,
PRIMARY KEY(share_id, job_id, entry_id))`,
		// An older build reads documents only. Rows outlive a document write
		// only when the service stopped during a save, and that build marks
		// such a save interrupted with its saved count unconfirmed.
		Down: `DROP TABLE share_save_progress`,
	}},
}
