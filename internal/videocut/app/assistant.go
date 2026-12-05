package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's assistant (M8, docs/architecture/venus-assistant.md): a
// round is one sentence. It is registered first, which checks the project
// and the slot before any model sees it and gives the round's token and its
// message id; the model then calls one tool of the table with the token,
// and the tool whose result is final settles the round's reply and ends it.
// A round with no final result is ended by whoever asked the model (EndAssistantRound:
// anas-api, or AskAssistant here until it does), and one nobody ends is
// recorded as timed out once its time runs out (SweepAssistant).

// AssistantRoundTimeout is how long a round's token works: past the 20
// seconds anas-api waits for the model and within the page's 30
// (决策 2, 退路), so that anas-api's own ending still finds the round open.
const AssistantRoundTimeout = 30 * time.Second

// AssistantModelTimeout is how long AskAssistant waits for the model before
// answering assistant_unavailable (决策 2: 20 seconds, within the page's 30).
const AssistantModelTimeout = 20 * time.Second

// Limits of a sentence and its rating (api/paths/videocut.yaml,
// askVideoCutAssistant and VideoCutAssistantRating).
const (
	maxAssistantText   = 500
	maxRatingText      = 200
	maxRatingReasons   = 5
	maxAssistantNotes  = 8
	maxAssistantNote   = 64
	assistantNoTool    = "no_tool"
	assistantTimedOut  = "timeout"
	assistantNoModel   = "not_connected"
	assistantModelFail = "model_error"
)

// Why a round ended without a final result, as the archive keeps it.
var assistantReason = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// The ratings' reasons (VideoCutAssistantRating).
var ratingReasons = []string{"irrelevant", "not_found", "misunderstood", "too_slow", "other"}

// AssistantPrompt is what the model is given of a round: its token and the
// member's sentence.
type AssistantPrompt struct {
	Token, Text string
}

// AssistantCall calls one tool of the table for the round, as the MCP
// server does on VideoCut's assistant socket.
type AssistantCall func(ctx context.Context, name string, arguments json.RawMessage) (domain.AssistantToolResult, error)

// AssistantModel stands for the member's Hermes and its model (12e) until
// anas-api drives them: it reads the prompt and calls tools with call. It
// answers nil once the model ended its turn, whether or not it called a
// tool, and an error when the model cannot be used; a
// domain.AssistantUnavailableError says why.
type AssistantModel interface {
	Ask(ctx context.Context, prompt AssistantPrompt, call AssistantCall) error
}

// AssistantRound is a registered round: its token, which every tool call
// carries, the id of the reply it gives, and until when it may end.
type AssistantRound struct {
	Token     string    `json:"token"`
	MessageID string    `json:"messageId"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// AssistantEnded is a round as it ended: its message id and its reply, none
// when the model could not be used.
type AssistantEnded struct {
	MessageID string                 `json:"messageId"`
	Reply     *domain.AssistantReply `json:"reply,omitempty"`
}

// assistantTools is the table of tools with their input schemas compiled,
// and what each does with a call.
type assistantTools struct {
	domain.AssistantTools
	schemas map[string]*jsonschema.Schema
	allowed map[string][]string
}

// assistantOutcome is how a round goes: a tool's status and the reasons it
// was rejected, the reply when that is final, and what the archive keeps of
// it; or why the model could not be used (unavailable).
type assistantOutcome struct {
	status      string
	reasons     []string
	reply       domain.AssistantReply
	intent      string
	query       string
	title       string
	count       *int
	problem     string
	unavailable string
}

// assistantRun is one tool's work on a round with its checked arguments.
type assistantRun func(ctx context.Context, s *Store, round db.AssistantRoundRow, arguments map[string]any) assistantOutcome

// assistantRuns are the tools VideoCut runs, by the table's names: the
// table and these name the same tools (loadAssistantTools).
var assistantRuns = map[string]assistantRun{
	"find_shots": findShots,
	"shot_info":  shotInfo,
	"reply":      fixedReply,
}

// loadAssistantTools compiles the table, which must name the tools VideoCut
// runs and no other.
func loadAssistantTools() (*assistantTools, error) {
	table, err := domain.AssistantToolTable()
	if err != nil {
		return nil, err
	}
	names := table.Names()
	if !slices.Equal(slices.Sorted(slices.Values(names)), slices.Sorted(maps.Keys(assistantRuns))) {
		return nil, fmt.Errorf("the assistant's tool table names %v, VideoCut runs %v", names, slices.Sorted(maps.Keys(assistantRuns)))
	}
	tools := &assistantTools{AssistantTools: table, schemas: map[string]*jsonschema.Schema{}, allowed: map[string][]string{}}
	for _, tool := range table.Tools {
		if tools.schemas[tool.Name], err = compileSchema(tool.InputSchema); err != nil {
			return nil, fmt.Errorf("assistant tool %s: %w", tool.Name, err)
		}
		var schema struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
			return nil, err
		}
		tools.allowed[tool.Name] = slices.Sorted(maps.Keys(schema.Properties))
	}
	return tools, nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// AssistantStatus is whether searching works now (GET /videocut/assistant):
// VideoCut has the photo library's search and the assistant's last search
// did not find it unavailable. The library is not asked (决策 5).
func (s *Store) AssistantStatus(context.Context) domain.AssistantStatus {
	return domain.AssistantStatus{Search: s.search != nil && !s.searchDown.Load()}
}

// RegisterRound registers a round of owner's sentence text on project id:
// a project of theirs, or the sample, whose film is made and not being
// exported (project_state otherwise), and a slot among its shots
// (validation_failed otherwise). notes are what the caller ran the model
// with, the prompt's version and Hermes's commit; the table's version is
// added to them.
func (s *Store) RegisterRound(ctx context.Context, owner, id, text string, slot *int, notes map[string]string) (AssistantRound, error) {
	if s.assistant == nil {
		return AssistantRound{}, domain.ErrAssistantUnavailable
	}
	n := utf8.RuneCountInString(text)
	if n == 0 || n > maxAssistantText || !utf8.ValidString(text) || (slot != nil && *slot < 1) || len(notes) > maxAssistantNotes {
		return AssistantRound{}, domain.ErrInvalid
	}
	versions := map[string]string{}
	for key, value := range notes {
		if !assistantReason.MatchString(key) || value == "" || len(value) > maxAssistantNote {
			return AssistantRound{}, domain.ErrInvalid
		}
		versions[key] = value
	}
	versions["tools"] = s.assistant.Version
	project, err := s.VenusProject(ctx, owner, id)
	if err != nil {
		return AssistantRound{}, err
	}
	if project.State != domain.VenusReady && project.State != domain.VenusExported {
		return AssistantRound{}, domain.ErrProjectState
	}
	// The sample has no timeline here yet (#852, G7): its slots are not
	// checked.
	if slot != nil && id != VenusSampleID {
		timeline, err := s.VenusTimeline(ctx, owner, id)
		if err != nil {
			return AssistantRound{}, err
		}
		if *slot > len(timeline.Shots) {
			return AssistantRound{}, domain.ErrInvalid
		}
	}
	encoded, err := json.Marshal(versions)
	if err != nil {
		return AssistantRound{}, err
	}
	now := s.now()
	round := AssistantRound{Token: newToken(), MessageID: newID("message"), ExpiresAt: now.Add(AssistantRoundTimeout)}
	row := db.AssistantMessageRow{ID: round.MessageID, ProjectID: id, Owner: owner, Text: text, TokenHash: hashToken(round.Token),
		Expires: round.ExpiresAt, Created: now, Versions: string(encoded)}
	row.Slot = slot
	if err := s.db.InsertAssistantMessage(ctx, row); err != nil {
		return AssistantRound{}, err
	}
	return round, nil
}

// CallAssistantTool runs owner's call of tool name with arguments, which
// carry the round's token. It answers the model a result, never an error,
// for anything the model can change or the round being over (决策 2); the
// error is for VideoCut's own failures.
func (s *Store) CallAssistantTool(ctx context.Context, owner, name string, arguments json.RawMessage) (domain.AssistantToolResult, error) {
	if s.assistant == nil {
		return domain.AssistantToolResult{}, domain.ErrAssistantUnavailable
	}
	var carried struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(arguments, &carried); err != nil || carried.Token == "" || len(carried.Token) > 64 {
		return s.toolResult(domain.ToolStatusRejected, false, assistantOutcome{reasons: []string{"参数要是一个 JSON 对象，带上这一轮的 token"}}), nil
	}
	round, err := s.db.AssistantRoundByToken(ctx, hashToken(carried.Token))
	if errors.Is(err, db.ErrNotFound) || err == nil && round.Owner != owner {
		// A token of no round, or of another member's, is told apart from
		// neither: the model copies it again.
		return s.toolResult(domain.ToolStatusRejected, false, assistantOutcome{reasons: []string{"token 对不上这一轮：原样照抄提示里的 token"}}), nil
	}
	if err != nil {
		return domain.AssistantToolResult{}, err
	}
	if round.Ended || !s.now().Before(round.Expires) {
		return s.toolResult(domain.ToolStatusRoundOver, false, assistantOutcome{}), nil
	}
	outcome := s.runTool(ctx, round, name, arguments)
	if outcome.status == domain.ToolStatusRejected {
		return s.reject(ctx, round, name, outcome)
	}
	if !s.assistant.Final(outcome.status) {
		return s.toolResult(outcome.status, false, outcome), nil
	}
	outcome.reply.ID = round.ID
	ended, err := s.endRound(ctx, round, outcome)
	if err != nil {
		return domain.AssistantToolResult{}, err
	}
	if !ended {
		// Another call settled the round first.
		return s.toolResult(domain.ToolStatusRoundOver, false, assistantOutcome{}), nil
	}
	return s.toolResult(outcome.status, true, outcome), nil
}

// runTool checks arguments against the tool's schema and runs it.
func (s *Store) runTool(ctx context.Context, round db.AssistantRoundRow, name string, arguments json.RawMessage) assistantOutcome {
	schema, ok := s.assistant.schemas[name]
	if !ok {
		return assistantOutcome{status: domain.ToolStatusRejected, reasons: []string{fmt.Sprintf("没有 %s 这个工具，只有 %s", name, strings.Join(s.assistant.Names(), "、"))}}
	}
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(arguments))
	if err == nil {
		err = schema.Validate(value)
	}
	if err != nil {
		reasons := []string{"参数不合格：" + err.Error()}
		if invalid, ok := errors.AsType[*jsonschema.ValidationError](err); ok {
			reasons = reasons[:0]
			for _, cause := range leafCauses(invalid) {
				reasons = append(reasons, fmt.Sprintf("%s：%s", "/"+strings.Join(cause.InstanceLocation, "/"), cause.Error()))
			}
		}
		return assistantOutcome{status: domain.ToolStatusRejected, reasons: reasons}
	}
	var parsed map[string]any
	if err := json.Unmarshal(arguments, &parsed); err != nil {
		return assistantOutcome{status: domain.ToolStatusRejected, reasons: []string{err.Error()}}
	}
	return assistantRuns[name](ctx, s, round, parsed)
}

// reject counts a rejected call; past the table's retries the round ends
// as fallback (决策 2: 被 rejected 后最多再改 3 次).
func (s *Store) reject(ctx context.Context, round db.AssistantRoundRow, name string, outcome assistantOutcome) (domain.AssistantToolResult, error) {
	n, err := s.db.CountAssistantRejection(ctx, round.ID)
	if errors.Is(err, db.ErrNotFound) {
		return s.toolResult(domain.ToolStatusRoundOver, false, assistantOutcome{}), nil
	}
	if err != nil {
		return domain.AssistantToolResult{}, err
	}
	result := s.toolResult(domain.ToolStatusRejected, false, outcome)
	result.Allowed = s.assistant.allowed[name]
	if n <= s.assistant.MaxRetries {
		return result, nil
	}
	fallback := assistantOutcome{reply: domain.AssistantReply{ID: round.ID, Kind: domain.AssistantFallback}, intent: domain.AssistantFallback,
		problem: fmt.Sprintf("rejected %d times: %s", n, strings.Join(outcome.reasons, "; "))}
	ended, err := s.endRound(ctx, round, fallback)
	if err != nil {
		return domain.AssistantToolResult{}, err
	}
	if !ended {
		return s.toolResult(domain.ToolStatusRoundOver, false, assistantOutcome{}), nil
	}
	result.Final = true
	result.Message = fmt.Sprintf("改了 %d 次还不对，这一轮按兜底结束", s.assistant.MaxRetries)
	return result, nil
}

func (s *Store) toolResult(status string, final bool, outcome assistantOutcome) domain.AssistantToolResult {
	result := domain.AssistantToolResult{Status: status, Message: s.assistant.Statuses[status], Final: final, Reasons: outcome.reasons,
		Title: outcome.title}
	if outcome.count != nil {
		result.Count = *outcome.count
	}
	return result
}

// endRound ends round with outcome, and reports whether it did.
func (s *Store) endRound(ctx context.Context, round db.AssistantRoundRow, outcome assistantOutcome) (bool, error) {
	end := db.AssistantEnd{Intent: outcome.intent, Query: outcome.query, ResultCount: outcome.count, Error: outcome.problem,
		Unavailable: outcome.unavailable, Ended: s.now()}
	end.Took = end.Ended.Sub(round.Created)
	if outcome.reply.Kind != "" {
		encoded, err := json.Marshal(outcome.reply)
		if err != nil {
			return false, err
		}
		end.Reply = string(encoded)
	}
	return s.db.EndAssistantRound(ctx, round.ID, end)
}

// shotInfo is 问素材 (决策 4) on the slot the round was registered with:
// the shot's facts as the film has it now. Without a slot there is no shot
// to ask about, and trying again changes nothing: fallback, final; so too
// for a shot that cannot be read now, as the sample's, whose film is not
// VideoCut's yet (#852, G7), or one gone since the round began. The model
// is told only that it was answered (决策 8).
func shotInfo(ctx context.Context, s *Store, round db.AssistantRoundRow, _ map[string]any) assistantOutcome {
	if round.Slot == nil {
		return assistantOutcome{status: domain.ToolStatusUnavailable, intent: domain.AssistantFallback,
			reply: domain.AssistantReply{Kind: domain.AssistantFallback}, problem: "no slot"}
	}
	facts, problem, err := s.shotFacts(ctx, round.Owner, round.ProjectID, *round.Slot)
	if err != nil {
		s.logger.WarnContext(ctx, "the assistant could not read a shot", "project", round.ProjectID, "slot", *round.Slot, "error", err)
		problem = err.Error()
	}
	if problem != "" {
		return assistantOutcome{status: domain.ToolStatusUnavailable, intent: domain.AssistantAnswer,
			reply: domain.AssistantReply{Kind: domain.AssistantFallback}, problem: problem}
	}
	return assistantOutcome{status: domain.ToolStatusAccepted, intent: domain.AssistantAnswer,
		reply: domain.AssistantReply{Kind: domain.AssistantAnswer, Answer: &facts}}
}

// shotFacts are the facts of owner's project id's shot slot (PRD M8-5):
// when its video was taken, how long the whole video is and its size, and
// what analysis saw in the shot's seconds. problem says why there are none
// for a reason the member's project gives, err for VideoCut's own.
func (s *Store) shotFacts(ctx context.Context, owner, id string, slot int) (domain.AssistantShotFacts, string, error) {
	if id == VenusSampleID {
		return domain.AssistantShotFacts{}, "the sample's film is not VideoCut's yet", nil
	}
	timeline, err := s.VenusTimeline(ctx, owner, id)
	switch {
	case errors.Is(err, domain.ErrNotFound), errors.Is(err, domain.ErrProjectState):
		return domain.AssistantShotFacts{}, "no film to read: " + err.Error(), nil
	case err != nil:
		return domain.AssistantShotFacts{}, "", err
	case slot > len(timeline.Shots):
		return domain.AssistantShotFacts{}, fmt.Sprintf("slot %d past the film's %d shots", slot, len(timeline.Shots)), nil
	}
	shot := timeline.Shots[slot-1]
	facts := domain.AssistantShotFacts{Slot: slot, TakenAt: shot.TakenAt}
	if shot.SourceDuration > 0 {
		facts.SourceDuration = &shot.SourceDuration
	}
	project, err := s.liveVenus(ctx, s.db, owner, id)
	if err != nil {
		return domain.AssistantShotFacts{}, "", err
	}
	for _, file := range project.files {
		if file.AssetID == "" || file.AssetID != shot.AssetID {
			continue
		}
		if file.Width != nil && file.Height != nil {
			facts.Width, facts.Height = *file.Width, *file.Height
		}
		if taken, err := time.Parse(time.RFC3339, file.TakenAt); facts.TakenAt == nil && err == nil {
			facts.TakenAt = &taken
		}
		if facts.SourceDuration == nil && file.Duration != nil && *file.Duration > 0 {
			facts.SourceDuration = file.Duration
		}
	}
	facts.Description = s.beatDescription(ctx, id, shot.Beat)
	return facts, "", nil
}

// beatDescription is what analysis saw at beat, as the card it is of
// describes it in the project's latest job's catalog; "" where none does.
func (s *Store) beatDescription(ctx context.Context, id, beat string) string {
	cardID, n, ok := domain.SplitBeat(beat)
	if !ok {
		return ""
	}
	jobID, _, err := s.db.LatestVenusJob(ctx, id)
	if err != nil {
		return ""
	}
	kept, err := s.db.DoneCatalog(ctx, jobID)
	if err != nil {
		return ""
	}
	var catalog catalogResult
	if json.Unmarshal([]byte(kept), &catalog) != nil {
		return ""
	}
	var about cardAbout
	if card, ok := catalog.Cards[cardID]; !ok || json.Unmarshal(card.Answer, &about) != nil || n < 1 || n > len(about.Beats) {
		return ""
	}
	return strings.TrimSpace(about.Beats[n-1].What)
}

// fixedReply is 不支持, 指路 and 兜底: the schema already paired kind,
// category and effect.
func fixedReply(_ context.Context, _ *Store, _ db.AssistantRoundRow, arguments map[string]any) assistantOutcome {
	kind, _ := arguments["kind"].(string)
	category, _ := arguments["category"].(string)
	effect, _ := arguments["effect"].(string)
	intent := kind
	if category != "" {
		intent += ":" + category
	}
	return assistantOutcome{status: domain.ToolStatusAccepted, intent: intent,
		reply: domain.AssistantReply{Kind: kind, Category: category, Effect: effect}}
}

// EndAssistantRound ends owner's round of token with what the caller saw: the model
// finished, maybe without calling a tool (fallback), or could not be used,
// for reason. A round a tool already settled keeps its reply; one that ended
// another way answers the same again.
func (s *Store) EndAssistantRound(ctx context.Context, owner, token string, finished bool, reason string) (AssistantEnded, error) {
	if s.assistant == nil {
		return AssistantEnded{}, domain.ErrAssistantUnavailable
	}
	if token == "" || len(token) > 64 || finished == (reason != "") || reason != "" && !assistantReason.MatchString(reason) {
		return AssistantEnded{}, domain.ErrInvalid
	}
	round, err := s.db.AssistantRoundByToken(ctx, hashToken(token))
	if errors.Is(err, db.ErrNotFound) || err == nil && round.Owner != owner {
		return AssistantEnded{}, domain.ErrNotFound
	}
	if err != nil {
		return AssistantEnded{}, err
	}
	if !round.Ended {
		outcome := assistantOutcome{unavailable: reason}
		if finished {
			outcome = assistantOutcome{status: domain.ToolStatusAccepted, intent: domain.AssistantFallback,
				reply: domain.AssistantReply{ID: round.ID, Kind: domain.AssistantFallback}, problem: assistantNoTool}
		}
		if _, err := s.endRound(ctx, round, outcome); err != nil {
			return AssistantEnded{}, err
		}
		if round, err = s.db.AssistantMessage(ctx, round.ID); err != nil {
			return AssistantEnded{}, err
		}
	}
	return endedOf(round)
}

func endedOf(round db.AssistantRoundRow) (AssistantEnded, error) {
	ended := AssistantEnded{MessageID: round.ID}
	if round.Reply != nil {
		ended.Reply = &domain.AssistantReply{}
		if err := json.Unmarshal([]byte(*round.Reply), ended.Reply); err != nil {
			return AssistantEnded{}, fmt.Errorf("message %s reply: %w", round.ID, err)
		}
	}
	return ended, nil
}

// AskAssistant answers owner's sentence on project id as anas-api will
// (12e): it registers the round, asks the model, and ends the round with
// what the model did. Without a model, or with one that cannot be used,
// the round is kept and the answer is domain.ErrAssistantUnavailable.
func (s *Store) AskAssistant(ctx context.Context, owner, id, text string, slot *int) (domain.AssistantReply, error) {
	round, err := s.RegisterRound(ctx, owner, id, text, slot, nil)
	if err != nil {
		return domain.AssistantReply{}, err
	}
	reason := assistantNoModel
	if s.assistantModel != nil {
		asking, cancel := context.WithTimeout(ctx, AssistantModelTimeout)
		call := func(ctx context.Context, name string, arguments json.RawMessage) (domain.AssistantToolResult, error) {
			return s.CallAssistantTool(ctx, owner, name, arguments)
		}
		err := s.assistantModel.Ask(asking, AssistantPrompt{Token: round.Token, Text: text}, call)
		cancel()
		var unavailable domain.AssistantUnavailableError
		switch {
		case err == nil:
			reason = ""
		case errors.As(err, &unavailable) && assistantReason.MatchString(unavailable.Reason):
			reason = unavailable.Reason
		case errors.Is(err, context.DeadlineExceeded):
			reason = assistantTimedOut
		default:
			s.logger.WarnContext(ctx, "the assistant's model failed", "error", err)
			reason = assistantModelFail
		}
	}
	// The page may have given up; the round is kept all the same.
	ended, err := s.EndAssistantRound(context.WithoutCancel(ctx), owner, round.Token, reason == "", reason)
	if err != nil {
		return domain.AssistantReply{}, err
	}
	if ended.Reply == nil {
		return domain.AssistantReply{}, domain.ErrAssistantUnavailable
	}
	return *ended.Reply, nil
}

// SweepAssistant ends the rounds nobody ended in time, as timed out:
// anas-api stopped before it could (决策 2).
func (s *Store) SweepAssistant(ctx context.Context) error {
	ids, err := s.db.ExpiredAssistantRounds(ctx, s.now())
	if err != nil {
		return err
	}
	for _, id := range ids {
		round, err := s.db.AssistantMessage(ctx, id)
		if errors.Is(err, db.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if _, err := s.endRound(ctx, round, assistantOutcome{unavailable: assistantTimedOut}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) sweepAssistantEvery(ctx context.Context) {
	ticker := time.NewTicker(AssistantRoundTimeout)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := s.SweepAssistant(ctx); err != nil && ctx.Err() == nil {
				s.logger.WarnContext(ctx, "sweeping the assistant's rounds failed", "error", err)
			}
		}
	}
}

// RateAssistantReply keeps owner's rating of reply messageID on project id
// (M8-7), the latest counting; none takes it back. The sample takes them
// too, each member's on their own replies.
func (s *Store) RateAssistantReply(ctx context.Context, owner, id, messageID string, rating domain.AssistantRating) error {
	if _, err := s.VenusProject(ctx, owner, id); err != nil {
		return err
	}
	if !validRating(rating) {
		return domain.ErrInvalid
	}
	message, err := s.db.AssistantMessage(ctx, messageID)
	if errors.Is(err, db.ErrNotFound) || err == nil && (message.ProjectID != id || message.Owner != owner || message.Reply == nil) {
		return domain.ErrNotFound
	}
	if err != nil {
		return err
	}
	if rating.Rating == "none" {
		return s.db.DeleteAssistantRating(ctx, messageID)
	}
	reasons, err := json.Marshal(append([]string{}, rating.Reasons...))
	if err != nil {
		return err
	}
	return s.db.SetAssistantRating(ctx, db.AssistantRatingRow{MessageID: messageID, ProjectID: id, Rating: rating.Rating,
		Reasons: string(reasons), Text: rating.Text, Updated: s.now()})
}

func validRating(rating domain.AssistantRating) bool {
	if !slices.Contains([]string{"up", "down", "none"}, rating.Rating) || utf8.RuneCountInString(rating.Text) > maxRatingText ||
		!utf8.ValidString(rating.Text) || len(rating.Reasons) > maxRatingReasons {
		return false
	}
	seen := map[string]bool{}
	for _, reason := range rating.Reasons {
		if !slices.Contains(ratingReasons, reason) || seen[reason] {
			return false
		}
		seen[reason] = true
	}
	return true
}
