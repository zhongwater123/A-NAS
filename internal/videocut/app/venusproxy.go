package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Venus's proxy queue (#935, docs/architecture/venus-preview-proxy.md, 决策
// 1, 5, 6 and 失败路径): RunVenusProxies makes the proxies waiting in
// venus_proxies one at a time, by the FFmpeg Worker's proxy operation,
// which sends a fragmented MP4 back. VideoCut writes it to
// proxies/<project>/.incoming/<asset>.frag.mp4 as it comes, counting it
// against a bound, keeps it only once the worker says it finished and sent
// all that came (the stream's io.EOF), rewrites it as a plain MP4 whose
// index comes first (flattenProxy), and puts it in its place before
// setting it ready.

// ProxyMaker makes a video's proxy (the FFmpeg Worker's proxy operation,
// #933, ffmpegworker.Proxying): it answers once the worker read how long
// source is, in seconds, with the fragmented MP4 to read, which ends in
// io.EOF only once the worker says it finished and sent all that came. An
// original it cannot read is ErrProxyUnreadable, from Proxy or the stream;
// anything else, a worker stopped or failing, is an error tried again
// (WorkerProxyMaker: a worker away waits uncounted). The stream is closed
// once read; ctx ending stops the worker.
type ProxyMaker interface {
	Proxy(ctx context.Context, source *os.File) (seconds float64, stream io.ReadCloser, err error)
}

// ErrProxyUnreadable: the worker could not read the original, its length
// either; the proxy fails as unreadable and is not tried again.
var ErrProxyUnreadable = errors.New("the video cannot be read to make its proxy")

const (
	// proxyIncomingDir holds a project's proxies while they are made and
	// rewritten; what is there when the service starts is removed.
	proxyIncomingDir = ".incoming"
	// proxyPoll bounds how long RunVenusProxies sleeps with nothing due.
	proxyPoll = time.Minute
	// proxyRetry is how long a proxy the worker failed waits, times the
	// failures so far: 1 minute, then 2 (失败路径, Worker 出故障).
	proxyRetry = time.Minute
	// proxyTries is the failure that fails the proxy as worker_failed.
	proxyTries = 3
	// proxyRecheck is how long a proxy whose original is in the trash, or
	// that found no room, waits before it is tried again.
	proxyRecheck = 10 * time.Minute
	// maxProxySeconds is the longest original a proxy is made of: a day.
	// The length is the worker's reading of a member's file, which a broken
	// or crafted one can make anything; past a day, or not a number, it is
	// unreadable rather than a bound that never fits, or overflows.
	maxProxySeconds = 24 * 60 * 60
)

// proxyLimit is the most bytes a proxy of an original seconds long, at most
// maxProxySeconds, may come to (决策 5, 输出上限): 4 Mbit/s for its length
// and one more 8 Mbit buffer, half as much again for the fragments and the
// estimate, and 1 MiB for the index.
func proxyLimit(seconds float64) int64 {
	return int64((seconds*4e6/8+8e6/8)*1.5) + 1<<20
}

// errProxyTooLarge: the worker sent more than proxyLimit.
var errProxyTooLarge = errors.New("the proxy is larger than its bound")

// wakeProxies tells RunVenusProxies a proxy may be due.
func (s *Store) wakeProxies() {
	select {
	case s.proxyWake <- struct{}{}:
	default:
	}
}

// tidyProxies, as the service starts and before RunVenusProxies, removes
// the proxies of projects no longer there, as one deleted while it stopped
// (启动时对账), and what the proxies being made when it stopped left in
// .incoming: those still wait in venus_proxies and are made again from the
// start. So go frames a stop left half written (#963 review).
func (s *Store) tidyProxies(ctx context.Context) error {
	entries, err := os.ReadDir(filepath.Join(s.root, proxiesDir))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	ids, err := s.db.VenusProjectIDs(ctx)
	if err != nil {
		return err
	}
	there := make(map[string]bool, len(ids))
	for _, id := range ids {
		there[id] = true
	}
	for _, entry := range entries {
		gone := proxyDir(s.root, entry.Name())
		if there[entry.Name()] {
			if !entry.IsDir() {
				continue
			}
			removePartFrames(filepath.Join(gone, framesDir))
			gone = filepath.Join(gone, proxyIncomingDir)
		}
		if err := os.RemoveAll(gone); err != nil {
			return err
		}
	}
	return nil
}

// removePartFrames removes the frames dir holds half written, by keepFrame.
func removePartFrames(dir string) {
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if atomicfile.IsTemporary(entry.Name()) {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

// RunVenusProxies makes the proxies due, one at a time for the whole store,
// never one a project (backgroundPlace says why), until ctx ends.
func (s *Store) RunVenusProxies(ctx context.Context) {
	for ctx.Err() == nil {
		found, hold, err := s.proxyOnce(ctx)
		if found && err == nil && hold == 0 {
			continue
		}
		wait, wake := proxyPoll, s.proxyWake
		switch {
		case err != nil && ctx.Err() == nil:
			s.logger.ErrorContext(ctx, "a Venus proxy could not be taken or settled", "error", err)
		case hold > 0:
			// The FFmpeg Worker or Photos is not there for any proxy: the
			// queue waits for it as a whole rather than asking it, and
			// logging, for each proxy due in turn, and a video added or an
			// export ending meanwhile does not bring it back sooner.
			wait, wake = hold, nil
		case s.place.busy():
			// An export holds the place, or waits for it: its end wakes the
			// queue, and a proxy due meanwhile waits for that rather than
			// asking the database every second.
		default:
			if due, err := s.db.NextVenusProxyDue(ctx); err == nil {
				wait = min(wait, max(due.Sub(s.now()), time.Second))
			}
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-wake:
		case <-timer.C:
		}
		timer.Stop()
	}
}

// proxyOnce makes the proxy due, if one is, and says whether there was
// one, and how long the whole queue holds after it (0 when it goes on); an
// error is one taking or settling it, tried again after a while.
func (s *Store) proxyOnce(ctx context.Context) (found bool, hold time.Duration, err error) {
	proxy, grantID, err := s.db.NextVenusProxy(ctx, s.now())
	if errors.Is(err, db.ErrNotFound) {
		return false, 0, nil
	}
	if err != nil {
		return false, 0, err
	}
	// The background place, which an export takes from it (决策 3): while
	// an export holds or waits for it, nothing is made, and the export
	// ending wakes the queue.
	making, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	if !s.place.takeForProxy(proxy.ProjectID, cancel) {
		return false, 0, nil
	}
	defer s.place.release()
	if err := s.db.StartVenusProxy(ctx, proxy.ProjectID, proxy.AssetID); err != nil {
		return true, 0, err
	}
	started := s.now()
	log := s.logger.With("project", proxy.ProjectID, "asset", proxy.AssetID)
	log.InfoContext(ctx, "a Venus proxy is being made")
	seconds, err := s.makeProxy(making, proxy, grantID)
	settle := context.WithoutCancel(ctx)
	switch cause := context.Cause(making); {
	case ctx.Err() != nil:
		// The store stops: it waits, and is made again when it starts.
		return true, 0, ctx.Err()
	case errors.Is(cause, errYieldedToExport):
		// Made first once the export ends, the try not counted.
		log.InfoContext(ctx, "a Venus proxy gave its turn to an export", "took", s.now().Sub(started).Round(time.Millisecond).String())
		if _, err := s.db.YieldVenusProxy(settle, proxy.ProjectID, proxy.AssetID, s.now()); err != nil {
			return true, 0, err
		}
		return true, 0, nil
	case errors.Is(cause, errProxyProjectGone):
		log.InfoContext(ctx, "a Venus proxy's project was deleted while it was made")
		s.removeProxies(proxy.ProjectID)
		return true, 0, nil
	}
	hold, err = s.settleProxy(settle, proxy, seconds, s.now().Sub(started), err)
	return true, hold, err
}

// settleProxy keeps what making proxy came to, after took, from an
// original seconds long (0 when the worker did not say), and says how long
// the whole queue holds: the worker or Photos not being there is not this
// proxy's alone.
func (s *Store) settleProxy(ctx context.Context, proxy db.VenusProxyRow, seconds float64, took time.Duration, cause error) (time.Duration, error) {
	project, asset := proxy.ProjectID, proxy.AssetID
	log := s.logger.With("project", project, "asset", asset, "seconds", seconds, "took", took.Round(time.Millisecond).String())
	if cause == nil {
		speed := 0.0
		if took > 0 {
			speed = seconds / took.Seconds()
		}
		log.InfoContext(ctx, "a Venus proxy is made", "speed", speed)
		return 0, nil
	}
	// It fails for reason, or waits wait, the try counted or not.
	reason, wait, counted, hold := "", proxyRecheck, false, time.Duration(0)
	switch failure := proxyFailure(cause); {
	case errors.Is(cause, domain.ErrGrantRevoked):
		// Deleting the project revokes its grant, and its row goes with it;
		// a Catalog restored without the grant keeps the project, and its
		// proxy waits rather than asking again and again.
		log.InfoContext(ctx, "a Venus proxy's project lost its grant", "error", cause)
	case errors.Is(cause, errProxyTrashed):
		log.InfoContext(ctx, "a Venus proxy waits for its video to leave the trash")
	case noSpace(cause), errors.Is(cause, errProxyNoRoom):
		log.WarnContext(ctx, "a Venus proxy found no room on the VideoCut store", "error", cause)
	case errors.Is(cause, errProxyStore):
		// VideoCut's own disk, not the worker: it waits for it, uncounted.
		log.WarnContext(ctx, "a Venus proxy waits for the VideoCut store to keep it", "error", cause)
	case errors.Is(cause, domain.ErrOriginalUnavailable):
		// This video's alone, as while its member has no session: it waits,
		// and the queue goes on.
		wait = proxyRetry
		log.InfoContext(ctx, "a Venus proxy waits for its original on the NAS", "error", cause)
	case errors.Is(cause, domain.ErrPhotosUnavailable):
		wait, hold = proxyRetry, proxyRetry
		log.WarnContext(ctx, "a Venus proxy's video could not be reached", "error", cause)
	case errors.Is(cause, errProxyWorkerAway):
		wait, hold = proxyRetry, proxyRetry
		log.WarnContext(ctx, "a Venus proxy waits for the FFmpeg Worker", "error", cause)
	case failure != "":
		reason = failure
		log.WarnContext(ctx, "a Venus proxy failed", "reason", reason, "error", cause)
	case proxy.Tries+1 >= proxyTries:
		reason = db.ProxyWorkerFailed
		log.WarnContext(ctx, "a Venus proxy failed", "reason", reason, "tries", proxy.Tries+1, "error", cause)
	default:
		wait, counted = time.Duration(proxy.Tries+1)*proxyRetry, true
		log.InfoContext(ctx, "a Venus proxy is tried again", "tries", proxy.Tries+1, "error", cause)
	}
	var (
		kept bool
		err  error
	)
	if reason != "" {
		kept, err = s.db.FailVenusProxy(ctx, project, asset, reason)
	} else {
		kept, err = s.db.DeferVenusProxy(ctx, project, asset, s.now().Add(wait), counted)
	}
	if err != nil {
		return hold, fmt.Errorf("settling project %s's proxy of %s (%v): %w", project, asset, cause, err)
	}
	if !kept {
		// Its project was deleted while it was made, before the place was
		// taken (removeProxies cancels only the proxy holding it): what the
		// try left in its directory goes too.
		log.InfoContext(ctx, "a Venus proxy's project was deleted while it was made")
		s.removeProxies(project)
	}
	return hold, nil
}

// proxyFailure is the reason a proxy that stopped with err fails as at
// once, "" when it may be tried again.
func proxyFailure(err error) string {
	switch {
	case errors.Is(err, errProxySourceGone):
		return db.ProxySourceGone
	case errors.Is(err, ErrProxyUnreadable), errors.Is(err, errProxyTooLarge), errors.Is(err, errProxyFlatten):
		return db.ProxyUnreadable
	}
	return ""
}

var (
	// errProxySourceGone: the original is gone from the library for good,
	// or is not the content the project was given.
	errProxySourceGone = errors.New("the video is no longer in the photo library")
	// errProxyTrashed: the original is in the trash, for now.
	errProxyTrashed = errors.New("the video is in the trash")
	// errProxyNoRoom: the proxy, at its most, would eat into the room the
	// data volume keeps.
	errProxyNoRoom = errors.New("no room for the proxy")
	// errProxyStore: VideoCut's own disk could not keep the proxy (a
	// directory, a file, a write, a rename, the database); not the
	// worker's failure, so the proxy waits rather than counts a try.
	errProxyStore = errors.New("the VideoCut store could not keep the proxy")
)

// storeError is err, VideoCut's own disk failing, as errProxyStore; nil
// stays nil.
func storeError(err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%w: %w", errProxyStore, err)
}

// makeProxy makes proxy, reaching its video by grantID, and puts it in its
// place, ready: it answers how long the original is, as the worker said.
func (s *Store) makeProxy(ctx context.Context, proxy db.VenusProxyRow, grantID string) (float64, error) {
	if s.proxyMaker == nil {
		return 0, errors.New("no FFmpeg Worker makes proxies")
	}
	source, err := s.openProxySource(ctx, proxy, grantID)
	if err != nil {
		return 0, err
	}
	defer func() { _ = source.Close() }()
	dir := proxyDir(s.root, proxy.ProjectID)
	if err := os.MkdirAll(filepath.Join(dir, proxyIncomingDir), 0o700); err != nil {
		return 0, storeError(err)
	}
	// The video's id is the library's: the roots keep the names made of it
	// inside the project's directory whatever it is.
	project, err := os.OpenRoot(dir)
	if err != nil {
		return 0, storeError(err)
	}
	defer func() { _ = project.Close() }()
	incoming, err := project.OpenRoot(proxyIncomingDir)
	if err != nil {
		return 0, storeError(err)
	}
	defer func() { _ = incoming.Close() }()
	fragmented, plain := proxy.AssetID+".frag.mp4", proxyName(proxy.AssetID)
	// Left from a try cut short without the service restarting, and what
	// this one leaves however it ends; the plain one is gone once placed.
	_ = incoming.Remove(fragmented)
	_ = incoming.Remove(plain)
	defer func() { _ = incoming.Remove(fragmented) }()
	defer func() { _ = incoming.Remove(plain) }()
	seconds, err := s.receiveProxy(ctx, incoming, fragmented, source)
	if err != nil {
		return seconds, err
	}
	if err := flattenProxyIn(incoming, fragmented, plain); err != nil {
		return seconds, err
	}
	return seconds, s.placeProxy(ctx, proxy, project, filepath.Join(proxyIncomingDir, plain), dir)
}

// openProxySource opens proxy's original by grantID. One the library no
// longer has is in the trash for now, or gone for good, as its lookup says.
func (s *Store) openProxySource(ctx context.Context, proxy db.VenusProxyRow, grantID string) (*os.File, error) {
	file, opened, err := s.grants.Open(ctx, grantID, proxy.AssetID)
	if assetGone(err) {
		trashed, err := s.assetTrashed(ctx, grantID, proxy.AssetID)
		if err != nil {
			return nil, domain.GrantError(err)
		}
		if trashed {
			return nil, errProxyTrashed
		}
		return nil, errProxySourceGone
	}
	if err != nil {
		return nil, domain.GrantError(err)
	}
	if proxy.ObjectID != "" && opened != proxy.ObjectID {
		_ = file.Close()
		return nil, errProxySourceGone
	}
	return file, nil
}

// receiveProxy writes the fragmented MP4 the worker makes of source into
// name in root, created afresh, and answers how long source is. It is
// whole once the stream ends without an error.
func (s *Store) receiveProxy(ctx context.Context, root *os.Root, name string, source *os.File) (float64, error) {
	seconds, stream, err := s.proxyMaker.Proxy(ctx, source)
	if err != nil {
		return 0, err
	}
	defer func() { _ = stream.Close() }()
	// NaN and the infinities are no length either.
	if !(seconds > 0 && seconds <= maxProxySeconds) {
		return 0, fmt.Errorf("%w: the worker read a length of %v seconds", ErrProxyUnreadable, seconds)
	}
	// The fragments and the plain MP4 made of them are both kept a while.
	limit := proxyLimit(seconds)
	if ok, err := s.admits(root.Name(), 2*limit); err != nil {
		return seconds, storeError(err)
	} else if !ok {
		return seconds, errProxyNoRoom
	}
	out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return seconds, storeError(err)
	}
	defer func() { _ = out.Close() }()
	// One byte past the bound tells a proxy too large; a write that fails
	// is the store's, a read the worker's.
	written := &writeErr{w: out}
	received, err := io.Copy(written, io.LimitReader(stream, limit+1))
	if written.err != nil {
		return seconds, storeError(written.err)
	}
	if err != nil {
		return seconds, err
	}
	if received > limit {
		return seconds, errProxyTooLarge
	}
	if received == 0 {
		return seconds, fmt.Errorf("%w: the worker sent nothing", ErrProxyUnreadable)
	}
	return seconds, storeError(out.Close())
}

// flattenProxyIn rewrites the fragmented MP4 from in root as the plain MP4
// to, synced. What cannot be rewritten is errProxyFlatten; anything else is
// the store's.
func flattenProxyIn(root *os.Root, from, to string) error {
	in, err := root.Open(from)
	if err != nil {
		return storeError(err)
	}
	defer func() { _ = in.Close() }()
	out, err := root.OpenFile(to, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return storeError(err)
	}
	if err := flattenProxy(in, out); err != nil {
		_ = out.Close()
		if errors.Is(err, errProxyFlatten) {
			return err
		}
		return storeError(err)
	}
	return storeError(errors.Join(out.Sync(), out.Close()))
}

// placeProxy moves the proxy made, name in project's root, to its place in
// it, dir, and sets it ready; a project deleted meanwhile loses it.
func (s *Store) placeProxy(ctx context.Context, proxy db.VenusProxyRow, project *os.Root, name, dir string) error {
	if err := project.Rename(name, proxyName(proxy.AssetID)); err != nil {
		return storeError(err)
	}
	if err := atomicfile.SyncDir(dir); err != nil {
		return storeError(err)
	}
	finished, err := s.db.FinishVenusProxy(ctx, proxy.ProjectID, proxy.AssetID)
	if err != nil {
		return storeError(err)
	}
	if !finished {
		// Deleted meanwhile: what was made of it goes too.
		s.removeProxies(proxy.ProjectID)
	}
	return nil
}
