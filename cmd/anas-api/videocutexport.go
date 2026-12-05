package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/zhongwater123/A-NAS/internal/envconfig"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
)

// videoCutExportCommand writes one table VideoCut keeps for the product as
// CSV to standard output, read from the store ANAS_VIDEOCUT_ROOT names while
// the service runs (docs/architecture/venus-cut.md#7-埋点与存档的-csv):
//
//	sudo -u a-nas-videocut /usr/lib/a-nas/anas-api videocut-export events > events.csv
const videoCutExportCommand = "videocut-export"

func runVideoCutExport(args []string, stdout, stderr io.Writer) error {
	if len(args) != 1 {
		return errors.Join(errors.New("name one table to export"), writeVideoCutExportUsage(stderr))
	}
	config, err := loadVideoCutServiceConfig(envconfig.Environment())
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := app.WriteCSV(ctx, config.Root, args[0], stdout); err != nil {
		return errors.Join(err, writeVideoCutExportUsage(stderr))
	}
	return nil
}

// writeVideoCutExportUsage writes the command's usage, with the tables, to stderr.
func writeVideoCutExportUsage(stderr io.Writer) error {
	_, err := io.WriteString(stderr, videoCutExportUsage())
	return err
}

func videoCutExportUsage() string {
	var usage strings.Builder
	usage.WriteString("usage: anas-api " + videoCutExportCommand + " <table> > table.csv\n")
	for _, table := range app.CSVTables {
		fmt.Fprintf(&usage, "  %-12s %s\n", table.Name, table.About)
	}
	return usage.String()
}
