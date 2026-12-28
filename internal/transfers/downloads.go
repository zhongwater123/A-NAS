package transfers

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// maxDownloadEntries matches what one archive may select.
const maxDownloadEntries = 1000

// skippedListName lists, inside an archive, the files and folders that could
// not be read.
const skippedListName = "未能读取的文件.txt"

// stalledAfter is how long the connection of a download must have moved
// nothing before a request that resumes the download takes its place;
// that request waits for it three times as long. The connection of a
// computer that left the network looks open until a write to it times
// out, a minute later.
const stalledAfter = 3 * time.Second

// errPartial marks a successful range response that does not finish
// a contiguous download.
var errPartial = errors.New("partial range")

// CreateDownload prepares a download of entries the owner may read: one file
// as itself, a folder or several entries as one ZIP archive. The browser then
// fetches its ContentURL as an ordinary download.
func (s *Service) CreateDownload(ctx context.Context, owner accounts.User, entryIDs []string) (Transfer, error) {
	entryIDs = slices.Compact(slices.Clone(entryIDs))
	if len(entryIDs) == 0 || len(entryIDs) > maxDownloadEntries {
		return Transfer{}, ErrInvalid
	}
	first, _, err := s.files.Lookup(ctx, owner, entryIDs[0])
	if err != nil {
		return Transfer{}, err
	}
	t := Transfer{ID: s.newID(Download), Direction: Download, Kind: KindFile, Name: first.Name, TotalBytes: first.SizeBytes, State: StatePending, entries: entryIDs}
	if len(entryIDs) > 1 || first.Kind == files.EntryKindDirectory {
		// Listing the archive now checks every entry and gives its size.
		items, err := s.files.ArchiveItems(ctx, owner, entryIDs)
		if err != nil {
			return Transfer{}, err
		}
		t.Kind, t.Name, t.TotalBytes = KindArchive, archiveName(first.Name, len(entryIDs)), archiveSize(items)
	}
	if t.Location, err = s.location(ctx, owner, first.SpaceID, first.ParentID); err != nil {
		return Transfer{}, err
	}
	t.CreatedAt, t.UpdatedAt = s.now(), s.now()
	if err := s.store.save(ctx, owner.ID, t); err != nil {
		return Transfer{}, err
	}
	t.decorate()
	return t, nil
}

// ServeDownload sends a download's content and follows it. started reports
// whether the response began: before that the caller answers err as an API
// error, after it a failure must cut the connection, so that a truncated
// response is never taken for a complete one. A single file honours range
// requests, so a browser resumes it where the connection dropped.
func (s *Service) ServeDownload(w http.ResponseWriter, r *http.Request, owner accounts.User, id string) (started bool, err error) {
	if r.Method != http.MethodGet {
		return false, ErrInvalid
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	live, t, err := s.trackDownload(ctx, owner, id, rangeStart(r), func() {
		cancel()
		// A write to a connection that takes nothing more ends now.
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now())
	})
	if err != nil {
		return false, err
	}
	defer close(live.done)
	s.begin(live)
	writer := &countingWriter{
		ResponseWriter: w,
		writing: func(end int64) {
			s.mu.Lock()
			// Time spent opening the file does not make its first Write stale.
			if !live.moved {
				live.lastActivity = s.now()
				live.moved = true
			}
			live.writeEnd = end
			s.mu.Unlock()
		},
		report: func(bytes int64) { s.progress(live, bytes) },
	}
	var failure error
	if t.Kind == KindArchive {
		failure = s.serveArchive(ctx, writer, owner, live, t)
	} else {
		failure = s.serveFile(ctx, writer, r.WithContext(ctx), owner, live, t)
	}
	canceled := s.end(live)
	switch {
	case canceled:
		// Cancel already saved the transfer.
		return writer.started, ErrCanceled
	case s.superseded(live):
		// The request that takes over starts from here. Its browser may have
		// left meanwhile; the download then waits to be resumed like any other
		// that stopped part-way.
		s.settle(ctx, live, StateInterrupted, nil)
		return writer.started, ErrInterrupted
	case failure == nil:
		s.mu.Lock()
		live.transfer.TransferredBytes = live.transfer.TotalBytes
		s.mu.Unlock()
		s.settle(ctx, live, StateCompleted, nil)
		return true, nil
	case errors.Is(failure, errPartial):
		// The browser asked for part of the file; it asks for the rest later.
		s.settle(ctx, live, StateInterrupted, nil)
		return true, nil
	case writer.failed != nil || ctx.Err() != nil:
		// The browser went away. The download is over unless the browser
		// resumes it, which starts it again.
		s.settle(ctx, live, StateFailed, FailureOf(ErrInterrupted))
		return writer.started, failure
	default:
		s.settle(ctx, live, StateFailed, FailureOf(failure))
		return writer.started, failure
	}
}

// trackDownload follows a download over this request; one download goes over
// one connection at a time. A request that starts at or before the position
// the present connection has reached resumes the download or fetches it
// again, so it takes the place of that connection once it has stalled. A
// download manager asks for a later part besides the one it is receiving,
// and is refused.
func (s *Service) trackDownload(ctx context.Context, owner accounts.User, id string, start int64, cut func()) (*liveTransfer, Transfer, error) {
	deadline := time.NewTimer(3 * s.stalledAfter)
	defer deadline.Stop()
	var previous *liveTransfer
	for {
		live, t, present, err := s.claimDownload(ctx, owner, id, start, cut, previous)
		if err != nil || live != nil {
			return live, t, err
		}
		previous = present
		select {
		case <-present.done:
		case <-time.After(s.stalledAfter / 10):
		case <-deadline.C:
			return nil, Transfer{}, ErrState
		case <-ctx.Done():
			return nil, Transfer{}, ErrInterrupted
		}
	}
}

// claimDownload starts following a download, or returns the connection that
// is present, which it cuts once that has stalled. It holds the store's
// single connection from reading the download until the download is live, as
// Cancel and settle do for ending one: a download canceled while a request
// waits for its connection does not start again.
func (s *Service) claimDownload(ctx context.Context, owner accounts.User, id string, start int64, cut func(), previous *liveTransfer) (live *liveTransfer, t Transfer, present *liveTransfer, err error) {
	conn, err := s.store.db.Conn(ctx)
	if err != nil {
		return nil, Transfer{}, nil, err
	}
	defer func() { _ = conn.Close() }()
	if t, err = getTransfer(ctx, conn, owner.ID, id); err != nil {
		return nil, Transfer{}, nil, err
	}
	if t.Direction != Download {
		return nil, Transfer{}, nil, ErrNotFound
	}
	if t.State == StateCanceled {
		return nil, Transfer{}, nil, ErrState
	}
	s.mu.Lock()
	present, busy := s.live[id]
	// A blocked Write can have delivered a prefix to the browser. Once
	// the old request ends, only its actual byte count justifies a resume.
	if previous != nil && present != previous && start > previous.transfer.TransferredBytes {
		s.mu.Unlock()
		return nil, Transfer{}, nil, ErrState
	}
	if !busy {
		s.mu.Unlock()
		// Clear the old receipt before history removal or expiry can see
		// it. The single connection protects the claim while mu is free.
		if t.Kind == KindArchive || start == 0 {
			t.TransferredBytes = 0
		}
		current := t
		current.State, current.Error, current.FinishedAt = StateRunning, nil, nil
		current.Skipped, current.UpdatedAt = 0, s.now()
		if err := saveTransfer(ctx, conn, owner.ID, current); err != nil {
			return nil, Transfer{}, nil, err
		}
		live = &liveTransfer{owner: owner, transfer: current, lastActivity: s.now(), cancel: cut, done: make(chan struct{})}
		live.meter.reset(s.now(), current.TransferredBytes)
		s.mu.Lock()
		s.live[id] = live
		s.mu.Unlock()
		return live, t, nil, nil
	}
	defer s.mu.Unlock()
	limit := present.transfer.TransferredBytes
	if present.writeEnd != 0 {
		limit = present.writeEnd
	}
	if start > limit {
		return nil, Transfer{}, nil, ErrState
	}
	// Even the very first Write can stall after delivering some bytes.
	if present.moved && s.now().Sub(present.lastActivity) >= s.stalledAfter {
		present.superseded = true
		present.cancel()
	}
	return nil, Transfer{}, present, nil
}

// superseded reports a download that another request takes over.
func (s *Service) superseded(live *liveTransfer) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return live.superseded
}

// rangeStart is where the content a request asks for starts. A range that
// http.ServeContent does not serve as one part from a given byte counts as
// beyond any position.
func rangeStart(r *http.Request) int64 {
	header := r.Header.Get("Range")
	if header == "" {
		return 0
	}
	first, _, found := strings.Cut(strings.TrimPrefix(header, "bytes="), "-")
	start, err := strconv.ParseInt(strings.TrimSpace(first), 10, 64)
	if err != nil || !found || strings.Contains(header, ",") {
		return math.MaxInt64
	}
	return start
}

// prepareFile binds the confirmed prefix to what this request opened.
// A directory listing may already have refreshed the catalog. Once the file
// changes, only a validator newer than every previous version is unambiguous,
// including when a restore brings an earlier modification date back.
func (s *Service) prepareFile(ctx context.Context, live *liveTransfer, t Transfer, info os.FileInfo, ifRange string) (allowRange bool, err error) {
	mtime := formatTime(info.ModTime())
	first := t.State == StatePending || (t.Error != nil && t.Error.Code == "not_started")
	if !first && t.downloadMtime == mtime && t.TotalBytes == info.Size() {
		// HTTP dates have second precision. ServeContent checks that the
		// validator itself matches the current date.
		second := formatTime(info.ModTime().Truncate(time.Second))
		return t.priorDownloadMtime == "" || (ifRange != "" && second > t.priorDownloadMtime), nil
	}
	prior := t.priorDownloadMtime
	if !first {
		if t.downloadMtime == "" {
			// Older builds stored no validator. The current HTTP date
			// could also refer to the bytes that build sent.
			prior = mtime
		} else {
			prior = max(prior, t.downloadMtime)
		}
	}
	// A restart can happen before the first periodic progress save.
	_, saved, err := s.saveLive(ctx, live, func() bool {
		live.transfer.downloadMtime = mtime
		live.transfer.priorDownloadMtime = prior
		live.transfer.TotalBytes = info.Size()
		live.transfer.TransferredBytes = 0
		live.meter.reset(s.now(), 0)
		return true
	})
	if err != nil {
		return false, err
	}
	if !saved {
		return false, ErrCanceled
	}
	return first, nil
}

func (s *Service) serveFile(ctx context.Context, w *countingWriter, r *http.Request, owner accounts.User, live *liveTransfer, t Transfer) error {
	content, err := s.files.OpenContent(ctx, owner, t.entries[0])
	if err != nil {
		return err
	}
	defer func() { _ = content.Reader.Close() }()
	info, err := content.Reader.Stat()
	if err != nil {
		return err
	}
	modifiedAt := info.ModTime()
	ifRange := r.Header.Get("If-Range")
	allowRange, err := s.prepareFile(ctx, live, t, info, ifRange)
	if err != nil {
		return err
	}
	ambiguous := ifRange != "" && modifiedAt.Unix() == content.ModifiedAt.Unix() && !modifiedAt.Equal(content.ModifiedAt)
	if !allowRange || ambiguous {
		r = r.Clone(ctx)
		r.Header.Del("Range")
	} else {
		w.prefix = t.TransferredBytes
	}
	// An attachment needs no sniffed type; the browser saves it as it is.
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": content.Name}))
	http.ServeContent(w, r, content.Name, modifiedAt, &cancelableFile{ReadSeeker: content.Reader, ctx: ctx})
	if w.status != http.StatusOK && w.status != http.StatusPartialContent {
		return fmt.Errorf("%w: download answered %d", ErrState, w.status)
	}
	if w.failed != nil {
		return w.failed
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if w.written != w.length {
		return io.ErrUnexpectedEOF
	}
	if !w.counting || w.start+w.length != info.Size() {
		return errPartial
	}
	return nil
}

// serveArchive streams a ZIP archive of the transfer's entries, listed again
// now because they may have changed since the download was created. Files
// are stored, not compressed: most large files on a NAS are compressed
// already, and storing keeps the NAS CPU out of the way. Files that cannot
// be opened and folders that cannot be listed are named in a text file inside
// the archive.
func (s *Service) serveArchive(ctx context.Context, w *countingWriter, owner accounts.User, live *liveTransfer, t Transfer) error {
	items, err := s.files.ArchiveItems(ctx, owner, t.entries)
	if err != nil {
		return err
	}
	s.mu.Lock()
	live.transfer.TotalBytes = archiveSize(items)
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": t.Name}))
	w.WriteHeader(http.StatusOK)
	w.counting = false
	archive := zip.NewWriter(w)
	var copied int64
	var skipped []string
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		header := &zip.FileHeader{Name: item.Path, Method: zip.Store, Modified: item.ModTime}
		if item.Kind == files.EntryKindDirectory {
			header.Name += "/"
			if _, err := archive.CreateHeader(header); err != nil {
				return err
			}
			if item.Unlisted {
				skipped = append(skipped, header.Name)
			}
			continue
		}
		file, err := s.files.OpenArchiveItem(ctx, item)
		if errors.Is(err, files.ErrSourceChanged) {
			return errArchiveChanged
		}
		if err != nil {
			skipped = append(skipped, item.Path)
			continue
		}
		count, err := copyArchiveFile(ctx, archive, header, file, func(bytes int64) { s.progress(live, copied+bytes) })
		if errors.Is(err, errArchiveMetadata) {
			skipped = append(skipped, item.Path)
			continue
		}
		if err != nil {
			// The stream has begun. Do not close the ZIP and write a valid
			// central directory for a partial or inconsistent archive.
			return err
		}
		// The file may have changed between checking the open descriptor
		// and taking the baseline used for the streamed member.
		if count != item.Size || !header.Modified.Equal(item.ModTime) {
			return errArchiveChanged
		}
		copied += count
	}
	if len(skipped) > 0 {
		s.mu.Lock()
		live.transfer.Skipped = len(skipped)
		s.mu.Unlock()
		name := files.ArchiveNoteName(items, skippedListName)
		list, err := archive.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: s.now()})
		if err != nil {
			return err
		}
		if _, err := io.WriteString(list, "以下文件和文件夹（以 / 结尾）在打包时无法读取，其内容未包含在压缩包中：\r\n\r\n"+strings.Join(skipped, "\r\n")+"\r\n"); err != nil {
			return err
		}
	}
	return archive.Close()
}

// Before the member header is sent we can still skip this file safely.
var errArchiveMetadata = errors.New("cannot read archive member metadata")

var errArchiveChanged = errors.New("archive member changed while being read")

// copyArchiveFile checks the opened file, not the path or directory scan:
// replacing the path does not change the already opened file.
func copyArchiveFile(ctx context.Context, archive *zip.Writer, header *zip.FileHeader, file *os.File, report func(int64)) (int64, error) {
	defer func() { _ = file.Close() }()
	before, err := file.Stat()
	if err != nil {
		return 0, errArchiveMetadata
	}
	header.Modified = before.ModTime()
	entry, err := archive.CreateHeader(header)
	if err != nil {
		return 0, err
	}
	count, err := io.Copy(entry, &cancelableReader{reader: file, ctx: ctx, report: report})
	if err != nil {
		return count, err
	}
	after, err := file.Stat()
	if err != nil {
		return count, err
	}
	if count != before.Size() || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		return count, errArchiveChanged
	}
	return count, nil
}

func archiveName(first string, count int) string {
	if count == 1 {
		return first + ".zip"
	}
	return fmt.Sprintf("%s 等 %d 项.zip", first, count)
}

func archiveSize(items []files.ArchiveItem) int64 {
	var total int64
	for _, item := range items {
		total += item.Size
	}
	return total
}

// countingWriter follows a download response: its status, the range it
// sends and how much of it was written. An archive counts the bytes of the
// files it reads instead.
type countingWriter struct {
	http.ResponseWriter
	writing  func(int64)
	report   func(int64)
	status   int
	started  bool
	counting bool
	// start and length are the range the response sends.
	start, length, written int64
	// prefix is the contiguous file data confirmed before this request.
	prefix int64
	failed error
}

func (w *countingWriter) WriteHeader(status int) {
	if w.started {
		return
	}
	w.started, w.status = true, status
	header := w.Header()
	w.length, _ = strconv.ParseInt(header.Get("Content-Length"), 10, 64)
	switch status {
	case http.StatusOK:
		w.counting = true
		w.prefix = 0
	case http.StatusPartialContent:
		// Multipart boundaries and data beyond a gap cannot advance the
		// confirmed prefix. Keep serving the client's requested ranges.
		// Content-Range: bytes start-end/size
		if value, ok := strings.CutPrefix(header.Get("Content-Range"), "bytes "); ok {
			first, _, _ := strings.Cut(value, "-")
			var err error
			w.start, err = strconv.ParseInt(first, 10, 64)
			w.counting = err == nil && w.start <= w.prefix
		}
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *countingWriter) Write(data []byte) (int, error) {
	if !w.started {
		w.WriteHeader(http.StatusOK)
	}
	if w.counting {
		w.writing(max(w.prefix, w.start+w.written+int64(len(data))))
	} else if w.status == http.StatusPartialContent {
		// Even a disjoint or multipart response can stall. A takeover
		// may only resume from the prefix confirmed before this write.
		w.writing(w.prefix)
	}
	count, err := w.ResponseWriter.Write(data)
	w.written += int64(count)
	if w.counting {
		w.report(max(w.prefix, w.start+w.written))
	} else if w.status == http.StatusPartialContent {
		w.report(w.prefix)
	}
	if err != nil && w.failed == nil {
		w.failed = err
	}
	return count, err
}

func (w *countingWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// cancelableFile stops a download's reads once it is canceled.
type cancelableFile struct {
	io.ReadSeeker
	ctx context.Context
}

func (f *cancelableFile) Read(buffer []byte) (int, error) {
	if err := f.ctx.Err(); err != nil {
		return 0, err
	}
	return f.ReadSeeker.Read(buffer)
}

// cancelableReader reads one archive file and reports the bytes read.
type cancelableReader struct {
	reader io.Reader
	ctx    context.Context
	read   int64
	report func(int64)
}

func (r *cancelableReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	count, err := r.reader.Read(buffer)
	if count > 0 {
		r.read += int64(count)
		r.report(r.read)
	}
	return count, err
}
