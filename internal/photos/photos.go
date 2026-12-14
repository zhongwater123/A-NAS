// Package photos owns the managed photo library (ADR 0006, ADR 0011): the
// Catalog, the immutable content objects behind photo assets, and the Policy
// that decides who may see or change them. Callers identify libraries,
// directories and assets only by stable IDs; object paths and content hashes
// never leave this package.
package photos

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zhongwater123/A-NAS/internal/capacity"
	"github.com/zhongwater123/A-NAS/internal/keylock"
	"github.com/zhongwater123/A-NAS/internal/mediaplay"
	"github.com/zhongwater123/A-NAS/internal/photos/labels"
	"github.com/zhongwater123/A-NAS/internal/photos/memories"
	"github.com/zhongwater123/A-NAS/internal/photos/objects"
	"github.com/zhongwater123/A-NAS/internal/photos/places"
	"github.com/zhongwater123/A-NAS/internal/photos/textroute"
)

var (
	ErrForbidden         = errors.New("photo library access is forbidden")
	ErrNotFound          = errors.New("photo library item not found")
	ErrConflict          = errors.New("photo library item conflicts with its current state")
	ErrInvalidName       = errors.New("invalid photo library name")
	ErrUnsupportedType   = errors.New("unsupported photo type")
	ErrTooLarge          = errors.New("photo exceeds the import size limit")
	ErrInsufficientSpace = errors.New("data volume reserve would be exhausted")
)

const (
	// DefaultTrashRetention is how long trashed photo assets stay restorable.
	DefaultTrashRetention = 15 * 24 * time.Hour
	// DefaultMaxImportBytes caps one original until the product freezes a
	// per-file limit.
	DefaultMaxImportBytes = 256 << 20
	// DefaultMaxVideoBytes caps one video original
	// (docs/specs/photo-video.md).
	DefaultMaxVideoBytes = 4 << 30
	// maxImagePixels bounds metadata accepted for externally decoded media.
	// JPEG/PNG also obey the stricter local budget in imagedecode.go.
	maxImagePixels = 1 << 28
)

// Principal is the caller as confirmed by the session lookup. The photo
// service never derives it from request data.
type Principal struct {
	UserID string
	// Username names the caller's private library to other members in
	// cross-member duplicate hints.
	Username string
	Admin    bool
	// Viewing lists the caller's Administrative Viewing Mode grants for
	// members' private libraries; each is read-only and expires on its own.
	Viewing []ViewingGrant
	// Assistant marks a member's AI assistant (ADR 0024). It sees only the
	// member's own private library and the shared library, changes nothing,
	// and never acts as an administrator or through a viewing grant, even
	// when the member could.
	Assistant bool
	// Grant marks the montage center acting for the member under a project
	// grant (ADR 0038 decision 3), while the member may be away. It sees the
	// member's own private library and the shared library, videos included,
	// opens originals, imports only into the member's private library and
	// adds or changes nothing else; it never acts as an administrator or
	// through a viewing grant, even when the member could.
	Grant bool
	// Screen marks the public screens, the e-ink screens in the home,
	// asking for a memory to show (docs/architecture/photo-memories.md#出口).
	// Nobody signs in as one: only ScreenMemory makes it, with the
	// libraries whose owner put their memories on the public screens in
	// screenLibraries. It sees those alone, no videos, and changes nothing.
	Screen          bool
	screenLibraries []string
}

type ViewingGrant struct {
	GrantID     string
	OwnerUserID string
	ExpiresAt   time.Time
}

type LibraryKind string

const (
	LibraryKindPrivate LibraryKind = "private"
	LibraryKindShared  LibraryKind = "shared"
)

type Library struct {
	ID          string      `json:"id"`
	Kind        LibraryKind `json:"kind"`
	OwnerUserID string      `json:"ownerUserId,omitempty"`
	OwnerName   string      `json:"ownerName,omitempty"`
	CreatedAt   time.Time   `json:"createdAt"`
	// Viewing is set when the caller sees another member's private library
	// only through Administrative Viewing Mode; access is read-only.
	Viewing *LibraryViewing `json:"viewing,omitempty"`
	// People says whether the library recognises people and pets, Texts
	// whether it reads the text in photos, Memories whether it makes
	// memories, and CanSetPeople whether the caller may turn them on or off.
	People   bool `json:"people"`
	Texts    bool `json:"texts"`
	Memories bool `json:"memories"`
	// PublicScreens says whether the library's memories may go on the
	// public screens: the e-ink screens and the desktop companion.
	PublicScreens bool `json:"publicScreens"`
	CanSetPeople  bool `json:"canSetPeople"`
}

type LibraryViewing struct {
	GrantID   string    `json:"grantId"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type Directory struct {
	ID        string    `json:"id"`
	LibraryID string    `json:"libraryId"`
	ParentID  string    `json:"parentId,omitempty"`
	Name      string    `json:"name"`
	CreatedBy string    `json:"createdBy"`
	CreatedAt time.Time `json:"createdAt"`
}

// DuplicateRole marks photo assets in one library whose original bytes are
// identical. The earliest import is the first; the rest are duplicates. Each
// keeps its own identity and lifecycle.
type DuplicateRole string

const (
	DuplicateNone     DuplicateRole = ""
	DuplicateFirst    DuplicateRole = "first"
	DuplicateRepeated DuplicateRole = "duplicate"
)

type Motion struct {
	Kind     string  `json:"kind"`
	Duration float64 `json:"duration"`
}

// Video marks an asset that is a video; it plays in the viewer and takes no
// part in local AI (docs/specs/photo-video.md).
type Video struct {
	Duration float64 `json:"duration"`
}

type Asset struct {
	Motion *Motion `json:"motion,omitempty"`
	Video  *Video  `json:"video,omitempty"`
	// LiveVideoMissing marks the still of an Apple Live Photo imported
	// without its MOV; uploading that MOV later completes it.
	LiveVideoMissing bool `json:"liveVideoMissing,omitempty"`
	// LocationRemoved marks a photo whose phone removed where it was taken
	// before uploading it (imagerender.EXIF.LocationRemoved).
	LocationRemoved bool      `json:"locationRemoved,omitempty"`
	ID              string    `json:"id"`
	LibraryID       string    `json:"libraryId"`
	DirectoryID     string    `json:"directoryId,omitempty"`
	Name            string    `json:"name"`
	MediaType       string    `json:"mediaType"`
	SizeBytes       int64     `json:"sizeBytes"`
	UploadedBy      string    `json:"uploadedBy"`
	ImportedAt      time.Time `json:"importedAt"`
	// TakenAt is the capture time from the original's EXIF or, failing
	// that, its file name, when either records one.
	TakenAt *time.Time `json:"takenAt,omitempty"`
	// Width and Height are the upright display size; zero when unknown.
	Width     int            `json:"width"`
	Height    int            `json:"height"`
	Thumbnail ThumbnailState `json:"thumbnail"`
	Duplicate DuplicateRole  `json:"duplicate,omitempty"`
	// AlsoKeptBy names other members whose private libraries hold the same
	// original. Only the owner of a private library sees it, and it reveals
	// nothing else about those libraries.
	AlsoKeptBy []string `json:"alsoKeptBy,omitempty"`
	// SharedCopy is, for an asset of the caller's own private library, the
	// shared library's asset with the same original, when there is one.
	SharedCopy string      `json:"sharedCopy,omitempty"`
	Trash      *TrashState `json:"trash,omitempty"`
	// Tags and Albums belong to a single photo's details; lists leave them
	// out. AI clusters are never part of a photo's details.
	Tags   []string   `json:"tags,omitempty"`
	Albums []AlbumRef `json:"albums,omitempty"`
	// People lists the faces and pets in a single photo's details, with
	// who each is in the photo's library.
	People []AssetPerson `json:"people,omitempty"`
	// Text says where reading the text in a photo stands, in a single
	// photo's details: TextRead, TextQueued or TextFailed; empty when the
	// photo's library does not read text or the photo is not one to read.
	Text string `json:"text,omitempty"`
}

type TrashState struct {
	TrashedAt  time.Time `json:"trashedAt"`
	TrashedBy  string    `json:"trashedBy"`
	PurgeAfter time.Time `json:"purgeAfter"`
}

// Content is an original or derived file opened read-only; the caller must
// close Reader.
type Content struct {
	Name      string
	MediaType string
	SizeBytes int64
	// ETag is a strong validator: originals are immutable and derived files
	// change only with their derivation version.
	ETag   string
	Reader *os.File
}

type Options struct {
	Media MediaDecoder
	// Compute is the montage compute Worker, which cuts the cards of the
	// videos the montage center's grants ask for and measures their quality
	// (ADR 0038); nil leaves that analysis waiting after the windows.
	Compute MontageCompute
	Now     func() time.Time
	Random  io.Reader
	// TrashRetention defaults to DefaultTrashRetention.
	TrashRetention time.Duration
	// MaxImportBytes defaults to DefaultMaxImportBytes.
	MaxImportBytes int64
	// MaxVideoBytes defaults to DefaultMaxVideoBytes.
	MaxVideoBytes int64
	// DisableCapacityReserve skips the data-volume reserve check; only tests
	// on ordinary temporary directories may set it.
	DisableCapacityReserve bool
	// Location interprets EXIF capture times recorded without an offset;
	// it defaults to time.Local.
	Location *time.Location
	// MemoryTrial turns on the memories still waiting for their owner
	// review: people and pets, themes and the babies' (memories.Trial). The
	// product leaves them off until each passes gate ②.
	MemoryTrial bool
	// AI encodes search queries; nil leaves search to photo names.
	AI Embedder
	// Labels defaults to the built-in vocabulary and calibration.
	Labels *labels.Set
	// Objects defaults to the built-in calibration of the object detector.
	Objects *objects.Calibration
	// TextRoute defaults to the built-in route that picks the photos whose
	// text local AI reads.
	TextRoute *textroute.Route
	// Memories defaults to the built-in signals the memories score photos by.
	Memories *memories.Signals
	// Places finds where photos were taken, for the memories' trips; nil
	// finds no trip.
	Places *places.Index
	// People defaults to the built-in calibration of the face models.
	People []PeopleCalibration
	// Release names the product release, which ships the AI Worker too:
	// what another release's Worker said about its models is not taken for
	// this one's.
	Release string
	// Vectors is the service's own vector index (ADR 0028), which ranking by
	// similarity reads; nil, or an index that cannot answer, leaves ranking
	// to read the Catalog's vectors.
	Vectors VectorIndex
	// OnVectorFallback, when set, is told why ranking read the Catalog
	// instead of the index, once per reason every few minutes.
	OnVectorFallback func(reason string, err error)
}

// Service is the photo library Module. It must be the only accessor of its
// root directory, which in production is the data volume's photos subvolume
// owned by the photo service identity; the caller proves the volume is
// mounted before calling Open.
type Service struct {
	// media decodes HEIC and video. Its turns are shared with the Product
	// and Share Services, so there is no limit of its own here.
	media          MediaDecoder
	db             *sql.DB
	root           *os.Root
	rootPath       string
	release        string
	now            func() time.Time
	random         io.Reader
	trashRetention time.Duration
	maxImportBytes int64
	maxVideoBytes  int64
	// streams bounds the videos converting for playback at once.
	streams *mediaplay.Slots
	// admits reports whether incoming bytes still leave the data-volume
	// reserve free.
	admits          func(path string, incoming int64) (bool, error)
	location        *time.Location
	sharedLibraryID string
	// mediaWake tells RunMedia that an import queued work.
	mediaWake chan struct{}
	// ai runs local AI and owns what its rounds share (airunner.go).
	ai *aiRunner
	// filmMu keeps two saves of one film from both importing it.
	filmMu keylock.Map[filmKey]
	// compute is Options.Compute.
	compute MontageCompute
	// embedder encodes search queries, and detected holds the detector's best
	// score per class.
	embedder   Embedder
	detected   objectIndex
	labels     labels.Set
	labelIndex labelIndex
	// textRoute picks the photos whose text local AI reads, and routeIndex
	// holds its queries' vectors (textrouting.go).
	textRoute  textroute.Route
	routeIndex routeIndex
	// memories scores photos for the memories from their vectors, and
	// memoryIndex holds its phrases' vectors (memorysignals.go).
	memories    memories.Signals
	memoryIndex memoryIndex
	places      *places.Index
	// memoryLearn turns the memories' learning on ahead of
	// memories.Product.Learn, for the tests (memorylearn.go); memoryTrial
	// is Options.MemoryTrial.
	memoryLearn bool
	memoryTrial bool
	// objectCalibration says how search uses detections, and matcher finds
	// the detector classes a query names.
	objectCalibration objects.Calibration
	matcher           *objects.Matcher
	// searches keeps what image searches need for their later pages.
	searches imageSearches
	// vectors is the vector index ranking reads (vectorsearch.go), prepared
	// at most every prepareVectorsEvery and left alone for a while after it
	// fails (health); fallbacks rate the reports to onVectorFallback. check
	// hands searches to RunVectorCheck while checking says it runs
	// (vectorcheck.go). vectorChecked is the image collection the sync loop
	// last found in the index, and vectorRecheck asks the sync loop to look
	// again now (vectorsync.go).
	vectors          VectorIndex
	vectorsPrepared  atomic.Int64
	health           indexHealth
	onVectorFallback func(reason string, err error)
	fallbacks        vectorFallbacks
	check            chan vectorCheckQuery
	checking         atomic.Bool
	vectorChecked    atomic.Pointer[imagesCollection]
	// windowsChecked is the windows collection the sync loop last saw in
	// the index, and windowsAliased the collection it last found or put
	// the alias on (windowsync.go), which a search takes at its word
	// (windowsearch.go).
	windowsChecked atomic.Pointer[windowsCollection]
	windowsAliased atomic.Pointer[string]
	vectorRecheck  chan struct{}
	// closed ends background work the service starts itself when it closes.
	closed       context.Context
	closeWorkers context.CancelFunc
	// peopleCalibrations say how each kind of occurrence clusters.
	peopleCalibrations []PeopleCalibration

	// commitMu pairs every change to the set of content object files with the
	// catalog transaction that references or forgets them, so a purge never
	// unlinks an object that an import has just chosen to reuse.
	commitMu sync.Mutex
	// staging holds the names of staging files that imports are still writing.
	stagingMu sync.Mutex
	staging   map[string]struct{}
	// uploadWork counts the imports of resumable uploads still running.
	uploadWork sync.WaitGroup
	// imports lines up the resumable uploads whose bytes all arrived for an
	// import slot (startImports).
	imports importQueue
}

const (
	catalogFile = "catalog.db"
	objectsDir  = "objects"
	stagingDir  = "staging"
)

// Open prepares root, migrates its Catalog and ensures the shared library
// exists.
func Open(root string, options Options) (*Service, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("photo library root is empty")
	}
	root = filepath.Clean(root)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("create photo library root: %w", err)
	}
	opened, err := os.OpenRoot(root)
	if err != nil {
		return nil, fmt.Errorf("open photo library root: %w", err)
	}
	for _, dir := range []string{objectsDir, stagingDir, derivedDir, uploadsDir} {
		if err := opened.MkdirAll(dir, 0o700); err != nil {
			_ = opened.Close()
			return nil, fmt.Errorf("create %s: %w", dir, err)
		}
	}
	db, err := openCatalog(filepath.Join(root, catalogFile))
	if err != nil {
		_ = opened.Close()
		return nil, err
	}
	service := &Service{
		db: db, root: opened, rootPath: root, release: options.Release, media: options.Media, compute: options.Compute,
		streams: mediaplay.NewSlots(mediaplay.Conversions, mediaplay.ConversionWait),
		now:     options.Now, random: options.Random,
		trashRetention: options.TrashRetention, maxImportBytes: options.MaxImportBytes, maxVideoBytes: options.MaxVideoBytes,
		admits: capacity.Admits, location: options.Location, embedder: options.AI,
		staging: make(map[string]struct{}), mediaWake: make(chan struct{}, 1),
		searches: imageSearches{encoding: make(chan struct{}, 1)},
		check:    make(chan vectorCheckQuery, 1), vectorRecheck: make(chan struct{}, 1),
		vectors: options.Vectors, onVectorFallback: options.OnVectorFallback, places: options.Places,
		memoryTrial: options.MemoryTrial,
	}
	service.closed, service.closeWorkers = context.WithCancel(context.Background())
	service.ai = newAIRunner(service)
	if options.DisableCapacityReserve {
		service.admits = func(string, int64) (bool, error) { return true, nil }
	}
	if options.Labels != nil {
		service.labels = *options.Labels
	} else if service.labels, err = labels.V1(); err != nil {
		_ = service.Close()
		return nil, err
	}
	if options.TextRoute != nil {
		service.textRoute = *options.TextRoute
	} else if service.textRoute, err = textroute.V1(); err != nil {
		_ = service.Close()
		return nil, err
	}
	if options.Memories != nil {
		service.memories = *options.Memories
	} else if service.memories, err = memories.V1(); err != nil {
		_ = service.Close()
		return nil, err
	}
	table, err := objects.V1()
	if err != nil {
		_ = service.Close()
		return nil, err
	}
	service.matcher = objects.NewMatcher(table)
	if options.Objects != nil {
		service.objectCalibration = *options.Objects
	} else if service.objectCalibration, err = objects.V1Calibration(); err != nil {
		_ = service.Close()
		return nil, err
	}
	service.peopleCalibrations = defaultPeopleCalibrations
	if options.People != nil {
		service.peopleCalibrations = options.People
	}
	if service.now == nil {
		service.now = time.Now
	}
	if service.location == nil {
		service.location = time.Local
	}
	if service.random == nil {
		service.random = rand.Reader
	}
	if service.trashRetention <= 0 {
		service.trashRetention = DefaultTrashRetention
	}
	if service.maxImportBytes <= 0 {
		service.maxImportBytes = DefaultMaxImportBytes
	}
	if service.maxVideoBytes <= 0 {
		service.maxVideoBytes = DefaultMaxVideoBytes
	}
	if err := service.ensureSharedLibrary(); err != nil {
		_ = service.Close()
		return nil, err
	}
	if err := service.interruptUploads(context.Background()); err != nil {
		_ = service.Close()
		return nil, err
	}
	return service, nil
}

func (s *Service) Close() error {
	s.closeWorkers()
	s.stopImports()
	s.uploadWork.Wait()
	return errors.Join(s.db.Close(), s.root.Close())
}

// StoreInfo describes the store directory the service holds open, so a
// caller can tell whether the store's path still names it.
func (s *Service) StoreInfo() (os.FileInfo, error) { return s.root.Stat(".") }
