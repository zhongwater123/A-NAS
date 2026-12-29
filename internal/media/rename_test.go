package media

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// sharedFiles lists the shared space's files below a folder.
func (e *testEnv) sharedFiles(folder string) []string {
	var names []string
	for _, entry := range must(e.files.Tree(e.ctx, e.admin, e.shared.ID, "")) {
		if name, ok := strings.CutPrefix(entry.Path, folder+"/"); ok && entry.Kind == files.EntryKindFile {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

func (e *testEnv) wantShared(t *testing.T, what, folder string, want ...string) {
	t.Helper()
	slices.Sort(want)
	if got := e.sharedFiles(folder); !slices.Equal(got, want) {
		t.Errorf("%s: files %q\nwant %q", what, got, want)
	}
}

// A video's file takes the subtitles, NFO files and artwork that carry its
// name with it, all or none, and the video keeps what was watched of it.
func TestRenamingAVideoRenamesItsFilesAndKeepsItsProgress(t *testing.T) {
	env := newTestEnv(t, nil)
	const old = "超凡蜘蛛侠2.2014.1080p"
	// Another video that starts with the old name is its own.
	before := []string{old + ".mkv", old + ".chs.srt", old + "-poster.jpg", old + ".part2.mkv", "Heat (1995).mkv", "Taken (2008).chs.srt"}
	for _, name := range before {
		env.write(t, env.shared, "电影/"+name, "contents")
	}
	env.write(t, env.alices, "我的电影/Up (2009).mkv", "video")
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	env.library(t, env.alice, env.alices, LibraryMovies, "我的电影")
	var id string
	noErr(t, env.media.store.db.QueryRowContext(env.ctx, "SELECT id FROM videos WHERE file_name = ?", old+".mkv").Scan(&id))
	must(env.media.SaveProgress(env.ctx, env.bob, id, 600, 7000))
	rename := func(id, name string) (VideoDetail, error) {
		detail, err := env.media.RenameVideo(env.ctx, env.bob, id, name)
		env.media.background.Wait()
		return detail, err
	}

	for name, want := range map[string]error{
		"Heat (1995).mkv":  files.ErrConflict,
		"Taken (2008).mkv": files.ErrConflict, // by its subtitle
		"超凡蜘蛛侠2.txt":       ErrVideoExtension,
		" ":                ErrInvalidName,
		".hidden.mkv":      ErrInvalidName,
		// The file manager's rules for new names (#222).
		"超凡蜘蛛侠2: 决战.mkv": files.ErrNameNotPortable,
		"a/b.mkv":        files.ErrInvalidName,
	} {
		_, err := rename(id, name)
		wantErr(t, name, err, want)
	}
	_, err := rename(env.titles(env.alice)["Up"].ID, "Up.mkv")
	wantErr(t, "another member's video", err, ErrNotFound)
	// One of the files cannot be renamed: those before it go back.
	broken := errors.New("disk failure")
	env.media.files = hooked{Files: env.files, move: func(name string) error {
		if name == "超凡蜘蛛侠2 (2014).chs.srt" {
			return broken
		}
		return nil
	}}
	_, err = rename(id, "超凡蜘蛛侠2 (2014).mkv")
	wantErr(t, "a rename that fails half way", err, broken)
	env.media.files = env.files
	env.wantShared(t, "after the refusals", "电影", before...)
	if got := must(rename(id, old+".mkv")); got.File.Name != old+".mkv" {
		t.Errorf("renamed to its own name: %+v", got.File)
	}

	if got := must(rename(id, " 超凡蜘蛛侠2 (2014).mkv ")); got.File.Name != "超凡蜘蛛侠2 (2014).mkv" {
		t.Errorf("RenameVideo() = %+v", got.File)
	}
	env.wantShared(t, "after the rename", "电影",
		"超凡蜘蛛侠2 (2014).mkv", "超凡蜘蛛侠2 (2014).chs.srt", "超凡蜘蛛侠2 (2014)-poster.jpg", old+".part2.mkv", "Heat (1995).mkv", "Taken (2008).chs.srt")
	got := must(env.media.Video(env.ctx, env.bob, id))
	if got.Title.Title != "超凡蜘蛛侠2" || got.Year != 2014 || got.Progress == nil || got.Progress.Position != 600 || len(got.Subtitles) != 1 || !got.Artwork.Poster {
		t.Errorf("after the scan: %+v, want the new title with progress, subtitle and poster", got)
	}
}

// A show takes the folder it has to itself and the episodes that carry its
// title with it; one without either cannot be renamed. It keeps its ID, and
// with it favorites and collections.
func TestRenamingAShowRenamesItsFolderAndEpisodesAndKeepsItsID(t *testing.T) {
	env := newTestEnv(t, nil)
	season := "剧集/漫长的季节 (2023)/Season 1/"
	loose := []string{"剧集/繁花 第01集.mkv", "剧集/繁花 第02集.mkv", "S01E03.mp4"}
	for _, name := range append(loose, season+"漫长的季节 S01E01.mp4", season+"漫长的季节 S01E01.chs.srt", season+"S01E02.mp4", "剧集/漫长的季节 (2023)/poster.jpg") {
		env.write(t, env.shared, "影视/"+name, "contents")
	}
	env.library(t, env.admin, env.shared, LibraryMixed, "影视")
	titles := env.titles(env.bob)
	long, blossoms, unnamed := titles["漫长的季节"].ID, titles["繁花"].ID, titles["影视"].ID
	first := must(env.media.Show(env.ctx, env.bob, long))
	if other := must(env.media.Show(env.ctx, env.bob, blossoms)); first.Folder != "漫长的季节 (2023)" || other.Folder != "" {
		t.Errorf("folders of their own: %q and %q, want one for the first show only", first.Folder, other.Folder)
	}
	noErr(t, env.media.SetFavorite(env.ctx, env.bob, long, true))
	episode := first.SeasonList[0].Episodes[0].ID
	must(env.media.SaveProgress(env.ctx, env.bob, episode, 300, 2700))
	rename := func(id, name string) (ShowDetail, error) {
		detail, err := env.media.RenameShow(env.ctx, env.bob, id, name)
		env.media.background.Wait()
		return detail, err
	}

	before := env.sharedFiles("影视")
	for _, tc := range []struct {
		id, name string
		want     error
	}{
		{long, "繁花", ErrShowTitleTaken},
		{unnamed, "某部剧", ErrShowWithoutFolder},
		{long, ".hidden", ErrInvalidName},
		{long, "()", ErrInvalidName},
		{"show:gone", "某部剧", ErrNotFound},
	} {
		_, err := rename(tc.id, tc.name)
		wantErr(t, tc.name, err, tc.want)
	}
	// A title another show has is a conflict before any file is looked at:
	// right after a rename the episodes name files the scan has not caught
	// up with, which reported a missing file (CI, 2026-10-14).
	env.media.files = nil
	_, err := env.media.RenameShow(env.ctx, env.bob, blossoms, "漫长 的季节")
	env.media.files = env.files
	wantErr(t, "a taken title", err, files.ErrConflict)
	env.media.background.Wait()
	env.wantShared(t, "after the refusals", "影视", before...)

	got := must(rename(long, "The Long Season (2024)"))
	if got.ID != long || got.Title.Title != "The Long Season" || got.SeasonList[0].Episodes[0].File != "The Long Season S01E01.mp4" {
		t.Errorf("RenameShow() = %+v", got)
	}
	season = "剧集/The Long Season (2024)/Season 1/"
	env.wantShared(t, "after the rename", "影视", append(loose, season+"The Long Season S01E01.mp4", season+"The Long Season S01E01.chs.srt",
		season+"S01E02.mp4", "剧集/The Long Season (2024)/poster.jpg")...)
	renamed := env.titles(env.bob)["The Long Season"]
	if renamed.ID != long || !renamed.Favorite || renamed.Year != 2024 || renamed.Episodes != 2 {
		t.Errorf("after the scan: %+v, want the same show", renamed)
	}
	if got := must(env.media.Video(env.ctx, env.bob, episode)); got.Progress == nil || got.Progress.Position != 300 || len(got.Subtitles) != 1 {
		t.Errorf("first episode = %+v, want its progress and subtitle", got)
	}
	must(rename(blossoms, "Blossoms"))
	if env.titles(env.bob)["Blossoms"].ID != blossoms || !slices.Contains(env.sharedFiles("影视/剧集"), "Blossoms 第02集.mkv") {
		t.Errorf("the show without a folder: files %q", env.sharedFiles("影视"))
	}
}
