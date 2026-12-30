package domain

import (
	"errors"
	"fmt"
	"maps"
	"math/big"
	"regexp"
	"slices"
	"strings"
	"time"
	// The device's own zone files come first; this keeps a member's day right
	// where they are not installed.
	_ "time/tzdata"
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

// NASAssetID distinguishes direct references from uploaded photo assets.
var NASAssetID = regexp.MustCompile(`^photo:nas-[0-9a-f]{32}$`)

// VenusLocalFile is a file as the browser tells it. Name, Size and
// ModifiedAt together are the file.
type VenusLocalFile struct {
	NASAssetID string    `json:"nasAssetId,omitempty"`
	Name       string    `json:"name"`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
	Read       bool      `json:"read"`
	ReadFailed bool      `json:"readFailed,omitempty"`
	Duration   *float64  `json:"duration,omitempty"`
	Width      *int      `json:"width,omitempty"`
	Height     *int      `json:"height,omitempty"`
	// TakenAt keeps the offset it was told with: the file's day is the
	// day where it was shot.
	TakenAt string `json:"takenAt,omitempty"`
}

// Check reports whether the file is one the contract allows; a file over
// MaxVenusFileBytes is ErrFileTooLarge, which the page tells apart.
func (f VenusLocalFile) Check() error {
	switch {
	case f.Name == "" || utf8.RuneCountInString(f.Name) > MaxVenusFileName || !utf8.ValidString(f.Name) || strings.ContainsRune(f.Name, 0),
		f.Size < 1, f.ModifiedAt.IsZero(),
		f.NASAssetID != "" && (!f.Read || f.ReadFailed || !NASAssetID.MatchString(f.NASAssetID)),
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
	NASAssetID      string    `json:"nasAssetId,omitempty"`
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
	HasThumbnail    bool      `json:"hasThumbnail,omitempty"`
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
	Song       *VenusSong `json:"song,omitempty"`
	Aspect     string     `json:"aspect"`
	AspectMode string     `json:"aspectMode"`
	Style      string     `json:"style"`
	StyleText  string     `json:"styleText,omitempty"`
	// Length is how long the film is, by how much of the song it takes, and
	// LengthMode whether it follows the videos chosen (VenusLengthAuto) or is
	// the member's own; Length is empty in a film made before there were
	// three. Lengths are those the song has, read only: worked out at every
	// read until the film is made, never kept.
	Length     VenusLength         `json:"length,omitempty"`
	LengthMode string              `json:"lengthMode"`
	Lengths    []VenusLengthOption `json:"lengths,omitempty"`
	// FilmDuration is the seconds of Length; the film keeps the ones it was
	// made with.
	FilmDuration *float64 `json:"filmDuration,omitempty"`
}

// VenusLengthOption is a length the project's song has
// (VideoCutLengthOption): Recommended is the one for the videos chosen.
type VenusLengthOption struct {
	Length      VenusLength `json:"length"`
	Seconds     float64     `json:"seconds"`
	Recommended bool        `json:"recommended"`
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
	return VenusSettings{Aspect: VenusLandscape, AspectMode: VenusAspectAuto, LengthMode: VenusLengthAuto, Style: VenusStyleSmart}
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
	// Once made, of a film from before it was picked by its pictures (#852,
	// 决策 4): its clips were few, and how many starred files it left out.
	FewAssets      bool `json:"fewAssets,omitempty"`
	StarredLeftOut int  `json:"starredLeftOut,omitempty"`
	// The film is shorter than the length asked for, as too few pictures
	// were good; or has some that were not.
	Shortened       bool `json:"shortened,omitempty"`
	FewGoodPictures bool `json:"fewGoodPictures,omitempty"`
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
	CoverFileID  string        `json:"coverFileId,omitempty"`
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
	Tag            string               `json:"tag,omitempty"`
	UploadBlocked  bool                 `json:"uploadBlocked,omitempty"`
	UploadAttempt  int64                `json:"uploadAttempt,omitempty"`
	ExportFailure  *VenusExportFailure  `json:"exportFailure,omitempty"`
	ExportProgress *VenusExportProgress `json:"exportProgress,omitempty"`
	Settings       VenusSettings        `json:"settings"`
	Files          []VenusFile          `json:"files"`
}

// MaxVenusProjectName counts Unicode code points, as OpenAPI maxLength does.
const MaxVenusProjectName = 60

// VenusShotName names a project by the days its videos were shot: 11月2日,
// 11月2日至7日·6天, and with years when they are not all of this one. The
// number is the days that have videos, as the prepare page groups them. It
// is "" when no time can be trusted: a camera without its clock set writes
// one of 2000 or before, or one still to come.
//
// A time with an offset is of the day where it was shot; one in UTC (…Z),
// as the photo service keeps a NAS video's, of the member's day in zone.
func VenusShotName(takenAt []string, zone *time.Location, now time.Time) string {
	days := make(map[string]time.Time)
	for _, text := range takenAt {
		at, err := time.Parse(time.RFC3339Nano, text)
		// A camera that writes its local time as UTC is up to 14 hours ahead.
		if err != nil || at.Year() <= 2000 || at.After(now.Add(24*time.Hour)) {
			continue
		}
		if strings.HasSuffix(text, "Z") {
			at = at.In(zone)
		}
		days[at.Format(time.DateOnly)] = at
	}
	if len(days) == 0 {
		return ""
	}
	order := slices.Sorted(maps.Keys(days))
	first, last := days[order[0]], days[order[len(order)-1]]
	from, to := "1月2日", "1月2日"
	switch {
	case first.Year() != last.Year():
		from, to = "2006年1月2日", "2006年1月2日"
	case first.Month() == last.Month():
		to = "2日"
	}
	if first.Year() != now.In(zone).Year() {
		from = "2006年1月2日"
	}
	if len(days) == 1 {
		return first.Format(from)
	}
	return fmt.Sprintf("%s至%s·%d天", first.Format(from), last.Format(to), len(days))
}

// VenusName allocates a name from the member's current names: base, a
// folder's name or VenusShotName's, unnumbered if free, or 新的旅行 N when it
// is "". Only exact decimal suffixes count, including numbers a member
// entered by hand that exceed a machine integer.
func VenusName(base string, taken map[string]bool) string {
	var highest big.Int
	one := big.NewInt(1)
	if base == "" {
		base = "新的旅行"
	} else {
		runes := []rune(base)
		base = strings.TrimSpace(string(runes[:min(len(runes), MaxVenusProjectName)]))
		if !taken[base] {
			return base
		}
		highest.Set(one)
	}
	for name := range taken {
		index := strings.LastIndexByte(name, ' ')
		if index < 1 || index == len(name)-1 {
			continue
		}
		suffix := name[index+1:]
		if strings.Trim(suffix, "0123456789") != "" || name[:index] != fitName(base, len(suffix)+1) {
			continue
		}
		var n big.Int
		if _, ok := n.SetString(suffix, 10); ok && n.Cmp(&highest) > 0 {
			highest.Set(&n)
		}
	}
	suffix := " " + highest.Add(&highest, one).String()
	return fitName(base, len(suffix)) + suffix
}

// fitName reserves room for the ASCII suffix even for a 60-character folder.
func fitName(base string, space int) string {
	runes := []rune(base)
	return string(runes[:min(len(runes), max(0, MaxVenusProjectName-space))])
}
