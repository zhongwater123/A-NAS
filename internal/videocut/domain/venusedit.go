package domain

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// Editing a Venus film's timeline on the cut page (#884; docs/specs/
// venus-cut.md M6-3, M7-1–M7-4; PRD 3.1): pure functions, so that every rule
// of an edit is tested without a database. A slot keeps its candidates and
// its blacklist (the beats deleted from it); a shot the member changed is an
// anchor. Reordering moves shots, candidates, blacklists and anchors with the
// content.

// Errors of an edit, an undo or a redo.
var (
	// ErrTimelineConflict: the timeline moved on since the revision the
	// edit was made on, as when another tab changed it (409).
	ErrTimelineConflict = errors.New("the timeline changed since")
	// ErrNothingToUndo: there is no edit to undo (409).
	ErrNothingToUndo = errors.New("nothing to undo")
	// ErrNothingToRedo: there is no undone edit to redo (409).
	ErrNothingToRedo = errors.New("nothing to redo")
	// ErrEditRefused: the rules do not allow the edit (422); a
	// *VenusRefusal says why, in the words the page shows.
	ErrEditRefused = errors.New("the edit is not allowed")
)

// VenusRefusal is an edit the rules refuse, with the reason the page shows.
type VenusRefusal struct{ Reason string }

func (r *VenusRefusal) Error() string { return "edit refused: " + r.Reason }
func (r *VenusRefusal) Unwrap() error { return ErrEditRefused }

func refuse(reason string) error { return &VenusRefusal{Reason: reason} }

// What a refused edit says (docs/specs/venus-cut.md, M7).
const (
	VenusNoCandidate   = "没有候选可补，试试搜索或添加素材"
	VenusBeatInFilm    = "这段素材已经在成片里了"
	VenusBeatBlocked   = "这段素材已从这个镜头删除过"
	VenusBeatUnknown   = "找不到这段素材"
	VenusAssetUnusable = "这段素材还不能放进镜头"
	VenusSourceShort   = "源素材比镜头短，已放慢，不能调整入点"
)

// The kinds of an edit (VideoCutEdit).
const (
	VenusReplace      = "replace"
	VenusRemove       = "remove"
	VenusSetInPoint   = "set_in_point"
	VenusReorderParts = "reorder_parts"
	VenusPlace        = "place"
	VenusMoveShot     = "move_shot"
)

// VenusEdit is one edit of the timeline (VideoCutEdit). From is set_in_point's
// seconds into the video and reorder_parts' part, To reorder_parts' other part
// and the slot move_shot moves Slot's shot to.
type VenusEdit struct {
	Kind    string   `json:"kind"`
	Slot    int      `json:"slot,omitempty"`
	Beat    string   `json:"beat,omitempty"`
	At      *float64 `json:"at,omitempty"`
	From    *float64 `json:"from,omitempty"`
	To      int      `json:"to,omitempty"`
	AssetID string   `json:"assetId,omitempty"`
}

// VenusSource is a beat a slot may take that is not one of its candidates:
// a search's hit (replace with at) or a video put in (place). Center is the
// second of its video the shot is taken around, Seen the beat's key frame,
// which takes its place in a film centred on what the model saw
// (VenusTimeline.Centre).
type VenusSource struct {
	Beat           string
	AssetID        string
	SourceDuration float64
	Center         float64
	Seen           float64
	Fitted         bool
	TakenAt        *time.Time
}

// VenusSources finds what an edit names that the timeline does not hold:
// Beat a beat of the project's catalog, Asset one of its analysed videos,
// taken from its middle. Either may be nil, finding nothing.
type VenusSources struct {
	Beat  func(beat string) (VenusSource, bool)
	Asset func(assetID string) (VenusSource, bool)
}

// VenusEdited is a timeline after an edit, with the slots it changed and,
// after reorder_parts, those filled without a new beat.
type VenusEdited struct {
	Timeline       VenusTimeline
	Changed        []int
	Unfilled       []int
	DroppedAnchors int
}

// VenusMaxCandidates is how many candidates a slot shows (M7-1).
const VenusMaxCandidates = 6

// normalized is timeline with one candidate list and one blacklist a slot,
// as editing reads them.
func (timeline VenusTimeline) normalized() VenusTimeline {
	n := len(timeline.Shots)
	cands := make([][]VenusShot, n)
	blocked := make([][]string, n)
	for i := range n {
		if i < len(timeline.Candidates) {
			cands[i] = slices.Clone(timeline.Candidates[i])
		}
		if i < len(timeline.Blocked) {
			blocked[i] = slices.Clone(timeline.Blocked[i])
		}
		if cands[i] == nil {
			cands[i] = []VenusShot{}
		}
		if blocked[i] == nil {
			blocked[i] = []string{}
		}
	}
	timeline.Refinement = maps.Clone(timeline.Refinement)
	timeline.Shots = slices.Clone(timeline.Shots)
	timeline.Parts = slices.Clone(timeline.Parts)
	timeline.Candidates, timeline.Blocked = cands, blocked
	return timeline
}

// inFilm are the beats the film's shots play.
func inFilm(shots []VenusShot) map[string]bool {
	beats := make(map[string]bool, len(shots))
	for _, shot := range shots {
		beats[shot.Beat] = true
	}
	return beats
}

func sortCandidates(shots []VenusShot) {
	slices.SortStableFunc(shots, func(a, b VenusShot) int {
		switch {
		case a.Fitted == b.Fitted:
			return 0
		case b.Fitted:
			return -1
		}
		return 1
	})
}

// Candidate keys are beats, but an offered window may be a different
// moment of a beat already used. Check against the current revision after
// fitting it to the requested slot, including for older saved timelines.
func (t *VenusTimeline) offered(i int) []VenusShot {
	out := []VenusShot{}
	for _, c := range t.Candidates[i] {
		c, free := clearInto(t.Shots[i], c, t.Shots)
		if !slices.Contains(t.Blocked[i], c.Beat) && free {
			out = append(out, c)
		}
	}
	if t.Centre != VenusCentreSeen {
		sortCandidates(out)
	}
	return out
}

// VenusCandidates are slot's candidates as the page shows them, at most six
// (listVideoCutCandidates); ErrNotFound for a slot the film does not have.
func (timeline VenusTimeline) VenusCandidates(slot int) ([]VenusShot, error) {
	return timeline.candidates(slot, false)
}

func (timeline VenusTimeline) candidates(slot int, distinctAssets bool) ([]VenusShot, error) {
	t := timeline.normalized()
	if slot < 1 || slot > len(t.Shots) {
		return nil, ErrNotFound
	}
	if distinctAssets {
		return t.rankedPool(slot, t.RefinementPool(slot)), nil
	}
	list := t.offered(slot - 1)
	list = list[:min(len(list), VenusMaxCandidates)]
	return list, nil
}

func (t *VenusTimeline) rankedPool(slot int, list []VenusShot) []VenusShot {
	order := t.Refinement[slot]
	used := map[string]bool{}
	for _, shot := range t.Shots {
		used[shot.AssetID] = true
	}
	rank := func(c VenusShot) int {
		if i := slices.Index(order, c.Beat); i >= 0 {
			return i
		}
		r := len(order)
		if t.adjacent(slot, c.AssetID) {
			r += 4
		}
		if c.Speed < 1 {
			r += 2
		}
		if used[c.AssetID] {
			r++
		}
		return r
	}
	good := t.goodFirst()
	slices.SortStableFunc(list, func(a, b VenusShot) int {
		if d := good(a.Beat) - good(b.Beat); d != 0 {
			return d
		}
		if d := rank(a) - rank(b); d != 0 || len(order) > 0 {
			return d
		}
		return cmp.Compare(b.SourceDuration, a.SourceDuration)
	})
	return list[:min(len(list), VenusMaxCandidates)]
}

// VenusCandidate is a candidate as the page reads it (VideoCutCandidate).
type VenusCandidate struct {
	Beat     string     `json:"beat"`
	AssetID  string     `json:"assetId"`
	From     float64    `json:"from"`
	To       float64    `json:"to"`
	Duration float64    `json:"duration"`
	Fitted   bool       `json:"fitted"`
	TakenAt  *time.Time `json:"takenAt,omitempty"`
	// At is a search's hit: seconds into the video of the frame found, which
	// From and To are around (M8-2); none for a slot's candidates.
	At *float64 `json:"at,omitempty"`
}

// VenusCandidatesAnswer are a slot's candidates (VideoCutCandidates).
type VenusCandidatesAnswer struct {
	Slot  int              `json:"slot"`
	Items []VenusCandidate `json:"items"`
}

// CandidatesAnswer is slot's candidates as listVideoCutCandidates answers.
func (timeline VenusTimeline) CandidatesAnswer(slot int, distinctAssets bool) (VenusCandidatesAnswer, error) {
	list, err := timeline.candidates(slot, distinctAssets)
	if err != nil {
		return VenusCandidatesAnswer{}, err
	}
	return candidatesAnswer(slot, list), nil
}

// RefinementAnswer ranks only the grant-checked pool supplied by the caller.
func (t *VenusTimeline) RefinementAnswer(slot int, pool []VenusShot) VenusCandidatesAnswer {
	return candidatesAnswer(slot, t.rankedPool(slot, pool))
}

func candidatesAnswer(slot int, list []VenusShot) VenusCandidatesAnswer {
	answer := VenusCandidatesAnswer{Slot: slot, Items: make([]VenusCandidate, 0, len(list))}
	for _, c := range list {
		answer.Items = append(answer.Items, VenusCandidate{Beat: c.Beat, AssetID: c.AssetID, From: c.From, To: c.To,
			Duration: venusRound3(c.To - c.From), Fitted: c.Fitted, TakenAt: c.TakenAt})
	}
	return answer
}

// SourcesOf finds beats and videos in what generating read (in's aspect,
// cards, catalog and videos): a beat of a card of the catalog, taken around
// its middle, with its key frame; a video, from its middle, as the beat of
// its cards there or nearest it (M7-4, PRD 3.1). A video of no known length gives none.
func SourcesOf(in VenusFillInput) VenusSources {
	source := func(card string, n int) (VenusSource, bool) {
		c, ok := in.Cards[card]
		video := in.Videos[c.Video]
		if !ok || n < 1 || n > len(c.Times) || video.Duration <= 0 {
			return VenusSource{}, false
		}
		start, end := venusBeatSpan(c, n)
		return VenusSource{Beat: BeatID(card, n), AssetID: c.Video, SourceDuration: video.Duration, Center: (start + end) / 2, Seen: c.Times[n-1],
			Fitted: in.fitted(c.Video), TakenAt: video.TakenAt}, true
	}
	return VenusSources{
		Beat: func(beat string) (VenusSource, bool) {
			card, n, ok := SplitBeat(beat)
			if !ok {
				return VenusSource{}, false
			}
			return source(card, n)
		},
		Asset: func(assetID string) (VenusSource, bool) {
			video, ok := in.Videos[assetID]
			if !ok || video.Duration <= 0 {
				return VenusSource{}, false
			}
			middle := video.Duration / 2
			best, bestCard, bestN := math.Inf(1), "", 0
			for _, id := range in.Catalog {
				c, ok := in.Cards[id]
				if !ok || c.Video != assetID {
					continue
				}
				for n := 1; n <= len(c.Times); n++ {
					start, end := venusBeatSpan(c, n)
					off := 0.0
					if middle < start {
						off = start - middle
					} else if middle > end {
						off = middle - end
					}
					if off < best {
						best, bestCard, bestN = off, id, n
					}
				}
			}
			if bestCard == "" {
				return VenusSource{}, false
			}
			found, ok := source(bestCard, bestN)
			found.Center = middle
			return found, ok
		},
	}
}

// venusBeatSpan is beat n's span in its video: from its key frame to the
// next, the first from the card's start, the last to its end (venusClips).
func venusBeatSpan(c videocutcompute.CatalogCard, n int) (start, end float64) {
	k := n - 1
	start, end = c.Start, c.End
	if k > 0 {
		start = c.Times[k]
	}
	if k+1 < len(c.Times) {
		end = c.Times[k+1]
	}
	return start, end
}

// into is content put in the slot of at: its slot, part, times and bars;
// its window kept when it lasts the slot at its speed (a beat replaced and
// put back keeps its in-point), else taken again around the moment it is
// taken around, or its middle for a film without one.
func into(at, content VenusShot) VenusShot {
	shot := content
	shot.Slot, shot.Part, shot.Start, shot.End, shot.Bars = at.Slot, at.Part, at.Start, at.End, at.Bars
	length := at.End - at.Start
	if content.Speed > 0 && content.To > content.From && math.Abs((content.To-content.From)/content.Speed-length) <= 0.01 {
		return shot
	}
	center := (content.From + content.To) / 2
	if content.Around != nil {
		center = *content.Around
	}
	shot.From, shot.To, shot.Speed = venusTake(content.SourceDuration, center, length)
	return shot
}

// centred is source taken around the moment its film's shots are.
func (t *VenusTimeline) centred(source VenusSource) VenusSource {
	if t.Centre == VenusCentreSeen {
		source.Center = source.Seen
	}
	return source
}

// chose notes the window the member put shot at, moved from second was: it
// is then the one to take again, rather than the moment the model saw.
func (t *VenusTimeline) chose(shot *VenusShot, was float64) {
	if t.Centre == VenusCentreSeen && math.Abs(shot.From-was) > 0.0015 {
		shot.Around = new(venusRound3((shot.From + shot.To) / 2))
	}
}

// fromSource is a shot of source in the slot of at, taken around its center.
func (t *VenusTimeline) fromSource(at VenusShot, source VenusSource) VenusShot {
	shot := at
	shot.Around = nil
	if t.Centre == VenusCentreSeen {
		source.Center = venusRound3(source.Center)
		shot.Around = &source.Center
	}
	shot.Beat, shot.AssetID, shot.SourceDuration, shot.Fitted, shot.TakenAt = source.Beat, source.AssetID, source.SourceDuration, source.Fitted, source.TakenAt
	shot.From, shot.To, shot.Speed = venusTake(source.SourceDuration, source.Center, at.End-at.Start)
	return shot
}

// clearOfOthers is content for slot i moved clear of the footage the film's
// other shots play, where it can be and still play the moment it is taken
// around; as it is in a film of before.
func (t *VenusTimeline) clearOfOthers(i int, content VenusShot) VenusShot {
	if content.Around != nil {
		content, _ = seenWindow(content, slices.Delete(slices.Clone(t.Shots), i, i+1))
	}
	return content
}

// asCandidate is a shot taken out of its slot, as the slot's candidate.
func asCandidate(shot VenusShot) VenusShot {
	shot.Anchor = false
	return shot
}

func withoutBeat(candidates []VenusShot, beat string) []VenusShot {
	return slices.DeleteFunc(slices.Clone(candidates), func(c VenusShot) bool { return c.Beat == beat })
}

// Edit applies edit to the timeline as it is (revision and all), giving the
// next revision. sources finds what the timeline does not hold.
func (timeline VenusTimeline) Edit(edit VenusEdit, sources VenusSources) (VenusEdited, error) {
	t := timeline.normalized()
	var answer VenusEdited
	var err error
	switch edit.Kind {
	case VenusReplace:
		answer.Changed, err = t.replace(edit, sources)
	case VenusRemove:
		answer.Changed, err = t.remove(edit)
	case VenusSetInPoint:
		answer.Changed, err = t.setInPoint(edit)
	case VenusPlace:
		answer.Changed, err = t.place(edit, sources)
	case VenusReorderParts:
		answer, err = t.reorder(edit)
	case VenusMoveShot:
		answer.Changed, err = t.moveShot(edit)
	default:
		err = fmt.Errorf("%w: edit kind %q", ErrInvalid, edit.Kind)
	}
	if err != nil {
		return VenusEdited{}, err
	}
	if edit.Kind != VenusSetInPoint && edit.Kind != VenusMoveShot {
		for _, slot := range answer.Changed {
			delete(t.Refinement, slot)
		}
	}
	t.Revision = timeline.Revision + 1
	answer.Timeline = t
	return answer, nil
}

func (t *VenusTimeline) slotIndex(slot int) (int, error) {
	if slot < 1 || slot > len(t.Shots) {
		return 0, fmt.Errorf("%w: slot %d of %d", ErrInvalid, slot, len(t.Shots))
	}
	return slot - 1, nil
}

// put makes content slot i's shot, an anchor, the shot it takes out leading
// the slot's candidates (M7-1, M7-4).
func (t *VenusTimeline) put(i int, content VenusShot) {
	old := t.Shots[i]
	content.Anchor = true
	rest := slices.DeleteFunc(t.Candidates[i], func(c VenusShot) bool { return c.Beat == old.Beat || c.Beat == content.Beat })
	t.Candidates[i] = append([]VenusShot{asCandidate(old)}, rest...)
	t.Shots[i] = content
}

// replace puts a candidate, or a search's hit, in the slot (M7-1, M8-2).
func (t *VenusTimeline) replace(edit VenusEdit, sources VenusSources) ([]int, error) {
	i, err := t.slotIndex(edit.Slot)
	if err != nil {
		return nil, err
	}
	if edit.Beat == "" {
		return nil, fmt.Errorf("%w: replace without a beat", ErrInvalid)
	}
	choices := t.Candidates[i]
	matches := func(c VenusShot) bool { return c.Beat == edit.Beat }
	k := slices.IndexFunc(choices, matches)
	if k < 0 && edit.From != nil && edit.At == nil {
		// Resolve an explicitly offered neighbour even on older films that
		// no longer have planning data. The store rechecks the live grant.
		choices = t.RefinementPool(edit.Slot)
		k = slices.IndexFunc(choices, matches)
	}
	if edit.From == nil && (k < 0 || edit.At != nil) && inFilm(t.Shots)[edit.Beat] {
		return nil, refuse(VenusBeatInFilm)
	}
	if slices.Contains(t.Blocked[i], edit.Beat) {
		return nil, refuse(VenusBeatBlocked)
	}
	var content VenusShot
	switch {
	case k >= 0 && edit.At == nil:
		var free bool
		content, free = clearInto(t.Shots[i], choices[k], t.Shots)
		if edit.From == nil && !free {
			return nil, refuse(VenusBeatInFilm)
		}
	default:
		source, ok := VenusSource{}, false
		if k >= 0 {
			c := choices[k]
			source, ok = VenusSource{Beat: c.Beat, AssetID: c.AssetID, SourceDuration: c.SourceDuration, Center: (c.From + c.To) / 2, Fitted: c.Fitted, TakenAt: c.TakenAt}, true
		} else if sources.Beat != nil {
			source, ok = sources.Beat(edit.Beat)
			source = t.centred(source)
		}
		if !ok {
			return nil, refuse(VenusBeatUnknown)
		}
		if edit.At != nil {
			source.Center = min(max(*edit.At, 0), source.SourceDuration)
		}
		content = t.fromSource(t.Shots[i], source)
		if edit.At == nil {
			content = t.clearOfOthers(i, content)
		}
	}
	// An explicit in-point is part of the replacement. Validate the final
	// window before touching the timeline or recording any undo history.
	if edit.From != nil {
		length := content.End - content.Start
		from := *edit.From
		if math.IsNaN(from) || math.IsInf(from, 0) || from < 0 {
			return nil, fmt.Errorf("%w: replacement outside source", ErrInvalid)
		}
		was := content.From
		content.From = min(from, max(0, content.SourceDuration-length))
		content.To = min(content.SourceDuration, content.From+length)
		content.Speed = min(1, content.SourceDuration/length)
		t.chose(&content, was)
	}
	t.put(i, content)
	return []int{edit.Slot}, nil
}

// remove gives the slot its next candidate, an anchor; the beat removed goes
// on the slot's blacklist (M7-3, PRD 3.1).
func (t *VenusTimeline) remove(edit VenusEdit) ([]int, error) {
	i, err := t.slotIndex(edit.Slot)
	if err != nil {
		return nil, err
	}
	next := t.offered(i)
	if len(next) == 0 {
		return nil, refuse(VenusNoCandidate)
	}
	old := t.Shots[i]
	content := next[0]
	content.Anchor = true
	t.Candidates[i] = withoutBeat(t.Candidates[i], content.Beat)
	if !slices.Contains(t.Blocked[i], old.Beat) {
		t.Blocked[i] = append(t.Blocked[i], old.Beat)
	}
	t.Shots[i] = content
	return []int{edit.Slot}, nil
}

// setInPoint plays the same video from another second (M7-2); a video
// shorter than the slot fills it slowed and has no other in-point.
func (t *VenusTimeline) setInPoint(edit VenusEdit) ([]int, error) {
	i, err := t.slotIndex(edit.Slot)
	if err != nil {
		return nil, err
	}
	if edit.From == nil || *edit.From < 0 || math.IsNaN(*edit.From) {
		return nil, fmt.Errorf("%w: set_in_point without from", ErrInvalid)
	}
	shot := t.Shots[i]
	length := shot.End - shot.Start
	if shot.SourceDuration <= length {
		return nil, refuse(VenusSourceShort)
	}
	was, from := shot.From, venusRound3(min(*edit.From, shot.SourceDuration-length))
	shot.From, shot.To, shot.Speed, shot.Anchor = from, venusRound3(from+length), 1, true
	t.chose(&shot, was)
	t.Shots[i] = shot
	return []int{edit.Slot}, nil
}

// place puts one of the project's analysed videos in the slot, from its
// middle (M7-4, PRD 3.1); in a film centred on what the model saw, around
// the key frame of the beat there, clear of the film's other shots of it
// where it can be.
func (t *VenusTimeline) place(edit VenusEdit, sources VenusSources) ([]int, error) {
	i, err := t.slotIndex(edit.Slot)
	if err != nil {
		return nil, err
	}
	if edit.AssetID == "" {
		return nil, fmt.Errorf("%w: place without a video", ErrInvalid)
	}
	var source VenusSource
	ok := false
	if sources.Asset != nil {
		source, ok = sources.Asset(edit.AssetID)
	}
	if !ok {
		return nil, refuse(VenusAssetUnusable)
	}
	content := t.clearOfOthers(i, t.fromSource(t.Shots[i], t.centred(source)))
	if t.Shots[i].Beat == source.Beat {
		// The same beat again: it moves to the video's middle.
		content.Anchor = true
		t.Shots[i] = content
		return []int{edit.Slot}, nil
	}
	if inFilm(t.Shots)[source.Beat] {
		return nil, refuse(VenusBeatInFilm)
	}
	t.put(i, content)
	return []int{edit.Slot}, nil
}

// venusCarried is a shot as reordering moves it: with its slot's candidates
// and blacklist.
type venusCarried struct {
	shot       VenusShot
	candidates []VenusShot
	blocked    []string
}

// reorder swaps two parts' content (M6-3): each set is poured into the
// other's slots, the part names going with it.
func (t *VenusTimeline) reorder(edit VenusEdit) (VenusEdited, error) {
	if edit.From == nil || *edit.From != math.Trunc(*edit.From) {
		return VenusEdited{}, fmt.Errorf("%w: reorder_parts without from", ErrInvalid)
	}
	a, b := int(*edit.From), edit.To
	if a < 1 || b < 1 || a > len(t.Parts) || b > len(t.Parts) || a == b {
		return VenusEdited{}, fmt.Errorf("%w: reorder parts %d and %d of %d", ErrInvalid, a, b, len(t.Parts))
	}
	slotsOf := func(part int) []int {
		var out []int
		for i, shot := range t.Shots {
			if shot.Part == part {
				out = append(out, i)
			}
		}
		return out
	}
	slotsA, slotsB := slotsOf(a), slotsOf(b)
	if len(slotsA) == 0 || len(slotsB) == 0 {
		return VenusEdited{}, fmt.Errorf("%w: a part without shots", ErrInvalid)
	}
	toB, droppedB := fit(t.carry(slotsA), len(slotsB))
	toA, droppedA := fit(t.carry(slotsB), len(slotsA))
	answer := VenusEdited{DroppedAnchors: droppedA + droppedB}
	// Reserve the final windows of the shots that survive both sides of
	// the swap, so neither side sees shots the other is about to discard.
	var occupied []VenusShot
	for _, shot := range t.Shots {
		if shot.Part != a && shot.Part != b {
			occupied = append(occupied, shot)
		}
	}
	occupied = t.pour(toB, slotsB, occupied)
	occupied = t.pour(toA, slotsA, occupied)
	// Only the side receiving fewer shots can have vacancies.
	if len(toB) < len(slotsB) {
		answer.Unfilled = t.fillReordered(toB, slotsB[len(toB):], occupied)
	}
	if len(toA) < len(slotsA) {
		answer.Unfilled = t.fillReordered(toA, slotsA[len(toA):], occupied)
	}
	t.Parts[a-1].Label, t.Parts[b-1].Label = t.Parts[b-1].Label, t.Parts[a-1].Label
	t.Parts[a-1].Summary, t.Parts[b-1].Summary = t.Parts[b-1].Summary, t.Parts[a-1].Summary
	for _, i := range append(slotsA, slotsB...) {
		answer.Changed = append(answer.Changed, i+1)
	}
	slices.Sort(answer.Changed)
	return answer, nil
}

// moveShot keeps the source interval, speed and duration with each shot.
// Music is not moved. Slot numbers and part labels remain positional.
func (t *VenusTimeline) moveShot(edit VenusEdit) ([]int, error) {
	from, err := t.slotIndex(edit.Slot)
	if err != nil {
		return nil, err
	}
	to, err := t.slotIndex(edit.To)
	if err != nil {
		return nil, err
	}
	if from == to {
		return nil, fmt.Errorf("%w: move shot %d to %d", ErrInvalid, edit.Slot, edit.To)
	}
	lo, hi := min(from, to), max(from, to)
	var slots, changed []int
	for i := lo; i <= hi; i++ {
		slots, changed = append(slots, i), append(changed, i+1)
	}
	carried := t.carry(slots)
	moved := carried[from-lo]
	carried = slices.Insert(slices.Delete(carried, from-lo, from-lo+1), to-lo, moved)
	orders := maps.Clone(t.Refinement)
	start, end := t.Shots[lo].Start, t.Shots[hi].End
	for k, c := range carried {
		i := lo + k
		shot := c.shot
		if order := orders[shot.Slot]; len(order) > 0 {
			t.Refinement[i+1] = order
		} else {
			delete(t.Refinement, i+1)
		}
		shot.Slot, shot.Part = i+1, t.Shots[i].Part
		shot.Start, shot.End = start, start+(shot.End-shot.Start)
		if i == hi {
			shot.End = end
		}
		t.Shots[i], t.Candidates[i], t.Blocked[i] = shot, c.candidates, c.blocked
		start = shot.End
	}
	// A move can cross a part boundary. Rebuild the public cut points from
	// the moved shots without mutating the prior revision's slot slices.
	for i := range t.Parts {
		t.Parts[i].Slots = nil
	}
	for _, shot := range t.Shots {
		if shot.Part < 1 || shot.Part > len(t.Parts) {
			continue
		}
		part := &t.Parts[shot.Part-1]
		if len(part.Slots) == 0 {
			part.Start = shot.Start
		}
		part.End = shot.End
		part.Slots = append(part.Slots, VenusSlotSpan{Slot: shot.Slot, Start: shot.Start, End: shot.End})
	}
	return changed, nil
}

// carry is the shots of slots with their candidates and blacklists.
func (t *VenusTimeline) carry(slots []int) []venusCarried {
	out := make([]venusCarried, 0, len(slots))
	for _, i := range slots {
		out = append(out, venusCarried{shot: t.Shots[i], candidates: t.Candidates[i], blocked: t.Blocked[i]})
	}
	return out
}

// pour puts set in slots, in order, each cut to its slot (into); one that
// then shows a piece of a video occupied shows is moved to the nearest free
// piece of it (clearOf). It answers occupied with what it put.
func (t *VenusTimeline) pour(set []venusCarried, slots []int, occupied []VenusShot) []VenusShot {
	for k, c := range set {
		i := slots[k]
		shot := into(t.Shots[i], c.shot)
		if overlapsFootage(shot, occupied) {
			shot = clearOf(shot, occupied)
		}
		t.Shots[i], t.Candidates[i], t.Blocked[i] = shot, c.candidates, c.blocked
		occupied = append(occupied, shot)
	}
	return occupied
}

// fit keeps at most n of set: dropped from the end, shots not anchors first
// (M6-3, 卡位不够的一侧), their candidates and blacklists with them.
func fit(set []venusCarried, n int) ([]venusCarried, int) {
	droppedAnchors := 0
	for len(set) > n {
		drop := len(set) - 1
		for k, c := range slices.Backward(set) {
			if !c.shot.Anchor {
				drop = k
				break
			}
		}
		if set[drop].shot.Anchor {
			droppedAnchors++
		}
		set = slices.Delete(set, drop, drop+1)
	}
	return set, droppedAnchors
}

// fillReordered takes the first candidate whose window fits the destination
// without replaying occupied footage. It keeps the existing fallback and
// reports slots filled from the moved shots when no candidate fits.
func (t *VenusTimeline) fillReordered(set []venusCarried, slots []int, occupied []VenusShot) []int {
	pools := make([][]VenusShot, len(set))
	for k, c := range set {
		pools[k] = slices.Clone(c.candidates)
		if t.Centre != VenusCentreSeen {
			sortCandidates(pools[k])
		}
	}
	var fallback []int
	turn := 0
	for _, i := range slots {
		found := false
		for range set {
			k := turn % len(set)
			turn++
			for _, candidate := range pools[k] {
				if slices.Contains(set[k].blocked, candidate.Beat) {
					continue
				}
				shot, free := clearInto(t.Shots[i], asCandidate(candidate), occupied)
				if !free {
					continue
				}
				t.Shots[i], t.Candidates[i], t.Blocked[i] = shot, withoutBeat(pools[k], candidate.Beat), slices.Clone(set[k].blocked)
				occupied = append(occupied, shot)
				found = true
				break
			}
			if found {
				break
			}
		}
		if !found {
			fallback = append(fallback, i)
		}
	}
	// Reserve the usable candidates first. An earlier fallback must not
	// take the only window that fits a later slot.
	for k, i := range fallback {
		again := asCandidate(set[k%len(set)].shot)
		t.Shots[i] = clearOf(into(t.Shots[i], again), occupied)
		t.Candidates[i], t.Blocked[i] = []VenusShot{}, []string{}
		occupied = append(occupied, t.Shots[i])
		fallback[k] = i + 1
	}
	return fallback
}

// VenusChanged are the slots whose shots differ between two timelines of the
// same slots: what an undo or redo changed.
func VenusChanged(before, after VenusTimeline) []int {
	var changed []int
	for i := range min(len(before.Shots), len(after.Shots)) {
		if !sameShot(before.Shots[i], after.Shots[i]) {
			changed = append(changed, i+1)
		}
	}
	return changed
}

func sameShot(a, b VenusShot) bool {
	return a.Beat == b.Beat && a.AssetID == b.AssetID && a.From == b.From && a.To == b.To && a.Speed == b.Speed && a.Anchor == b.Anchor
}
