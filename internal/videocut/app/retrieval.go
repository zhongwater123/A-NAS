package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

type rankedBeat struct {
	domain.SearchBeat
	score float64
}

// retrieve is shared by both interactive text searches. Generation and
// shuffle have separate, batch picture queries and no query-level gate.
func (s *Store) retrieve(ctx context.Context, grant, query string, input domain.VenusSearchInput, videos []videoHead) ([]rankedBeat, error) {
	if s.search == nil || s.jobCompute == nil || s.grants == nil {
		return nil, domain.ErrSearchUnavailable
	}
	hits, err := s.search.SearchWindows(ctx, grant, []string{query}, searchWindows)
	if err != nil {
		return nil, err
	}
	if len(hits) != 1 {
		return nil, domain.ErrSearchUnavailable
	}
	if len(hits[0]) == 0 {
		return nil, nil
	}

	// A text hit need not appear in the library's top 200 windows. Check
	// current visibility and object identity before sending any descriptions.
	ids := make([]string, 0, len(videos))
	for _, v := range videos {
		ids = append(ids, v.AssetID)
	}
	assets, err := s.lookupAssets(ctx, grant, ids)
	if err != nil {
		return nil, err
	}
	visible := map[string]string{}
	for _, a := range assets {
		if searchableAsset(a) {
			visible[a.AssetID] = a.ObjectID
		}
	}
	spans := map[string]map[int][2]float64{}
	input.Windows = map[string][][2]float64{}
	for _, v := range videos {
		if v.ObjectID == "" || visible[v.AssetID] != v.ObjectID {
			continue
		}
		spans[v.AssetID] = map[int][2]float64{}
		for _, w := range v.Windows {
			span := [2]float64{float64(w.StartMs) / 1000, float64(w.EndMs) / 1000}
			spans[v.AssetID][w.Index] = span
			input.Windows[v.AssetID] = append(input.Windows[v.AssetID], span)
		}
	}
	var windows []domain.VenusWindowHit
	request := videocutcompute.RetrievalRequest{Query: query, Peak: math.Inf(-1)}
	for _, h := range hits[0] {
		if span, ok := spans[h.AssetID][h.Window]; ok && !math.IsNaN(h.Score) && !math.IsInf(h.Score, 0) {
			request.Peak = max(request.Peak, h.Score)
			windows = append(windows, domain.VenusWindowHit{Video: h.AssetID, Start: span[0], End: span[1], Score: h.Score})
		}
	}
	if len(windows) == 0 {
		return nil, nil
	}
	beats := domain.SearchFootage(input, windows)
	beats = slices.DeleteFunc(beats, func(b domain.SearchBeat) bool { return len(spans[b.Video]) == 0 })
	if len(beats) == 0 {
		return nil, nil
	}
	slices.SortFunc(beats, func(a, b domain.SearchBeat) int { return cmp.Compare(a.Beat, b.Beat) })
	var last string
	var about cardAbout
	for _, b := range beats {
		id, n, _ := domain.SplitBeat(b.Beat)
		if id != last {
			last = id
			about = cardAbout{}
			if raw := input.In.Cards[id].Answer; len(raw) > 0 {
				if err := json.Unmarshal(raw, &about); err != nil {
					return nil, domain.ErrSearchUnavailable
				}
			}
		}
		doc := videocutcompute.SearchDocument{Scene: about.Scene, Summary: about.Summary, Visual: b.Visual}
		if n > 0 && n <= len(about.Beats) {
			doc.What = about.Beats[n-1].What
		}
		request.Documents = append(request.Documents, doc)
	}
	matches, err := s.jobCompute.Retrieve(ctx, request)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, errors.Join(domain.ErrSearchUnavailable, err)
	}
	out := make([]rankedBeat, 0, len(matches))
	for _, m := range matches {
		beat := beats[m.Index]
		beat.Dense, beat.BM25 = m.Text.Dense, m.Text.BM25
		out = append(out, rankedBeat{beat, m.Score})
	}
	return out, nil
}
