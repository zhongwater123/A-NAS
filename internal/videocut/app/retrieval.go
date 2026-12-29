package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// errRetrievalLocal marks a failure on VideoCut's side of retrieval (its
// compute worker, grant lookup or wiring), not the photo library's window
// search: it must not mark search as down for every project.
var errRetrievalLocal = errors.New("retrieval failed outside the window search")

func localRetrievalError(err error) error {
	return errors.Join(domain.ErrSearchUnavailable, errRetrievalLocal, err)
}

type rankedBeat struct {
	domain.SearchBeat
	score float64
}

// searchWords is what a search compares of a card's description. One
// unreadable card is searched without its words rather than failing every
// search of the project.
func (s *Store) searchWords(ctx context.Context, card videocutcompute.CatalogCard) cardAbout {
	var about cardAbout
	if len(card.Answer) == 0 {
		return about
	}
	if err := json.Unmarshal(card.Answer, &about); err != nil {
		s.logger.WarnContext(ctx, "a card's description cannot be read for search", "card", card.ID, "error", err)
		return cardAbout{}
	}
	return about
}

// document is the words of the card's nth beat, from 1.
func (about cardAbout) document(n int) videocutcompute.SearchDocument {
	doc := videocutcompute.SearchDocument{Scene: about.Scene, Summary: about.Summary}
	if n > 0 && n <= len(about.Beats) {
		doc.What = about.Beats[n-1].What
	}
	return doc
}

// retrieve is shared by both interactive text searches. Generation and
// shuffle have separate, batch picture queries and no query-level gate.
func (s *Store) retrieve(ctx context.Context, grant, query string, input domain.VenusSearchInput, videos []videoHead) ([]rankedBeat, error) {
	if s.search == nil {
		return nil, domain.ErrSearchUnavailable
	}
	if s.jobCompute == nil || s.grants == nil {
		return nil, localRetrievalError(errors.New("no compute worker or grants"))
	}
	hits, err := s.search.SearchWindows(ctx, grant, []string{query}, searchWindows)
	if err != nil {
		return nil, err
	}
	if len(hits) != 1 {
		return nil, localRetrievalError(fmt.Errorf("the search answered %d lists for 1 text", len(hits)))
	}
	if len(hits[0]) == 0 {
		// The calibrated gate requires a visual peak.
		return nil, nil
	}

	// A text hit need not appear in the library's top 200 windows. Check
	// current visibility and object identity before sending any descriptions.
	visible, err := s.visibleAssets(ctx, grant, videos)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, localRetrievalError(err)
	}
	// A video recorded before object identities were kept (no ObjectID) is
	// checked for availability alone, as grantAvailable does. A visible video
	// without windows still has its beats searched by their words.
	shown := map[string]bool{}
	spans := windowSpans{}
	for _, v := range videos {
		asset, ok := visible[v.AssetID]
		if !ok || input.DistinctFrom != "" && !sameSourceDuration(asset.Duration, v.Duration) {
			continue
		}
		shown[v.AssetID] = true
		// Windows still being made, or failed, give no visual score.
		if allDone(asset.Windows) {
			spans.add(v)
		}
	}
	input.Windows = spans.all()
	windows, peak := spans.read(hits[0])
	request := videocutcompute.RetrievalRequest{Query: query, Peak: peak}
	if len(windows) == 0 {
		// No usable window remains to supply the required visual peak.
		return nil, nil
	}
	input.In.Cards = s.describeFootage(ctx, grant, input.In, videos, func(v videoHead) bool {
		return shown[v.AssetID] && allDone(visible[v.AssetID].Descriptions)
	})
	beats := domain.SearchFootage(input, windows)
	beats = slices.DeleteFunc(beats, func(b domain.SearchBeat) bool { return !shown[b.Video] })
	if len(beats) == 0 {
		return nil, nil
	}
	var last string
	var about cardAbout
	for _, b := range beats {
		id, n, _ := domain.SplitBeat(b.Beat)
		if id != last {
			last = id
			about = s.searchWords(ctx, input.In.Cards[id])
		}
		doc := about.document(n)
		doc.Visual, doc.Undescribed = b.Visual, len(input.In.Cards[id].Answer) == 0
		request.Documents = append(request.Documents, doc)
	}
	matches, err := s.jobCompute.Retrieve(ctx, request)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, localRetrievalError(err)
	}
	out := make([]rankedBeat, 0, len(matches))
	for _, m := range matches {
		beat := beats[m.Index]
		if m.Text == nil {
			beat.Undescribed = true
		} else {
			beat.Dense, beat.BM25 = m.Text.Dense, m.Text.BM25
		}
		out = append(out, rankedBeat{beat, m.Score})
	}
	return out, nil
}

// visibleAssets are those of videos the grant still shows, with the content
// they were analysed from, by asset; a video recorded before contents were
// kept is checked for being there alone.
func (s *Store) visibleAssets(ctx context.Context, grant string, videos []videoHead) (map[string]photoGrantedAsset, error) {
	ids := make([]string, 0, len(videos))
	objects := make(map[string]string, len(videos))
	for _, v := range videos {
		ids = append(ids, v.AssetID)
		objects[v.AssetID] = v.ObjectID
	}
	assets, err := s.lookupAssets(ctx, grant, ids)
	if err != nil {
		return nil, err
	}
	visible := make(map[string]photoGrantedAsset, len(assets))
	for _, asset := range assets {
		if object := objects[asset.AssetID]; searchableAsset(asset) && (object == "" || object == asset.ObjectID) {
			visible[asset.AssetID] = asset
		}
	}
	return visible, nil
}

// windowSpans are the spans of videos' windows, in seconds, by video and
// index: what the windows a search names are read by.
type windowSpans map[string]map[int][2]float64

func (spans windowSpans) add(video videoHead) {
	of := make(map[int][2]float64, len(video.Windows))
	for _, w := range video.Windows {
		of[w.Index] = [2]float64{float64(w.StartMs) / 1000, float64(w.EndMs) / 1000}
	}
	spans[video.AssetID] = of
}

// all are each video's spans, in the order of its windows.
func (spans windowSpans) all() map[string][][2]float64 {
	out := make(map[string][][2]float64, len(spans))
	for video, of := range spans {
		for _, index := range slices.Sorted(maps.Keys(of)) {
			out[video] = append(out[video], of[index])
		}
	}
	return out
}

// read is what a search found among the videos' windows, and the best score
// of it; minus infinity for nothing.
func (spans windowSpans) read(hits []photoWindowMatch) (windows []domain.VenusWindowHit, peak float64) {
	peak = math.Inf(-1)
	for _, h := range hits {
		if span, ok := spans[h.AssetID][h.Window]; ok && !math.IsNaN(h.Score) && !math.IsInf(h.Score, 0) {
			peak = max(peak, h.Score)
			windows = append(windows, domain.VenusWindowHit{Video: h.AssetID, Start: span[0], End: span[1], Score: h.Score})
		}
	}
	return windows, peak
}
