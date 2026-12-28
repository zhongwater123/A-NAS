package domain

import "slices"

// VenusTimelineAnswer is a film's timeline as the film page reads it
// (VideoCutTimeline, #883): the timeline as kept without what editing keeps
// with it, the candidates and blacklists. changedSlots and unfilledSlots
// name what an edit, undo or redo changed (#884): a read leaves them out.
type VenusTimelineAnswer struct {
	Revision       int         `json:"revision"`
	Duration       float64     `json:"duration"`
	Parts          []VenusPart `json:"parts"`
	Shots          []VenusShot `json:"shots"`
	CanUndo        bool        `json:"canUndo"`
	CanRedo        bool        `json:"canRedo"`
	ChangedSlots   []int       `json:"changedSlots,omitempty"`
	UnfilledSlots  []int       `json:"unfilledSlots,omitempty"`
	DroppedAnchors int         `json:"droppedAnchors,omitempty"`
}

// Answer is timeline as the film page reads it, with whether the server has
// a step to undo and one to redo, and how each shot comes in.
func (timeline VenusTimeline) Answer(canUndo, canRedo bool) VenusTimelineAnswer {
	shots := slices.Clone(timeline.Shots)
	for i, transition := range venusTransitions(timeline) {
		// What editing keeps with a shot is not VideoCutShot's.
		shots[i].Around = nil
		shots[i].Transition = transition
	}
	return VenusTimelineAnswer{Revision: timeline.Revision, Duration: timeline.Duration, Parts: timeline.Parts, Shots: shots,
		CanUndo: canUndo, CanRedo: canRedo}
}
