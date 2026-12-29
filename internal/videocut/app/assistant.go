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

// AssistantToolTable is the table of the film page's tools, which the MCP
// server lists to the model (决策 2: the one source); ErrAssistantUnavailable
// while VideoCut has none.
func (s *Store) AssistantToolTable() (domain.AssistantTools, error) {
	if s.assistant == nil {
		return domain.AssistantTools{}, domain.ErrAssistantUnavailable
	}
	return s.assistant.AssistantTools, nil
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
	encoded, err := json.Marshal(versions)
	if err != nil {
		return AssistantRound{}, err
	}
	var round AssistantRound
	// The project is read and the round kept in one transaction (#896
	// review): a project deleted in between leaves no round behind.
	err = s.db.Update(ctx, func(tx *db.Tx) error {
		if err := s.roundCheck(ctx, tx, owner, id, slot); err != nil {
			return err
		}
		now := s.now()
		round = AssistantRound{Token: newToken(), MessageID: newID("message"), ExpiresAt: now.Add(AssistantRoundTimeout)}
		row := db.AssistantMessageRow{ID: round.MessageID, ProjectID: id, Owner: owner, Text: text, TokenHash: hashToken(round.Token),
			Expires: round.ExpiresAt, Created: now, Versions: string(encoded), Slot: slot}
		return tx.InsertAssistantMessage(ctx, row)
	})
	if err != nil {
		return AssistantRound{}, err
	}
	return round, nil
}

// roundCheck checks, in tx, that owner's project id takes a round: its film
// is made and not being exported, and slot is one of its shots.
func (s *Store) roundCheck(ctx context.Context, tx *db.Tx, owner, id string, slot *int) error {
	if id == VenusSampleID {
		// The sample's slots are checked against its installed timeline (#852,
		// G7), as a project's against its own: 404 when none is installed. The
		// page sends a slot with every sentence, so a sample without its
		// videos.json is not refused here: only 问素材 is unavailable on it.
		if slot == nil {
			return nil
		}
		timeline, err := s.sampleTimelineAnswer()
		if err != nil {
			return err
		}
		if *slot > len(timeline.Shots) {
			return domain.ErrInvalid
		}
		return nil
	}
	project, err := s.liveVenus(ctx, tx, owner, id)
	if err != nil {
		return err
	}
	if state := project.answer().State; state != domain.VenusReady && state != domain.VenusExported {
		return domain.ErrProjectState
	}
	if slot == nil {
		return nil
	}
	kept, err := s.readVenusTimeline(ctx, tx, owner, id, domain.VenusReady, domain.VenusExported)
	if err != nil {
		return err
	}
	if *slot > len(kept.timeline.Shots) {
		return domain.ErrInvalid
	}
	return nil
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
	arrived := s.now()
	result, err := s.answerTool(ctx, round, name, arguments)
	if err != nil {
		return domain.AssistantToolResult{}, err
	}
	// Kept before the answer leaves: anas-api reads the round once Hermes
	// says the call is done.
	call := db.AssistantToolCallRow{MessageID: round.ID, Name: name, Arguments: withoutToken(arguments), Status: result.Status,
		Final: result.Final, Arrived: arrived, Returned: s.now()}
	if err := s.db.InsertAssistantToolCall(ctx, call); err != nil {
		return domain.AssistantToolResult{}, err
	}
	return result, nil
}

// answerTool answers a call of tool name on round, which is owner's.
func (s *Store) answerTool(ctx context.Context, round db.AssistantRoundRow, name string, arguments json.RawMessage) (domain.AssistantToolResult, error) {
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

// maxKeptArguments bounds a tool call's arguments as kept.
const maxKeptArguments = 2 << 10

// withoutToken is a call's arguments as kept: the token is the round's
// secret, the rest as the model wrote them, cut short past maxKeptArguments.
func withoutToken(arguments json.RawMessage) string {
	var fields map[string]json.RawMessage
	kept := string(arguments)
	if json.Unmarshal(arguments, &fields) == nil && fields != nil {
		delete(fields, "token")
		if encoded, err := json.Marshal(fields); err == nil {
			kept = string(encoded)
		}
	} else {
		kept = `"not an object"`
	}
	if len(kept) > maxKeptArguments {
		// Still JSON: the start, as a string.
		encoded, _ := json.Marshal(strings.ToValidUTF8(kept[:maxKeptArguments], ""))
		kept = string(encoded)
	}
	return kept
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
// for a shot that cannot be read now, as one gone since the round began or
// the sample's when none is installed. The model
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
	if id == VenusSampleID {
		return s.sampleShotFacts(facts, shot.AssetID)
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
	facts.Description = s.beatDescription(ctx, project, id, shot.Beat)
	return facts, "", nil
}

// sampleShotFacts are facts, of a shot of the sample's, with its video's
// size and, where the timeline has none, when it was taken and how long it
// is, from the installed videos.json. The sample has no analysis, so no
// description: M8-5 then answers the date and length alone. A sample whose
// videos.json is missing, installed in part, is no film to read, as none is.
func (s *Store) sampleShotFacts(facts domain.AssistantShotFacts, assetID string) (domain.AssistantShotFacts, string, error) {
	videos, err := s.sampleVideos()
	switch {
	case errors.Is(err, domain.ErrNotFound):
		return domain.AssistantShotFacts{}, "no film to read: " + err.Error(), nil
	case err != nil:
		return domain.AssistantShotFacts{}, "", err
	}
	for _, video := range videos {
		if video.AssetID != assetID {
			continue
		}
		if video.Width != nil && video.Height != nil {
			facts.Width, facts.Height = *video.Width, *video.Height
		}
		if facts.TakenAt == nil {
			facts.TakenAt = video.TakenAt
		}
		if facts.SourceDuration == nil && video.Duration != nil && *video.Duration > 0 {
			facts.SourceDuration = video.Duration
		}
	}
	return facts, "", nil
}

// beatDescription is what analysis saw at beat, as the card it is of
// describes it: in what the project's latest job read, or since, in the
// photo library; "" where none does, or not yet.
func (s *Store) beatDescription(ctx context.Context, project *venusProject, id, beat string) string {
	cardID, n, ok := domain.SplitBeat(beat)
	if !ok {
		return ""
	}
	generated, err := s.venusGenerated(ctx, project, id)
	if err != nil || generated == nil {
		return ""
	}
	video := generated.in.Cards[cardID].Video
	cards := s.describeFootage(ctx, project.row.GrantID, generated.in, generated.videos, func(v videoHead) bool { return v.AssetID == video })
	var about cardAbout
	if card, ok := cards[cardID]; !ok || json.Unmarshal(card.Answer, &about) != nil || n < 1 || n > len(about.Beats) {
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

// AssistantClientTimes are when the caller of the model reached the
// member's instance (T1) and handed it the prompt (T2), as anas-api saw
// them; either may be missing, as when the instance could not be reached.
type AssistantClientTimes struct {
	Connected *time.Time `json:"connected,omitempty"`
	Submitted *time.Time `json:"submitted,omitempty"`
}

// AssistantTimings are when the parts of a round happened, in milliseconds
// after it was registered (T0): anas-api reached the instance (T1) and
// handed it the prompt (T2), the first tool call came (T3), the call that
// settled the round, or the last call when none did, was answered (T4), and
// the round ended at anas-api (T5, 决策 6: when anas-api ended it, as the
// page has its reply; a round nobody ended, when VideoCut timed it out). Calls counts the tool calls; what each was is kept
// beside the round (assistant_tool_calls).
type AssistantTimings struct {
	Connected    *int64 `json:"connected,omitempty"`
	Submitted    *int64 `json:"submitted,omitempty"`
	ToolArrived  *int64 `json:"toolArrived,omitempty"`
	ToolReturned *int64 `json:"toolReturned,omitempty"`
	Ended        *int64 `json:"ended,omitempty"`
	Calls        int    `json:"calls"`
}

// clientTimesWindow bounds the times anas-api reports: its clock is the
// device's, as VideoCut's.
const clientTimesWindow = time.Hour

// EndAssistantRound ends owner's round of token with what the caller saw: the model
// finished, maybe without calling a tool (fallback), or could not be used,
// for reason; times are when the caller reached the instance and handed it
// the prompt. A round a tool already settled keeps its reply; one that ended
// another way answers the same again. Either way its timings are kept.
func (s *Store) EndAssistantRound(ctx context.Context, owner, token string, finished bool, reason string, times AssistantClientTimes) (AssistantEnded, error) {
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
	for _, at := range []*time.Time{times.Connected, times.Submitted} {
		if at != nil && (at.Before(round.Created.Add(-clientTimesWindow)) || at.After(round.Created.Add(clientTimesWindow))) {
			return AssistantEnded{}, domain.ErrInvalid
		}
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
	if err := s.keepTimings(ctx, round, times, s.now()); err != nil {
		return AssistantEnded{}, err
	}
	return endedOf(round)
}

// keepTimings keeps the timings of the round, ended at ended, with times
// from the caller of the model.
func (s *Store) keepTimings(ctx context.Context, round db.AssistantRoundRow, times AssistantClientTimes, ended time.Time) error {
	calls, err := s.db.AssistantToolCalls(ctx, round.ID)
	if err != nil {
		return err
	}
	since := func(at time.Time) *int64 {
		ms := at.Sub(round.Created).Milliseconds()
		return &ms
	}
	timings := AssistantTimings{Calls: len(calls)}
	if times.Connected != nil {
		timings.Connected = since(*times.Connected)
	}
	if times.Submitted != nil {
		timings.Submitted = since(*times.Submitted)
	}
	if len(calls) > 0 {
		timings.ToolArrived = since(calls[0].Arrived)
		returned := calls[len(calls)-1].Returned
		if i := slices.IndexFunc(calls, func(call db.AssistantToolCallRow) bool { return call.Final }); i >= 0 {
			returned = calls[i].Returned
		}
		timings.ToolReturned = since(returned)
	}
	timings.Ended = since(ended)
	encoded, err := json.Marshal(timings)
	if err != nil {
		return err
	}
	return s.db.SetAssistantTimings(ctx, round.ID, string(encoded))
}

// AssistantRoundState is a round as it stands, for the caller of the model
// to read after each tool call: whether it ended, and its reply if it has
// one.
type AssistantRoundState struct {
	AssistantEnded
	Ended bool `json:"ended"`
}

// AssistantRoundReply is owner's round of token as it stands: anas-api
// reads it once a tool call is done, and stops the model as soon as the
// round has its reply (决策 2, 只用工具的结果). Reading changes nothing.
func (s *Store) AssistantRoundReply(ctx context.Context, owner, token string) (AssistantRoundState, error) {
	if s.assistant == nil {
		return AssistantRoundState{}, domain.ErrAssistantUnavailable
	}
	if token == "" || len(token) > 64 {
		return AssistantRoundState{}, domain.ErrInvalid
	}
	round, err := s.db.AssistantRoundByToken(ctx, hashToken(token))
	if errors.Is(err, db.ErrNotFound) || err == nil && round.Owner != owner {
		return AssistantRoundState{}, domain.ErrNotFound
	}
	if err != nil {
		return AssistantRoundState{}, err
	}
	ended, err := endedOf(round)
	if err != nil {
		return AssistantRoundState{}, err
	}
	return AssistantRoundState{AssistantEnded: ended, Ended: round.Ended}, nil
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
	ended, err := s.EndAssistantRound(context.WithoutCancel(ctx), owner, round.Token, reason == "", reason, AssistantClientTimes{})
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
		ended, err := s.endRound(ctx, round, assistantOutcome{unavailable: assistantTimedOut})
		if err != nil {
			return err
		}
		if !ended {
			continue
		}
		if round, err = s.db.AssistantMessage(ctx, id); err != nil {
			return err
		}
		if err := s.keepTimings(ctx, round, AssistantClientTimes{}, round.EndedAt); err != nil {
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

// The film page's openings (决策 9): anas-api keeps one conversation of the
// member's planning instance for each opening the page names, and keeps here
// which, so that a restart forgets none and the member's next sentence removes
// those left unused (ADR 0024 decision 10). VideoCut never reaches the
// instance; it only remembers.

var (
	// assistantConversationID is an opening as the page names it
	// (VideoCutAssistantConversationId): opaque, scoped to the member and the
	// project.
	assistantConversationID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
	// assistantStoredSession is a stored conversation of the instance's, as
	// anas-api got it from Hermes.
	assistantStoredSession = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
)

// AssistantConversation is an opening's conversation as kept: its project,
// the page's name for the opening, the instance's stored conversation, and
// when it was last used.
type AssistantConversation struct {
	ProjectID       string    `json:"projectId"`
	ConversationID  string    `json:"conversationId"`
	StoredSessionID string    `json:"storedSessionId"`
	UsedAt          time.Time `json:"usedAt"`
	// LeftAt is when the page left it, its removal having failed; zero
	// while it has not.
	LeftAt time.Time `json:"leftAt,omitzero"`
}

// KeepAssistantConversation keeps that owner's opening conversation of
// project has the instance's stored conversation, used now. The project
// need not be there: the conversation is the member's.
func (s *Store) KeepAssistantConversation(ctx context.Context, owner, project, conversation, stored string) error {
	if project == "" || len(project) > 128 || !assistantConversationID.MatchString(conversation) || !assistantStoredSession.MatchString(stored) {
		return domain.ErrInvalid
	}
	now := s.now()
	return s.db.KeepAssistantConversation(ctx, owner, db.AssistantConversationRow{ProjectID: project, ConversationID: conversation,
		StoredSessionID: stored, Created: now, Used: now})
}

// AssistantConversations are owner's openings' conversations, the least
// recently used first.
func (s *Store) AssistantConversations(ctx context.Context, owner string) ([]AssistantConversation, error) {
	rows, err := s.db.AssistantConversations(ctx, owner)
	if err != nil {
		return nil, err
	}
	out := make([]AssistantConversation, 0, len(rows))
	for _, r := range rows {
		out = append(out, AssistantConversation{ProjectID: r.ProjectID, ConversationID: r.ConversationID, StoredSessionID: r.StoredSessionID, UsedAt: r.Used, LeftAt: r.Left})
	}
	return out, nil
}

// LeaveAssistantConversation notes that the page left owner's opening whose
// stored conversation anas-api could not remove then: the member's next
// sentence removes it, however recently it was used.
func (s *Store) LeaveAssistantConversation(ctx context.Context, owner, stored string) error {
	if !assistantStoredSession.MatchString(stored) {
		return domain.ErrInvalid
	}
	return s.db.LeaveAssistantConversation(ctx, owner, stored, s.now())
}

// ForgetAssistantConversation forgets owner's opening whose stored
// conversation anas-api removed from the instance.
func (s *Store) ForgetAssistantConversation(ctx context.Context, owner, stored string) error {
	if !assistantStoredSession.MatchString(stored) {
		return domain.ErrInvalid
	}
	return s.db.ForgetAssistantConversation(ctx, owner, stored)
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
