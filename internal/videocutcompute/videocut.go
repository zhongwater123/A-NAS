//go:build linux

package videocutcompute

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
)

// What the VideoCut service asks of the Worker (app.Compute): the
// catalog, the fill and the clear spans it needs. Their cards, rows and
// plans outgrow a frame for a project of hundreds of videos, so they travel
// as the "body" array.

// withBody sends request's fields as the body array beside arrays.
func (c Client) withBody(ctx context.Context, op string, request any, arrays []Array, answer any) error {
	body, err := json.Marshal(request)
	if err != nil {
		return err
	}
	size := len(body)
	for _, array := range arrays {
		size += len(array.Float32)*4 + len(array.Uint8)
	}
	if size > MaxComputeArrayBytes {
		return fmt.Errorf("%w: 素材与规划数据超过 64 MiB", ErrWorkerRefused)
	}
	return jobComputeError(c.Call(ctx, op, nil, append(arrays, Array{Name: "body", Shape: []int{len(body)}, Uint8: nonNil(body)}), answer))
}

func jobComputeError(err error) error {
	if errors.Is(err, ErrRefused) {
		return fmt.Errorf("%w: %w", ErrWorkerRefused, err)
	}
	return err
}

func nonNil(b []byte) []byte {
	if b == nil {
		return []byte{}
	}
	return b
}

// Catalog lists the cards that may go into the film.
func (c Client) Catalog(ctx context.Context, request CatalogRequest) ([]string, error) {
	var answer struct {
		Cards []string `json:"cards"`
	}
	err := c.withBody(ctx, "catalog", request, nil, &answer)
	return answer.Cards, err
}

// Fill fills the music's slots, or names the clear span it needs.
func (c Client) Fill(ctx context.Context, request FillRequest, vectors []float32, dimensions int) (FillAnswer, error) {
	if dimensions <= 0 || len(vectors) != len(request.Rows)*dimensions {
		return FillAnswer{}, fmt.Errorf("%w: %d values for %d rows of %d", ErrRefused, len(vectors), len(request.Rows), dimensions)
	}
	var answer FillAnswer
	err := c.withBody(ctx, "fill", request, []Array{{Name: "vectors", Shape: []int{len(request.Rows), dimensions}, Float32: nonNilFloats(vectors)}}, &answer)
	return answer, err
}

func nonNilFloats(v []float32) []float32 {
	if v == nil {
		return []float32{}
	}
	return v
}

// Clear finds the clear span around a keyframe from grey frames.
func (c Client) Clear(ctx context.Context, request ClearRequest, key, after, before []byte, afterCount, beforeCount int) ([2]float64, error) {
	var answer struct {
		Span [2]float64 `json:"span"`
	}
	frame := []int{FrameHeight, FrameWidth}
	err := c.Call(ctx, "clear", request, []Array{
		{Name: "key", Shape: frame, Uint8: nonNil(key)},
		{Name: "after", Shape: []int{afterCount, FrameHeight, FrameWidth}, Uint8: nonNil(after)},
		{Name: "before", Shape: []int{beforeCount, FrameHeight, FrameWidth}, Uint8: nonNil(before)},
	}, &answer)
	return answer.Span, jobComputeError(err)
}

// PlanBrief is a planning step's data and exact schema.
func (c Client) PlanBrief(ctx context.Context, request PlanBriefRequest) (PlanBrief, error) {
	var answer PlanBrief
	err := c.withBody(ctx, "plan_brief", request, nil, &answer)
	return answer, err
}

// ShotsAnswer turns the second step's answer back into the outline's
// pictures.
func (c Client) ShotsAnswer(ctx context.Context, answer, picked json.RawMessage, pictures []int) (json.RawMessage, error) {
	var turned struct {
		Answer json.RawMessage `json:"answer"`
	}
	err := c.withBody(ctx, "shots_answer", map[string]any{"answer": answer, "picked": picked, "pictures": pictures}, nil, &turned)
	return turned.Answer, err
}

// Likeness is the cosine of two beats' mean window vectors. A member waits
// for it (deleting a shot of a draft), so its errors are those a request's
// handler answers: a Worker that cannot be reached is one to wait for.
func (c Client) Likeness(ctx context.Context, a, b []float32, dimensions int) (float64, error) {
	if dimensions <= 0 || len(a) == 0 || len(b) == 0 || len(a)%dimensions != 0 || len(b)%dimensions != 0 {
		return 0, fmt.Errorf("%w: %d and %d values of dimension %d", ErrWorkerRefused, len(a), len(b), dimensions)
	}
	var answer struct {
		Likeness float64 `json:"likeness"`
	}
	err := c.Call(ctx, "likeness", nil, []Array{
		{Name: "a", Shape: []int{len(a) / dimensions, dimensions}, Float32: a},
		{Name: "b", Shape: []int{len(b) / dimensions, dimensions}, Float32: b},
	}, &answer)
	return answer.Likeness, waitedError(err)
}

// PassingPeaks says which searches pass by their pictures alone, each named
// by the score of the window most like it: the bound Retrieve holds a query
// to whose footage no one has described, which only the Worker knows.
func (c Client) PassingPeaks(ctx context.Context, peaks []float64) ([]bool, error) {
	var answer struct {
		Passes []bool `json:"passes"`
	}
	if err := jobComputeError(c.Call(ctx, "picture_gate", map[string]any{"peaks": peaks}, nil, &answer)); err != nil {
		return nil, err
	}
	if len(answer.Passes) != len(peaks) {
		return nil, fmt.Errorf("%w: %d answers for %d searches", ErrWorkerRefused, len(answer.Passes), len(peaks))
	}
	return answer.Passes, nil
}

// maxMatches is the most documents the Worker lists: 20 a route, three
// routes for those described and one for the others.
const maxMatches = 80

// Retrieve returns the ranked union, or no matches if the query failed the gate.
func (c Client) Retrieve(ctx context.Context, request RetrievalRequest) ([]SearchMatch, error) {
	var answer struct {
		Matches *[]SearchMatch `json:"matches"`
	}
	if err := c.withBody(ctx, "retrieve", request, nil, &answer); err != nil {
		return nil, err
	}
	if answer.Matches == nil || len(*answer.Matches) > maxMatches {
		return nil, ErrWorkerRefused
	}
	seen := map[int]bool{}
	for _, m := range *answer.Matches {
		if m.Index < 0 || m.Index >= len(request.Documents) || seen[m.Index] || !(m.Score > 0 && m.Score <= 3.0/61) ||
			(m.Text == nil) != request.Documents[m.Index].Undescribed || m.Text != nil && m.Text.BM25 < 0 {
			return nil, ErrWorkerRefused
		}
		seen[m.Index] = true
	}
	return *answer.Matches, nil
}

// PrepareRetrieval loads what Retrieve needs ahead of a search, its text model
// and dictionary, and turns documents, the words alone of them, into vectors.
// The Worker keeps those, so that a search over them need not.
func (c Client) PrepareRetrieval(ctx context.Context, documents []SearchDocument) error {
	request := struct {
		Documents []SearchDocument `json:"documents"`
	}{Documents: append([]SearchDocument{}, documents...)}
	return c.withBody(ctx, "prepare_retrieval", request, nil, nil)
}
