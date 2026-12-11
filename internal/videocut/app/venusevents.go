package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's events (#877, docs/specs/venus.md#埋点): the page sends
// what its member did a batch at a time, VideoCut keeps them with the work
// and deletes them with it, and the CSV export reads them (csv.go).

// The bounds of a batch, as reportVideoCutEvents and VideoCutEvent have them.
const (
	MaxVenusEvents      = 100
	maxVenusEventFields = 20
	maxVenusEventText   = 500
)

// maxVenusEventsKept is how many of a member's events one work keeps. An
// open film page sends a few thousand a day, so a member who works on a film
// for weeks stays far below it; a page or script gone wrong stops here
// rather than at a full data volume. A batch beyond it is answered as kept
// and not kept, as the page cannot do anything about it.
var maxVenusEventsKept = 100_000

var (
	venusEventName  = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)
	venusEventField = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,31}$`)
)

// An export's events, as the page names them (web/src/videocut/app/track.ts):
// export.start, then export.done or export.fail. The names are otherwise not
// fixed, but which of the work's exports an export's events are, VideoCut
// adds (2026-12-02 决定 32, 33): the page cannot count them, as it counts
// only its own opening. It is counted as the CSV is written, from all the
// events kept then, never as a batch is kept: the page's batches arrive out
// of order (sent together, the newest first as the page closes, the failed
// ones again later), and a number fixed on arrival would repeat or miss.
// A start with reused: true does not count (12-11).
const (
	venusExportEvents = "export."
	venusExportStart  = "export.start"
	venusExportReused = "reused"
)

// VenusEvent is one event as the page sends it (VideoCutEvent).
type VenusEvent struct {
	Name string `json:"name"`
	At   string `json:"at"`
	// Data is the event's fields, an object when there.
	Data json.RawMessage `json:"data,omitempty"`
}

// ReportVenusEvents keeps owner's batch of events for project id, the
// sample's too. A batch whose requestKey was kept already is not kept again.
// One the contract refuses is ErrInvalid, and nothing of it is kept.
func (s *Store) ReportVenusEvents(ctx context.Context, owner, id, requestKey string, events []VenusEvent) error {
	if !printable(requestKey, MaxRequestKey) || strings.HasPrefix(requestKey, "workflow:") || strings.HasPrefix(requestKey, "workflow-analysis:") {
		return domain.ErrInvalid
	}
	kept, err := checkVenusEvents(events)
	if err != nil {
		return err
	}
	if venusImportDraftID.MatchString(id) {
		return s.reportDraftImportEvents(ctx, owner, id, requestKey, kept)
	}
	// Counted before the write, so the count does not hold the write lock;
	// the bound is a rough one, and a batch more past it does no harm.
	count, err := s.db.VenusEventCount(ctx, owner, id)
	if err != nil {
		return err
	}
	if count+len(kept) > maxVenusEventsKept {
		// Said once a member and work in a process, not each heartbeat.
		if _, said := s.eventsFull.LoadOrStore(owner+"\x00"+id, true); !said {
			s.logger.WarnContext(ctx, "a work keeps no more of a member's events", "owner", owner, "project", id, "kept", count)
		}
		return nil
	}
	received := s.now()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		if id != VenusSampleID {
			if _, _, err := tx.VenusProject(ctx, owner, id); errors.Is(err, db.ErrNotFound) {
				return domain.ErrNotFound
			} else if err != nil {
				return err
			}
		}
		return keepVenusBatch(ctx, tx, owner, id, requestKey, kept, received)
	})
}

// checkVenusEvents is events as they are kept, or ErrInvalid for a batch the
// contract refuses: 1 to 100 events, each named as VideoCutEvent says, at a
// time, with at most 20 fields of text up to 500 characters, numbers, or yes
// and no.
func checkVenusEvents(events []VenusEvent) ([]db.VenusEvent, error) {
	if len(events) == 0 || len(events) > MaxVenusEvents {
		return nil, domain.ErrInvalid
	}
	kept := make([]db.VenusEvent, 0, len(events))
	for _, event := range events {
		at, err := time.Parse(time.RFC3339Nano, event.At)
		if !venusEventName.MatchString(event.Name) || err != nil || serverVenusEvent(event.Name) {
			return nil, domain.ErrInvalid
		}
		fields := map[string]json.RawMessage{}
		if raw := bytes.TrimSpace(event.Data); len(raw) > 0 {
			// Only an object: null, a list or a single value is refused.
			if raw[0] != '{' || json.Unmarshal(raw, &fields) != nil {
				return nil, domain.ErrInvalid
			}
		}
		if len(fields) > maxVenusEventFields {
			return nil, domain.ErrInvalid
		}
		for field, value := range fields {
			if !venusEventField.MatchString(field) || !venusEventValue(value) {
				return nil, domain.ErrInvalid
			}
		}
		if isImportEvent(event.Name) && !validVenusImportFields(event.Name, fields) {
			return nil, domain.ErrInvalid
		}
		data, err := json.Marshal(fields)
		if err != nil {
			return nil, err
		}
		kept = append(kept, db.VenusEvent{Name: event.Name, At: at, Data: string(data)})
	}
	return kept, nil
}

// venusEventValue reports whether value is one VideoCutEvent's data takes:
// text of at most 500 characters, a number, or true or false. null, lists
// and objects are not.
func venusEventValue(value json.RawMessage) bool {
	value = bytes.TrimSpace(value)
	if len(value) == 0 {
		return false
	}
	switch value[0] {
	case '"':
		var text string
		return json.Unmarshal(value, &text) == nil && utf8.RuneCountInString(text) <= maxVenusEventText
	case 't', 'f':
		var yes bool
		return json.Unmarshal(value, &yes) == nil
	case 'n', '[', '{':
		return false
	default:
		var number json.Number
		return json.Unmarshal(value, &number) == nil
	}
}

const uuidV4Pattern = `[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}`

var venusImportDraftID = regexp.MustCompile(`^import:` + uuidV4Pattern + `$`)
var venusImportBatchID = regexp.MustCompile(`^` + uuidV4Pattern + `$`)

func isImportEvent(name string) bool { return name == "import.start" || name == "import.done" }

func serverVenusEvent(name string) bool {
	switch name {
	case "settings.change", "project.create", "upload.start", "upload.file", "upload.done", "upload.fail",
		"analysis.file", "analysis.done", "generate.start", "generate.done", "generate.fail":
		return true
	}
	return false
}

func validVenusImportFields(name string, fields map[string]json.RawMessage) bool {
	var id string
	if json.Unmarshal(fields["importBatch"], &id) != nil || !venusImportBatchID.MatchString(id) {
		return false
	}
	required := []string{"files"}
	if name == "import.done" {
		required = append(required, "durationMs", "footageSeconds", "failedFiles", "cancelledFiles")
	}
	if len(fields) != len(required)+1 {
		return false
	}
	for _, field := range required {
		var n float64
		if raw := fields[field]; len(raw) == 0 || raw[0] == 'n' || json.Unmarshal(raw, &n) != nil || n < 0 {
			return false
		}
	}
	return true
}

func (s *Store) reportDraftImportEvents(ctx context.Context, owner, draft, requestKey string, kept []db.VenusEvent) error {
	for _, event := range kept {
		if !isImportEvent(event.Name) {
			return domain.ErrInvalid
		}
	}
	received := s.now()
	return s.db.Update(ctx, func(tx *db.Tx) error {
		target, err := tx.VenusImportProject(ctx, owner, draft)
		if err != nil {
			return err
		}
		if target == "" {
			target = draft
			count, err := tx.VenusDraftEventCount(ctx, owner)
			if err != nil {
				return err
			}
			if count+len(kept) > 10_000 {
				return nil
			}
		} else {
			if _, _, err := tx.VenusProject(ctx, owner, target); errors.Is(err, db.ErrNotFound) {
				return domain.ErrNotFound
			} else if err != nil {
				return err
			}
			count, err := tx.VenusEventCount(ctx, owner, target)
			if err != nil {
				return err
			}
			if count+len(kept) > maxVenusEventsKept {
				return nil
			}
		}
		return keepVenusBatch(ctx, tx, owner, target, requestKey, kept, received)
	})
}

// keepVenusBatch adds a reported batch to project id once: a batch already
// kept under requestKey is not added again.
func keepVenusBatch(ctx context.Context, tx *db.Tx, owner, id, requestKey string, kept []db.VenusEvent, received time.Time) error {
	if done, err := tx.VenusEventsKept(ctx, owner, id, requestKey); err != nil || done {
		return err
	}
	for position, event := range kept {
		if err := tx.AddVenusEvent(ctx, owner, id, requestKey, position, event, received); err != nil {
			return err
		}
	}
	return nil
}
