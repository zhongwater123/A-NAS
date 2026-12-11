package domain

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Venus (docs/specs/venus.md, ADR 0041): a project is a list of files the
// browser read, then one film on one timeline. The types here are the
// contract's (api/components/videocut.yaml, VideoCut*), as they are
// answered.

// VenusState is a project's state (docs/specs/venus.md#作品状态机).
type VenusState string

const (
	VenusImporting         VenusState = "importing"
	VenusPending           VenusState = "pending"
	VenusUploading         VenusState = "uploading"
	VenusUploadInterrupted VenusState = "upload_interrupted"
	VenusQueued            VenusState = "queued"
	VenusGenerating        VenusState = "generating"
	VenusReady             VenusState = "ready"
	VenusExporting         VenusState = "exporting"
	VenusExported          VenusState = "exported"
	VenusFailed            VenusState = "failed"
)

// Limits of a project (docs/specs/venus-start-prepare.md, 素材).
const (
	MaxVenusFiles     = 200
	MaxVenusFileBytes = 4 << 30
	MaxVenusStars     = 5
	MaxVenusFileName  = 255
	// MaxVenusProjects is how many projects a member keeps, the sample
	// aside: with it, the list is the contract's 1000 at most.
	MaxVenusProjects = 999
)

// Venus errors, each answered with its own code (protocol).
var (
	// ErrProjectState: the project's state does not allow this (409).
	ErrProjectState = errors.New("the project's state does not allow this")
	// ErrVenusUploadBusy: another project is uploading on this NAS (409).
	ErrVenusUploadBusy = errors.New("another Venus project is uploading")
	// ErrVenusUploadInactive: this attempt no longer holds the upload slot (409).
	ErrVenusUploadInactive = errors.New("the Venus upload attempt is no longer active")
	// ErrVenusUploadStalled asks a tab to wait for progress before automatic resume.
	ErrVenusUploadStalled = errors.New("the Venus upload stalled")
	// ErrSampleReadOnly: the sample cannot be changed (403).
	ErrSampleReadOnly = errors.New("the sample project is read only")
	// ErrTooManyFiles: past MaxVenusFiles in a project (422).
	ErrTooManyFiles = errors.New("a project has at most 200 files")
	// ErrFileTooLarge: a file over MaxVenusFileBytes (422).
	ErrFileTooLarge = errors.New("a file is larger than 4 GiB")
	// ErrTooManyStars: past MaxVenusStars starred (422).
	ErrTooManyStars = errors.New("at most 5 files are starred")
	// ErrFilesUnread: a file of the list is not read yet (409).
	ErrFilesUnread = errors.New("a file of the list is not read yet")
	// ErrTooManyProjects: a member has MaxVenusProjects already (422).
	ErrTooManyProjects = errors.New("a member has at most 999 projects")
	// ErrNothingSelected: no file is selected (422).
	ErrNothingSelected = errors.New("no file is selected")
	// ErrCatalogUnavailable: no song catalog is installed (503).
	ErrCatalogUnavailable = errors.New("no song catalog is installed")
	// ErrVenusSongUnusable: the project's song is unusable, so generating
	// cannot start with it (422).
	ErrVenusSongUnusable = errors.New("the project's song cannot be used")
)

// VenusLocalFile is a file as the browser tells it. Name, Size and
// ModifiedAt together are the file.
type VenusLocalFile struct {
	Name       string    `json:"name"`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
	Read       bool      `json:"read"`
	ReadFailed bool      `json:"readFailed,omitempty"`
	Duration   *float64  `json:"duration,omitempty"`
	Width      *int      `json:"width,omitempty"`
	Height     *int      `json:"height,omitempty"`
	// TakenAt keeps the offset it was told with: the file's day is the
	// day where it was shot (VenusName).
	TakenAt string `json:"takenAt,omitempty"`
}

// Check reports whether the file is one the contract allows; a file over
// MaxVenusFileBytes is ErrFileTooLarge, which the page tells apart.
func (f VenusLocalFile) Check() error {
	switch {
	case f.Name == "" || utf8.RuneCountInString(f.Name) > MaxVenusFileName || !utf8.ValidString(f.Name) || strings.ContainsRune(f.Name, 0),
		f.Size < 1, f.ModifiedAt.IsZero(),
		f.Duration != nil && *f.Duration < 0,
		f.Width != nil && *f.Width < 1, f.Height != nil && *f.Height < 1:
		return ErrInvalid
	case f.Size > MaxVenusFileBytes:
		return ErrFileTooLarge
	}
	if f.TakenAt != "" {
		if _, err := time.Parse(time.RFC3339Nano, f.TakenAt); err != nil {
			return ErrInvalid
		}
	}
	return nil
}

// Same reports whether two are one file: the same name, size and
// modification time.
func (f VenusLocalFile) Same(name string, size int64, modifiedAt time.Time) bool {
	return f.Name == name && f.Size == size && f.ModifiedAt.Equal(modifiedAt)
}

// VenusResumeFiles is the browser's account of the selected files that had
// not arrived when it opened the resume prompt.
type VenusResumeFiles struct {
	UploadAttempt    *int64           `json:"uploadAttempt"`
	AvailableFileIDs []string         `json:"availableFileIds"`
	MissingFileIDs   []string         `json:"missingFileIds"`
	AdditionalFiles  []VenusLocalFile `json:"additionalFiles,omitempty"`
}

// VenusFile is a file of a project's list (VideoCutProjectFile).
type VenusFile struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	Size            int64     `json:"size"`
	ModifiedAt      time.Time `json:"modifiedAt"`
	Read            bool      `json:"read"`
	ReadFailed      bool      `json:"readFailed"`
	Duration        *float64  `json:"duration,omitempty"`
	Width           *int      `json:"width,omitempty"`
	Height          *int      `json:"height,omitempty"`
	TakenAt         string    `json:"takenAt,omitempty"`
	Selected        bool      `json:"selected"`
	Starred         bool      `json:"starred"`
	MissingOnResume bool      `json:"missingOnResume,omitempty"`
	Upload          string    `json:"upload"`
	AssetID         string    `json:"assetId,omitempty"`
	Analysis        string    `json:"analysis"`
}

// VenusSong is a project's song (VideoCutProjectSong).
type VenusSong struct {
	Source   string   `json:"source"`
	ID       string   `json:"id"`
	Title    string   `json:"title"`
	Duration *float64 `json:"duration,omitempty"`
	Status   string   `json:"status"`
	// HighlightStart is where 试听 plays its 15 seconds from, once the song
	// is ready: the catalog's, or for an imported song by the same rule
	// (VenusHighlight).
	HighlightStart *float64 `json:"highlightStart,omitempty"`
	// Replaced is the imported song this one took the place of, when it
	// was found unusable after generating was asked for (PRD v0.5 3.4,
	// M4-1): the page says 导入的歌识别不到节拍，已改用「」 with this
	// song's title.
	Replaced *VenusReplacedSong `json:"replaced,omitempty"`
}

// VenusReplacedSong is an imported song another took the place of.
type VenusReplacedSong struct {
	Title string `json:"title"`
}

// VenusSettings are a project's settings (VideoCutSettings): from
// uploading on, the snapshot taken when generating was asked for.
type VenusSettings struct {
	Song         *VenusSong `json:"song,omitempty"`
	Aspect       string     `json:"aspect"`
	AspectMode   string     `json:"aspectMode"`
	Style        string     `json:"style"`
	StyleText    string     `json:"styleText,omitempty"`
	FilmDuration *float64   `json:"filmDuration,omitempty"`
}

// The aspects and style presets a film can take (M4-2, M4-4); 自定义 is
// VenusStyleCustom.
const (
	VenusLandscape          = "16:9"
	VenusPortrait           = "9:16"
	VenusAspectAuto         = "auto"
	VenusStyleSmart         = "smart"
	VenusStylePeople        = "people"
	VenusStyleScenery       = "scenery"
	VenusStyleChronological = "chronological"
	VenusStyleCustom        = "custom"
)

// DefaultVenusSettings are what a new project starts with.
func DefaultVenusSettings() VenusSettings {
	return VenusSettings{Aspect: VenusLandscape, AspectMode: VenusAspectAuto, Style: VenusStyleSmart}
}

// VenusAspect is the aspect automatic settings take (M4-2): landscape or
// portrait by which more of the selected files are, landscape when as many
// or none says. sides are each file's width and height, as shown.
func VenusAspect(sides [][2]int) string {
	landscape, portrait := 0, 0
	for _, side := range sides {
		switch {
		case side[0] <= 0 || side[1] <= 0:
		case side[1] > side[0]:
			portrait++
		default:
			landscape++
		}
	}
	if portrait > landscape {
		return VenusPortrait
	}
	return VenusLandscape
}

// VenusProgress is the three bars of 生成中 (VideoCutProgress).
type VenusProgress struct {
	Stage    string `json:"stage,omitempty"`
	Files    int    `json:"files"`
	Uploaded int    `json:"uploaded"`
	Analysed int    `json:"analysed"`
	Skipped  int    `json:"skipped"`
	// Percent is how far arranging the film is, nil until it starts: the
	// page shows — then (M5-1).
	Percent          *int `json:"percent,omitempty"`
	RemainingSeconds *int `json:"remainingSeconds,omitempty"`
	Slow             bool `json:"slow"`
	// Once the film is made (#852, 决策 4): its clips were few, and how many
	// starred files it could not use.
	FewAssets      bool `json:"fewAssets,omitempty"`
	StarredLeftOut int  `json:"starredLeftOut,omitempty"`
}

// VenusFailure is why a project failed (VideoCutFailure). Cause says more
// of a reason, where the member can be told what mends it.
type VenusFailure struct {
	Step    string `json:"step"`
	Reason  string `json:"reason"`
	Retries int    `json:"retries"`
	Cause   string `json:"cause,omitempty"`
}

// VenusCauseKeyRefused is the cause of a project failed as service_down
// because DeepSeek refused VNAS's key: an administrator saves another in
// 设置 → VNAS (#952 P0-9).
const VenusCauseKeyRefused = "vnas_key_refused"

// Why an export failed (VideoCutExportFailureReason, M9-4): 服务繁忙, 空间不足,
// 渲染失败.
const (
	VenusExportBusy         = "busy"
	VenusExportNoSpace      = "no_space"
	VenusExportRenderFailed = "render_failed"
)

// VenusExportFailure is why the last export failed (VideoCutExportFailure):
// Retries are the exports failed in a row before it.
type VenusExportFailure struct {
	Reason  string    `json:"reason"`
	Retries int       `json:"retries"`
	At      time.Time `json:"at"`
}

// VenusExportProgress is how far an export is (VideoCutExportProgress).
type VenusExportProgress struct {
	Percent          int  `json:"percent"`
	RemainingSeconds *int `json:"remainingSeconds,omitempty"`
	Queued           bool `json:"queued,omitempty"`
}

// VenusFilm is the film made (VideoCutFilm).
type VenusFilm struct {
	Duration   float64    `json:"duration"`
	ExportedAt *time.Time `json:"exportedAt,omitempty"`
	Size       *int64     `json:"size,omitempty"`
}

// VenusSummary is a project as the list shows it (VideoCutProjectSummary).
type VenusSummary struct {
	ID           string        `json:"id"`
	Name         string        `json:"name"`
	Sample       bool          `json:"sample"`
	State        VenusState    `json:"state"`
	Created      time.Time     `json:"createdAt"`
	Updated      time.Time     `json:"updatedAt"`
	FileCount    int           `json:"fileCount"`
	FilesRead    int           `json:"filesRead"`
	Progress     VenusProgress `json:"progress"`
	Failure      *VenusFailure `json:"failure,omitempty"`
	Film         *VenusFilm    `json:"film,omitempty"`
	CoverAssetID string        `json:"coverAssetId,omitempty"`
	CoverAt      *float64      `json:"coverAt,omitempty"`
}

// VenusAsset is a video given to a project (VideoCutProjectAsset).
type VenusAsset struct {
	AssetID  string `json:"assetId"`
	FileID   string `json:"fileId,omitempty"`
	Analysis string `json:"analysis"`
	// Proxy is how its preview proxy stands: pending, ready or failed
	// (#934).
	Proxy    string     `json:"proxy"`
	Duration *float64   `json:"duration,omitempty"`
	Width    *int       `json:"width,omitempty"`
	Height   *int       `json:"height,omitempty"`
	TakenAt  *time.Time `json:"takenAt,omitempty"`
	AddedAt  time.Time  `json:"addedAt"`
}

// VenusProject is one project (VideoCutProject).
type VenusProject struct {
	VenusSummary
	// Tag is {标签} of the assistant's sentences (M8-1), once the film is
	// made (#852, G6).
	Tag                   string               `json:"tag,omitempty"`
	UploadBlocked         bool                 `json:"uploadBlocked,omitempty"`
	UploadAttempt         int64                `json:"uploadAttempt,omitempty"`
	ExportFailure         *VenusExportFailure  `json:"exportFailure,omitempty"`
	ExportProgress        *VenusExportProgress `json:"exportProgress,omitempty"`
	Settings              VenusSettings        `json:"settings"`
	Files                 []VenusFile          `json:"files"`
	PreparingAfterFailure bool                 `json:"preparingAfterFailure,omitempty"`
}

// VenusName is a project's name by its files' days (docs/specs/venus-start-prepare.md,
// 作品): 11-02至11-07·6天 from the first day to the last and how many days
// there are, 11-02·1天 for one, with the year only where the days cross
// one, and 未知日期 without any. Each time is read in its own offset: the
// day is the one where it was shot, as the phone's album has it.
func VenusName(takenAt []string) string {
	var days []string
	for _, at := range takenAt {
		taken, err := time.Parse(time.RFC3339Nano, at)
		if err != nil {
			continue
		}
		days = append(days, taken.Format(time.DateOnly))
	}
	if len(days) == 0 {
		return "未知日期"
	}
	slices.Sort(days)
	days = slices.Compact(days)
	first, last := days[0], days[len(days)-1]
	short := func(day string) string {
		if first[:4] != last[:4] {
			return day
		}
		return day[5:]
	}
	count := strconv.Itoa(len(days)) + "天"
	if first == last {
		return short(first) + "·" + count
	}
	return short(first) + "至" + short(last) + "·" + count
}

// UniqueVenusName is name, or name with the first free number after it
// (11-02·1天（2）) when another project of the member has it.
func UniqueVenusName(name string, taken func(string) bool) string {
	if !taken(name) {
		return name
	}
	for n := 2; ; n++ {
		if numbered := fmt.Sprintf("%s（%d）", name, n); !taken(numbered) {
			return numbered
		}
	}
}
