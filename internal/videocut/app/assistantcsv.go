package app

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// The assistant's tables (决策 5, A7): the sentences, a row each that
// ended, the ratings and the tool calls, joined to them by message_id. Who said it is not
// written (PRD M8-7: 不记用户，只记作品).

func nullInt(value *int64) string {
	if value == nil {
		return ""
	}
	return strconv.FormatInt(*value, 10)
}

func writeAssistantMessagesCSV(ctx context.Context, database *db.DB, out *csv.Writer) error {
	if err := out.Write([]string{"message_id", "project_id", "created_at", "text", "slot", "intent", "reply_kind", "reply", "query",
		"result_count", "error", "unavailable_reason", "versions", "duration_ms", "timings"}); err != nil {
		return err
	}
	return database.EachAssistantRecord(ctx, func(r db.AssistantRecord) error {
		kind, reply := "", ""
		if r.Reply != nil {
			reply = *r.Reply
			var parsed struct {
				Kind string `json:"kind"`
			}
			if err := json.Unmarshal([]byte(reply), &parsed); err != nil {
				return err
			}
			kind = parsed.Kind
		}
		return out.Write([]string{r.ID, r.ProjectID, r.Created, csvText(r.Text), nullInt(r.Slot), r.Intent, kind, reply, csvText(r.Query),
			nullInt(r.ResultCount), csvText(r.Error), r.Unavailable, r.Versions, nullInt(r.DurationMS), r.Timings})
	})
}

// writeAssistantToolCallsCSV writes every tool call of the ended sentences
// (#887 12e): how many a sentence took, with what arguments, what each
// answered and when, by message_id.
func writeAssistantToolCallsCSV(ctx context.Context, database *db.DB, out *csv.Writer) error {
	if err := out.Write([]string{"message_id", "seq", "name", "arguments", "status", "final", "arrived_at", "returned_at"}); err != nil {
		return err
	}
	return database.EachAssistantToolCall(ctx, func(r db.AssistantToolCallRow, seq int, arrived, returned string) error {
		return out.Write([]string{r.MessageID, strconv.Itoa(seq), r.Name, csvText(r.Arguments), r.Status, strconv.FormatBool(r.Final), arrived, returned})
	})
}

func writeAssistantRatingsCSV(ctx context.Context, database *db.DB, out *csv.Writer) error {
	if err := out.Write([]string{"message_id", "project_id", "rating", "reasons", "text", "updated_at"}); err != nil {
		return err
	}
	return database.EachAssistantRating(ctx, func(r db.AssistantRatingRow, updated string) error {
		var reasons []string
		if err := json.Unmarshal([]byte(r.Reasons), &reasons); err != nil {
			return err
		}
		return out.Write([]string{r.MessageID, r.ProjectID, r.Rating, strings.Join(reasons, "|"), csvText(r.Text), updated})
	})
}
