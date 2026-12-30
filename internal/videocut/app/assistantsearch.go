package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// assistantSearchTimeout is how long 找片段 waits for the photo library's
// search before it answers search_unavailable: well within the 20 s
// anas-api waits for a round, and never tried again.
var assistantSearchTimeout = 8 * time.Second

// refineSearchTimeout is the same for the refinement panel's search, which no
// round of the model holds up: long enough for a search that finds the models
// stopped to start them (KeepSearchWarm), and within the 30 s the page waits
// (ASSISTANT_TIMEOUT, web/src/videocut/model/assistant.ts) and its round
// lasts (AssistantRoundTimeout).
var refineSearchTimeout = 25 * time.Second

// findShots is 找片段 (决策 3, 12c): the model's words, checked as the photo
// library takes them, searched for in the project's footage with the
// library and compute worker, then filtered by domain.VenusSearchHits.
// Every answer but rejected is final: searching again finds the same. The
// model is told only how many were found and the title (决策 8).
func findShots(ctx context.Context, s *Store, round db.AssistantRoundRow, arguments map[string]any) assistantOutcome {
	query := strings.TrimSpace(fmt.Sprint(arguments["query"]))
	if !searchable(query) {
		return assistantOutcome{status: domain.ToolStatusRejected, reasons: []string{"query 是空的或太长：取出画面内容，短一点"}}
	}
	return matchShots(ctx, s, round, query, false)
}

// SearchVenusCandidates takes the refinement panel's keyword literally.
// Keep the normal ownership and slot checks and record the result, but do
// not ask the conversation model to decide whether a keyword is a question.
func (s *Store) SearchVenusCandidates(ctx context.Context, owner, id, text string, slot *int) (domain.AssistantReply, error) {
	query := strings.TrimSpace(text)
	if slot == nil || !searchable(query) {
		return domain.AssistantReply{}, domain.ErrInvalid
	}
	registered, err := s.RegisterRound(ctx, owner, id, text, slot, map[string]string{"search": "distinct-v1"})
	if err != nil {
		return domain.AssistantReply{}, err
	}
	round, err := s.db.AssistantMessage(ctx, registered.MessageID)
	if err != nil {
		return domain.AssistantReply{}, err
	}
	result := matchShots(ctx, s, round, query, true)
	result.reply.ID = round.ID
	ended, err := s.endRound(context.WithoutCancel(ctx), round, result)
	if err != nil {
		return domain.AssistantReply{}, err
	}
	if !ended {
		return domain.AssistantReply{}, domain.ErrAssistantUnavailable
	}
	return result.reply, nil
}

func matchShots(ctx context.Context, s *Store, round db.AssistantRoundRow, query string, distinctAssets bool) assistantOutcome {
	// A search the library is slow to answer is not waited for (#887 12e,
	// C1 measured): the model's call holds the planning instance's VideoCut
	// tools, and anas-api gives up on the round at 20 s.
	timeout := assistantSearchTimeout
	if distinctAssets {
		timeout = refineSearchTimeout
	}
	searching, cancel := context.WithTimeout(ctx, timeout)
	found, problem, err := s.searchVenus(searching, round, query, distinctAssets)
	cancel()
	if err != nil && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		err = fmt.Errorf("%w: no answer in %s", domain.ErrSearchUnavailable, timeout)
	}
	if err != nil {
		if !errors.Is(err, domain.ErrSearchUnavailable) && !errors.Is(err, domain.ErrSearchModel) {
			s.logger.WarnContext(ctx, "the assistant could not search", "project", round.ProjectID, "error", err)
		}
		problem = err.Error()
	}
	unavailable := assistantOutcome{status: domain.ToolStatusUnavailable, intent: "search", query: query, title: query,
		reply: domain.AssistantReply{Kind: domain.AssistantSearchUnavailable}, problem: problem}
	switch {
	case problem != "":
		return unavailable
	case found.None != "":
		none := 0
		return assistantOutcome{status: domain.ToolStatusNoneFound, intent: "search", query: query, title: query, count: &none,
			reply: domain.AssistantReply{Kind: domain.AssistantNoneFound}, problem: "none_found: " + found.None}
	}
	count := len(found.Items)
	return assistantOutcome{status: domain.ToolStatusAccepted, intent: "search", query: query, title: query, count: &count,
		reply: domain.AssistantReply{Kind: domain.AssistantResults, Group: &domain.AssistantGroup{Title: query, Slot: round.Slot, Tag: found.Tag, Items: found.Items}}}
}

// searchVenus searches round's project for query. problem says why it
// cannot be searched for a reason of the project, err why not for VideoCut's
// or the photo library's: the library not answering or its windows of
// another model (domain.ErrSearchUnavailable, domain.ErrSearchModel), which
// is also kept for AssistantStatus.
func (s *Store) searchVenus(ctx context.Context, round db.AssistantRoundRow, query string, distinctAssets bool) (domain.VenusSearch, string, error) {
	switch {
	case round.ProjectID == VenusSampleID:
		// Its videos are made with it, not in the photo library, and have no
		// search data yet: after #852 G7 (user's decision of 12-05, a
		// departure from the spec's 示例作品能搜 for now).
		return domain.VenusSearch{}, "the sample's videos have no search data yet", nil
	case s.search == nil:
		return domain.VenusSearch{}, "", domain.ErrSearchUnavailable
	}
	kept, err := s.readVenusTimeline(ctx, s.db, round.Owner, round.ProjectID, domain.VenusReady, domain.VenusExporting, domain.VenusExported)
	switch {
	case errors.Is(err, domain.ErrNotFound), errors.Is(err, domain.ErrProjectState):
		return domain.VenusSearch{}, "no film to search for: " + err.Error(), nil
	case err != nil:
		return domain.VenusSearch{}, "", err
	}
	project := kept.project
	generated, err := s.venusGenerated(ctx, project, round.ProjectID)
	if err != nil {
		return domain.VenusSearch{}, "", err
	}
	if generated == nil || project.row.GrantID == "" {
		return domain.VenusSearch{}, "what generating read of the videos is gone", nil
	}
	timeline := kept.timeline
	input := domain.VenusSearchInput{In: generated.in, InFilm: map[string]bool{}}
	for _, shot := range timeline.Shots {
		input.InFilm[shot.Beat] = true
	}
	if slot := round.Slot; slot != nil && *slot >= 1 && *slot <= len(timeline.Shots) {
		shot := timeline.Shots[*slot-1]
		input.Length = shot.End - shot.Start
		if distinctAssets {
			input.DistinctFrom = shot.AssetID
			input.Film = timeline.Shots
			input.Slot = *slot
			input.Refinement = timeline.Refinement[*slot]
		}
		if tag, ok := domain.VenusTagOf(query); ok && distinctAssets {
			// The cut page's search for a word that names a tag is the tag.
			if items := s.searchTag(ctx, kept, *slot, tag); len(items) > 0 {
				return domain.VenusSearch{Items: items, Tag: tag}, "", nil
			}
			if ctx.Err() != nil {
				return domain.VenusSearch{}, "", ctx.Err()
			}
		}
		if *slot <= len(timeline.Blocked) {
			input.Blocked = timeline.Blocked[*slot-1]
		}
	}
	ranked, err := s.retrieve(ctx, project.row.GrantID, query, input, generated.videos)
	if err != nil {
		if !errors.Is(err, errRetrievalLocal) && (errors.Is(err, domain.ErrSearchUnavailable) || errors.Is(err, domain.ErrSearchModel)) {
			s.searchDown.Store(true)
		}
		return domain.VenusSearch{}, "", err
	}
	s.searchDown.Store(false)
	beats := make([]domain.SearchBeat, len(ranked))
	for i, b := range ranked {
		beats[i] = b.SearchBeat
	}
	return domain.VenusSearchHits(input, beats), "", nil
}
