package app

import (
	"bufio"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"strconv"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// The records VideoCut keeps for the product, exported as CSV by a command
// rather than a page (docs/specs/venus.md#埋点, T4): `anas-api videocut-export
// <table>` writes one table to its standard output
// (docs/architecture/venus-cut.md#7-埋点与存档的-csv).

// CSVTable is one table the export writes.
type CSVTable struct {
	// Name is the command's argument.
	Name string
	// About is a line of the command's usage.
	About string
	// Write writes the table's header and rows from database.
	Write func(ctx context.Context, database *db.DB, out *csv.Writer) error
}

// CSVTables are the tables the export writes; each kind of record kept for
// the product adds one.
var CSVTables = []CSVTable{
	{Name: "events", About: "the film page's events (#877)", Write: writeVenusEventsCSV},
	{Name: "assistant-messages", About: "the film page assistant's sentences and replies (#887)", Write: writeAssistantMessagesCSV},
	{Name: "assistant-ratings", About: "the 赞 and 踩 of the assistant's replies, by message_id (#887)", Write: writeAssistantRatingsCSV},
	{Name: "assistant-tool-calls", About: "every tool call of the assistant's sentences, by message_id (#887)", Write: writeAssistantToolCallsCSV},
}

// WriteCSV writes table name of the database in root to out, reading it as
// the VideoCut service left it while the service runs (db.OpenReadOnly).
// The file begins with UTF-8's byte order mark, by which spreadsheets tell
// the members' Chinese apart from their own code page.
func WriteCSV(ctx context.Context, root, name string, out io.Writer) error {
	var table *CSVTable
	for i := range CSVTables {
		if CSVTables[i].Name == name {
			table = &CSVTables[i]
		}
	}
	if table == nil {
		return fmt.Errorf("no table %q to export", name)
	}
	database, err := db.OpenReadOnly(root)
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()
	buffered := bufio.NewWriter(out)
	if _, err := buffered.WriteString("\xef\xbb\xbf"); err != nil {
		return err
	}
	writer := csv.NewWriter(buffered)
	if err := table.Write(ctx, database, writer); err != nil {
		return err
	}
	writer.Flush()
	if err := writer.Error(); err != nil {
		return err
	}
	return buffered.Flush()
}

// writeVenusEventsCSV writes an event a row: who sent it for which work, in
// which batch, what and when, which of the work's exports it belongs to
// (counted now from the kept starts, excluding reused ones), and then a
// column for each field any event has (data.<field>), empty where the event
// has none, so a field the page adds needs no change here.
func writeVenusEventsCSV(ctx context.Context, database *db.DB, out *csv.Writer) error {
	fields, err := database.VenusEventFields(ctx)
	if err != nil {
		return err
	}
	header := []string{"project_id", "user_id", "request_key", "position", "name", "at", "received_at", "export_number"}
	fixed := len(header)
	for _, field := range fields {
		header = append(header, "data."+field)
	}
	if err := out.Write(header); err != nil {
		return err
	}
	row := make([]string, len(header))
	return database.EachVenusEvent(ctx, venusExportStart, venusExportEvents, venusExportReused, func(event db.VenusEventRecord) error {
		number := ""
		if event.ExportNumber > 0 {
			number = strconv.Itoa(event.ExportNumber)
		}
		copy(row, []string{event.Project, event.Owner, csvText(event.RequestKey), strconv.Itoa(event.Position), event.Name,
			sqlitedb.FormatTime(event.At), sqlitedb.FormatTime(event.Received), number})
		var data map[string]json.RawMessage
		if err := json.Unmarshal([]byte(event.Data), &data); err != nil {
			return err
		}
		for i, field := range fields {
			row[fixed+i] = csvValue(data[field])
		}
		return out.Write(row)
	})
}

// csvValue is a field's value as a cell: text as it is, a number or yes and
// no as JSON writes them, nothing for none.
func csvValue(value json.RawMessage) string {
	var text string
	if json.Unmarshal(value, &text) == nil {
		return csvText(text)
	}
	return string(value)
}

// csvText is text a member or a page wrote, as a cell a spreadsheet shows
// rather than runs: one beginning as a formula does (=, +, -, @, a tab or a
// carriage return, or their full-width forms) gets a leading apostrophe,
// which spreadsheets take as "text" (CSV injection, OWASP). Numbers, ids
// and times are written as they are, so a -3 stays a number.
func csvText(text string) string {
	if text == "" {
		return text
	}
	switch []rune(text)[0] {
	case '=', '+', '-', '@', '\t', '\r', '＝', '＋', '－', '＠':
		return "'" + text
	}
	return text
}
