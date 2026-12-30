package photos

import (
	"context"
	"database/sql"
	"time"
)

// AppleTIFFID and JPEGAPP1 expose the hand-written Exif readers to their fuzz
// test; imagemeta drops Apple's ContentIdentifier (see appleContentID).
var (
	AppleTIFFID = appleTIFFID
	JPEGAPP1    = jpegAPP1
)

// SetPressureRecheck shortens how soon RunAI looks again after a pressure
// pause, for tests; the returned function restores it.
func SetPressureRecheck(d time.Duration) (restore func()) {
	previous := pressureRecheck
	pressureRecheck = d
	return func() { pressureRecheck = previous }
}

// MarkReaderLoaded records that the AI Worker holds its text reader, as after
// a description, so that work hung up for memory releases it.
func (s *Service) MarkReaderLoaded() { s.ai.markReaderLoaded() }

// ForgetWake drops the wake-up that imports and grants left for the AI runner.
func (s *Service) ForgetWake() {
	select {
	case <-s.ai.wake:
	default:
	}
}

// CheckRunning reports whether RunVectorCheck is taking searches.
func (s *Service) CheckRunning() bool { return s.checking.Load() }

// SetIndexOverfetch sets how many more objects than it needs ranking first
// asks the index for, and returns a function that restores it.
func SetIndexOverfetch(n int) func() {
	previous := indexOverfetch
	indexOverfetch = n
	return func() { indexOverfetch = previous }
}

// UseVectorIndex makes ranking read index, or the Catalog alone when it is
// nil, as Options.Vectors would.
func UseVectorIndex(s *Service, index VectorIndex) { s.vectors = index }

// VectorSyncBackoff is how long vector sync waits after failures in a row.
func VectorSyncBackoff(idle time.Duration, failures int) time.Duration {
	return vectorSyncBackoff(idle, failures)
}

// QueueWindows queues object for the window index, as its triggers do.
func (s *Service) QueueWindows(ctx context.Context, object string) error {
	_, err := s.db.ExecContext(ctx, "INSERT INTO window_outbox(object_id) VALUES (?)", object)
	return err
}

// QueueDescribe queues the card descriptions of object as the quality step
// of #556 will once it is done, for tests that stand in for it.
func (s *Service) QueueDescribe(ctx context.Context, object string) error {
	return s.withTx(ctx, func(tx *sql.Tx) error { return s.queueDescribe(ctx, tx, object) })
}

// SetMinTimelineRangeAssets sets how many assets a library has before its
// months are counted in ranges, and returns a function that restores it.
func SetMinTimelineRangeAssets(n int) func() {
	previous := minTimelineRangeAssets
	minTimelineRangeAssets = n
	return func() { minTimelineRangeAssets = previous }
}

// CountsMonthsInRanges reports whether TimelineMonths would try to count the
// library's months in ranges rather than row by row.
func (s *Service) CountsMonthsInRanges(ctx context.Context, p Principal, libraryID string) (bool, error) {
	return s.prefersTimelineMonthRanges(ctx, p, libraryID)
}

// WaitUploads waits for the imports of resumable uploads already started.
func (s *Service) WaitUploads() { s.uploadWork.Wait() }

// SetUploadState puts an upload in state, as a stop during its import
// leaves it.
func (s *Service) SetUploadState(ctx context.Context, id, state string) error {
	_, err := s.db.ExecContext(ctx, "UPDATE uploads SET state = ? WHERE id = ?", state, id)
	return err
}

// SetMaxUploadResults lowers how many finished upload results a member
// keeps, and returns a function that restores it.
func SetMaxUploadResults(n int) func() {
	previous := maxUploadResults
	maxUploadResults = n
	return func() { maxUploadResults = previous }
}

// HoldImports takes every import slot, as long imports would, and returns a
// function that frees them.
func (s *Service) HoldImports() (release func()) {
	s.imports.mu.Lock()
	s.imports.running += importSlots
	s.imports.mu.Unlock()
	return func() {
		s.imports.mu.Lock()
		s.imports.running -= importSlots
		s.imports.mu.Unlock()
		s.startImports()
	}
}

// ImportsInLine reports how many uploads wait for an import slot and how many
// hold one.
func (s *Service) ImportsInLine() (waiting, running int) {
	s.imports.mu.Lock()
	defer s.imports.mu.Unlock()
	return len(s.imports.waiting), s.imports.running
}

// SetAfterUploadImport runs f once each import returns, before its result is
// recorded, and returns a function that removes it.
func SetAfterUploadImport(f func(uploadID string)) func() {
	afterUploadImport = f
	return func() { afterUploadImport = nil }
}

// SetAfterReclaimQuery runs f for each upload reclaimAbandoned found left
// behind, before it decides, and returns a function that removes it.
func SetAfterReclaimQuery(f func(uploadID string)) func() {
	afterReclaimQuery = f
	return func() { afterReclaimQuery = nil }
}

// UseEmbedder makes searches ask embedder.
func UseEmbedder(s *Service, embedder Embedder) { s.embedder = embedder }
