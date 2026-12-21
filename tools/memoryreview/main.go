// Command memoryreview exports the stories on trial for their owner review
// (docs/architecture/photo-memories.md#第-11-步主人评审): the people-and-pets
// and theme stories that each library trying them showed its reviewer since
// a day, as the app showed them, with the originals of their photos.
//
// It changes nothing in the library: the Catalog is copied (VACUUM INTO) into
// a private temporary directory, opened there and deleted afterwards, and the
// originals are read from the library's objects. Members' data is root's
// alone on a NAS, so it runs as root there:
//
//	memoryreview -root /srv/a-nas/data/photos -since 2027-01-01 -out /root/memory-review
//
// A private library is reviewed by its owner. The shared library is reviewed
// by an administrator, whose user ID -shared-reviewer gives; without it the
// shared library is left out. The output directory, readable by the caller
// alone, gets review.json and the originals under photos/;
// `python -m eval.memories_review nas` turns them into review pages.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// catalogFile is the Catalog's name under the library root (photos.Open).
const catalogFile = "catalog.db"

type options struct {
	root, out, sharedReviewer string
	since                     memories.Date
}

// Export is review.json.
type Export struct {
	Since      string    `json:"since"`
	ExportedAt time.Time `json:"exportedAt"`
	Libraries  []Library `json:"libraries"`
	Memories   []Memory  `json:"memories"`
}

// Library is a library on trial: who reviews it, how many memories it
// showed them, or why it is left out.
type Library struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Reviewer string `json:"reviewer,omitempty"`
	Memories int    `json:"memories"`
	Skipped  string `json:"skipped,omitempty"`
}

// Memory is one memory as its reviewer saw it.
type Memory struct {
	LibraryID   string  `json:"libraryId"`
	Key         string  `json:"key"`
	Kind        string  `json:"kind"`
	Day         string  `json:"day"`
	Title       string  `json:"title"`
	Why         string  `json:"why"`
	TitleSource string  `json:"titleSource"`
	CoverID     string  `json:"coverId"`
	Photos      []Photo `json:"photos"`
}

// Photo is a photo of a memory; File is its original under the output
// directory.
type Photo struct {
	ID        string     `json:"id"`
	Object    string     `json:"object"`
	MediaType string     `json:"mediaType"`
	TakenAt   *time.Time `json:"takenAt,omitempty"`
	File      string     `json:"file"`
}

func main() {
	var o options
	var since string
	flag.StringVar(&o.root, "root", "/srv/a-nas/data/photos", "the photo library root (ANAS_PHOTOS_ROOT)")
	flag.StringVar(&since, "since", "", "the first day whose stories to export, YYYY-MM-DD (required)")
	flag.StringVar(&o.out, "out", "", "a new directory for review.json and the photos (required)")
	flag.StringVar(&o.sharedReviewer, "shared-reviewer", "", "the user ID of the administrator who reviews the shared library")
	flag.Parse()
	day, err := time.Parse(time.DateOnly, since)
	if err != nil || o.out == "" || flag.NArg() > 0 {
		flag.Usage()
		os.Exit(2)
	}
	o.since = memories.DateOf(day)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err = run(ctx, o, os.Stdout)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "memoryreview:", err)
		os.Exit(1)
	}
}

// run exports into o.out, which it makes; when it fails, nothing of the
// members' is left there.
func run(ctx context.Context, o options, stdout io.Writer) (err error) {
	library, err := os.OpenRoot(o.root)
	if err != nil {
		return err
	}
	defer func() { _ = library.Close() }()
	if err := os.Mkdir(o.out, 0o700); err != nil {
		return fmt.Errorf("the output directory must be new: %w", err)
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.RemoveAll(o.out))
		}
	}()
	if err := os.Mkdir(filepath.Join(o.out, "photos"), 0o700); err != nil {
		return err
	}
	work, err := os.MkdirTemp("", "memoryreview-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(work)) }()
	if err := snapshot(ctx, filepath.Join(o.root, catalogFile), filepath.Join(work, catalogFile)); err != nil {
		return fmt.Errorf("copy the Catalog: %w", err)
	}
	service, err := photos.Open(work, photos.Options{})
	if err != nil {
		return err
	}
	defer func() { _ = service.Close() }()
	export, err := collect(ctx, service, o)
	if err != nil {
		return err
	}
	copied := map[string]bool{}
	for i := range export.Memories {
		for j := range export.Memories[i].Photos {
			photo := &export.Memories[i].Photos[j]
			name := filepath.Join("photos", photo.Object+extension(photo.MediaType))
			if !copied[photo.Object] {
				if err := copyObject(library, photo.File, photo.Object, filepath.Join(o.out, name)); err != nil {
					return err
				}
				copied[photo.Object] = true
			}
			photo.File = filepath.ToSlash(name)
		}
	}
	data, err := json.MarshalIndent(export, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(o.out, "review.json"), append(data, '\n'), 0o600); err != nil {
		return err
	}
	for _, lib := range export.Libraries {
		line := fmt.Sprintf("%s %s: %d memories for %s", lib.Kind, lib.ID, lib.Memories, lib.Reviewer)
		if lib.Skipped != "" {
			line = fmt.Sprintf("%s %s: left out, %s", lib.Kind, lib.ID, lib.Skipped)
		}
		if _, err := fmt.Fprintln(stdout, line); err != nil {
			return err
		}
	}
	_, err = fmt.Fprintf(stdout, "%d photos in %s\n", len(copied), o.out)
	return err
}

// snapshot copies a live SQLite database, read-only, into a new file.
func snapshot(ctx context.Context, from, to string) error {
	db, err := sqlitedb.OpenReadOnly(from)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx, "VACUUM INTO ?", to)
	return errors.Join(err, db.Close())
}

// collect reads the memories on trial of every library trying them.
func collect(ctx context.Context, service *photos.Service, o options) (Export, error) {
	libs, err := service.TrialLibraries(ctx)
	if err != nil {
		return Export{}, err
	}
	export := Export{Since: o.since.Format(time.DateOnly), ExportedAt: time.Now().UTC(), Libraries: []Library{},
		Memories: []Memory{}}
	for _, lib := range libs {
		entry := Library{ID: lib.ID, Kind: string(lib.Kind)}
		p := photos.Principal{UserID: lib.Owner}
		if lib.Kind == photos.LibraryKindShared {
			p = photos.Principal{UserID: o.sharedReviewer, Admin: true}
		}
		if p.UserID == "" {
			entry.Skipped = "no -shared-reviewer"
			export.Libraries = append(export.Libraries, entry)
			continue
		}
		entry.Reviewer = p.UserID
		found, err := service.ReviewMemories(ctx, p, lib.ID, o.since)
		if err != nil {
			return Export{}, fmt.Errorf("library %s: %w", lib.ID, err)
		}
		for _, m := range found {
			memory := Memory{LibraryID: m.LibraryID, Key: m.Key, Kind: m.Kind, Day: m.Day, Title: m.Title, Why: m.Why,
				TitleSource: m.TitleSource, CoverID: m.CoverID, Photos: []Photo{}}
			for _, photo := range m.Photos {
				memory.Photos = append(memory.Photos, Photo{ID: photo.ID, Object: photo.Object, MediaType: photo.MediaType,
					TakenAt: photo.TakenAt, File: photo.File})
			}
			export.Memories = append(export.Memories, memory)
		}
		entry.Memories = len(found)
		export.Libraries = append(export.Libraries, entry)
	}
	return export, nil
}

// copyObject copies an original out of the library, checking that it is
// still the content object it is named for.
func copyObject(library *os.Root, file, object, to string) error {
	in, err := library.Open(file)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	sum := sha256.New()
	_, err = io.Copy(io.MultiWriter(out, sum), in)
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != object {
		return fmt.Errorf("%s holds %s, not the object it is named for", file, got)
	}
	return nil
}

// extension names an original's format for the tools that read the review.
func extension(mediaType string) string {
	switch mediaType {
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/heic", "image/heif":
		return ".heic"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	}
	return ""
}
