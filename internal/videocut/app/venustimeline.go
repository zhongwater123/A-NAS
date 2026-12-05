package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// VenusTimeline is owner's project id's timeline as the film page reads it
// (#883, GET .../timeline): the one generating wrote (#852, G4) and editing
// changes (#884). ErrNotFound for a project owner does not have, also one
// deleted while read; ErrProjectState for one whose film is not made yet:
// any state before ready, and failed. The sample's is the one installed
// (#852 G7, venussample.go), every member's: ErrNotFound when none is.
func (s *Store) VenusTimeline(ctx context.Context, owner, id string) (domain.VenusTimelineAnswer, error) {
	if id == VenusSampleID {
		return s.sampleTimelineAnswer()
	}
	kept, err := s.readVenusTimeline(ctx, s.db, owner, id, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
	if err != nil {
		return domain.VenusTimelineAnswer{}, err
	}
	return kept.timeline.Answer(kept.row.Undo != "", kept.row.Redo != ""), nil
}

// venusTimelineQueryer is the database or a transaction in it.
type venusTimelineQueryer interface {
	venusQueryer
	VenusTimelineRow(ctx context.Context, id string) (db.VenusTimelineRow, error)
}

// keptTimeline is a project's timeline as read: its project, its row and
// the timeline decoded, at the row's revision.
type keptTimeline struct {
	project  *venusProject
	row      db.VenusTimelineRow
	timeline domain.VenusTimeline
}

// readVenusTimeline reads owner's project id and its timeline while it is
// in one of states. The table's revision is the timeline's (#884): the one
// in the JSON is written the same, and read as the table has it.
func (s *Store) readVenusTimeline(ctx context.Context, q venusTimelineQueryer, owner, id string, states ...domain.VenusState) (keptTimeline, error) {
	project, err := s.liveVenus(ctx, q, owner, id)
	if err != nil {
		return keptTimeline{}, err
	}
	if err := project.in(states...); err != nil {
		return keptTimeline{}, err
	}
	row, err := q.VenusTimelineRow(ctx, id)
	if errors.Is(err, db.ErrNotFound) {
		// Made ready and given its timeline in one transaction (FinishVenus):
		// none now means the project was deleted since it was read.
		if _, again := s.liveVenus(ctx, q, owner, id); again != nil {
			return keptTimeline{}, again
		}
		return keptTimeline{}, fmt.Errorf("project %s is %s with no timeline", id, project.state())
	}
	if err != nil {
		return keptTimeline{}, err
	}
	timeline, err := decodeVenusTimeline(id, row.Timeline)
	if err != nil {
		return keptTimeline{}, err
	}
	timeline.Revision = row.Revision
	return keptTimeline{project: project, row: row, timeline: timeline}, nil
}

func decodeVenusTimeline(id, kept string) (domain.VenusTimeline, error) {
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(kept), &timeline); err != nil {
		return timeline, fmt.Errorf("project %s timeline: %w", id, err)
	}
	return timeline, nil
}
