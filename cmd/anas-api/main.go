package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/coreos/go-systemd/v22/activation"
	"golang.org/x/sync/errgroup"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/aiworker"
	"github.com/zhongwater123/A-NAS/internal/appid"
	"github.com/zhongwater123/A-NAS/internal/appstore"
	appstoreagent "github.com/zhongwater123/A-NAS/internal/appstore/agent"
	fakeappstore "github.com/zhongwater123/A-NAS/internal/appstore/fake"
	"github.com/zhongwater123/A-NAS/internal/appstoreapi"
	"github.com/zhongwater123/A-NAS/internal/assistantapi"
	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/assistantkeyapi"
	"github.com/zhongwater123/A-NAS/internal/containers"
	containeragent "github.com/zhongwater123/A-NAS/internal/containers/agent"
	fakecontainers "github.com/zhongwater123/A-NAS/internal/containers/fake"
	"github.com/zhongwater123/A-NAS/internal/containersapi"
	"github.com/zhongwater123/A-NAS/internal/datavolume"
	"github.com/zhongwater123/A-NAS/internal/envconfig"
	"github.com/zhongwater123/A-NAS/internal/feedback"
	"github.com/zhongwater123/A-NAS/internal/feedbackapi"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/filebroker"
	"github.com/zhongwater123/A-NAS/internal/filepreview"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/agent"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/httpidle"
	"github.com/zhongwater123/A-NAS/internal/media"
	"github.com/zhongwater123/A-NAS/internal/mediaapi"
	"github.com/zhongwater123/A-NAS/internal/music"
	"github.com/zhongwater123/A-NAS/internal/personalization"
	"github.com/zhongwater123/A-NAS/internal/phonehotspot"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
	"github.com/zhongwater123/A-NAS/internal/sessionlookup"
	"github.com/zhongwater123/A-NAS/internal/storage"
	"github.com/zhongwater123/A-NAS/internal/systemlog"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
	"github.com/zhongwater123/A-NAS/internal/systemupdateapi"
	"github.com/zhongwater123/A-NAS/internal/terminal"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/transfersapi"
	"github.com/zhongwater123/A-NAS/internal/vectorindex"
	"github.com/zhongwater123/A-NAS/internal/videocut"
	videocutdomain "github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
	"github.com/zhongwater123/A-NAS/internal/webentry"
	"github.com/zhongwater123/A-NAS/internal/websearch"
	"github.com/zhongwater123/A-NAS/internal/websearchapi"
	"github.com/zhongwater123/A-NAS/internal/webui"
)

var version = "dev"

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	// The photo service runs from the same binary as its own process and
	// identity (ADR 0011), so releases keep two hashed binaries.
	// systemd starts a FFmpeg worker per connection, with the connection as
	// standard input (ADR 0017).
	if len(os.Args) == 2 && os.Args[1] == ffmpegWorkerCommand {
		if err := runFFmpegWorker(); err != nil {
			logger.Error("A-NAS FFmpeg worker failed", "error", err)
			os.Exit(1)
		}
		return
	}
	// A command run by hand writes its table, not the service's log.
	if len(os.Args) >= 2 && os.Args[1] == videoCutExportCommand {
		if err := runVideoCutExport(os.Args[2:], os.Stdout, os.Stderr); err != nil {
			fmt.Fprintln(os.Stderr, "anas-api "+videoCutExportCommand+":", err)
			os.Exit(1)
		}
		return
	}
	// Code without a logger of its own, such as decode guards, logs here too.
	slog.SetDefault(logger)
	if len(os.Args) == 2 && os.Args[1] == "share-service" {
		if err := runShareService(logger); err != nil {
			logger.Error("A-NAS share service stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == videoCutServiceCommand {
		if err := runVideoCutService(logger); err != nil {
			logger.Error("A-NAS VideoCut service stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == workspaceServiceCommand {
		if err := runWorkspaceService(logger); err != nil {
			logger.Error("A-NAS workspace service stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == familyServiceCommand {
		if err := runFamilyService(logger); err != nil {
			logger.Error("A-NAS family service stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == photoServiceCommand {
		if err := runPhotoService(logger); err != nil {
			logger.Error("A-NAS photo service stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	if err := run(logger); err != nil {
		logger.Error("A-NAS API stopped", "error", err)
		os.Exit(1)
	}
}

const (
	photoServiceCommand = "photo-service"
	ffmpegWorkerCommand = "ffmpeg-worker"
)

func runFFmpegWorker() error {
	if os.Geteuid() == 0 {
		return errors.New("the FFmpeg worker must run under its own dynamic identity, never root")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return ffmpegworker.ServeStandardInput(ctx, ffmpegworker.Tools{FFmpeg: "/usr/bin/ffmpeg", FFprobe: "/usr/bin/ffprobe", HEIFThumbnailer: "/usr/bin/heif-thumbnailer"})
}

func runPhotoService(logger *slog.Logger) error {
	if os.Geteuid() == 0 {
		return errors.New("the photo service must run as its own identity, never root")
	}
	config, err := loadPhotoServiceConfig(envconfig.Environment())
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	lookup := sessionlookup.NewClient(config.SessionSocket)
	var vectors photos.VectorIndex
	if config.VectorSocket != "" {
		client := vectorindex.New(config.VectorSocket, vectorindex.Options{Logger: logger, IdleTimeout: config.VectorIdle})
		defer func() { _ = client.Close() }()
		vectors = client
	}
	return photoservice.Run(ctx, photoservice.Config{
		Root:                config.Root,
		SocketPath:          config.Socket,
		Sessions:            lookup,
		AssistantSocketPath: config.AssistantSocket,
		Accounts:            lookup,
		Logger:              logger,
		AI:                  aiworker.Client{SocketPath: config.AISocket},
		AIQuietPeriod:       config.Quiet,
		Photos: photos.Options{Media: config.Media.client(), Release: version,
			Compute: photoservice.MontageCompute(videocutcompute.Client{SocketPath: config.ComputeSocket})},
		Vectors: vectors,
	})
}

func run(logger *slog.Logger) error {
	config, err := loadConfig(envconfig.Environment())
	if err != nil {
		return err
	}
	live, stateDirectory, volumeRoot := config.Live(), config.StateDir, config.DataMount
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Background work stops as soon as the process is told to stop, while
	// open requests drain, so that both fit in the unit's TimeoutStopSec; or
	// when the server fails. run waits for it before returning, and so before
	// the deferred closes of the stores it writes to.
	background, stopBackground := context.WithCancel(ctx)
	defer stopBackground()
	var tasks errgroup.Group
	if err := os.MkdirAll(stateDirectory, 0o700); err != nil {
		return err
	}
	reader, dataSource, operations, err := configuredServices(config)
	if err != nil {
		return err
	}
	// Development shows invented service logs; the Host Agent reads the
	// journal (ADR 0020).
	var systemLogs systemlog.Reader = systemlog.NewFake(nil)
	if logs, ok := operations.(systemlog.Reader); ok && live {
		systemLogs = logs
	}
	accountStore, err := accounts.OpenSQLite(filepath.Join(stateDirectory, "control.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "control.db", accountStore)
	fileStore, err := files.OpenSQLite(filepath.Join(stateDirectory, "files.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "files.db", fileStore)
	storageStore, err := storage.OpenSQLite(filepath.Join(stateDirectory, "storage.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "storage.db", storageStore)
	accountService := accounts.NewService(accountStore, operations, accounts.Options{DeletionDelay: config.DeletionDelay})
	storageService, err := storage.OpenService(reader, operations, storage.Options{Store: storageStore})
	if err != nil {
		return err
	}
	defer storageService.Close()
	terminalConfig := terminal.Config{Enabled: config.TerminalEnabled}
	var broker *filebroker.Client
	var fileService *files.Service
	var volumeGuard files.VolumeGuard
	if live {
		// The guard runs before every file request, so the expected UUID
		// comes from the stored volume, not from a Host Agent disk read; the
		// guard itself proves the mounted volume carries it.
		volumeGuard = sandboxedVolumeGuard{files.BtrfsVolumeGuard{ExpectedFilesystemUUID: func(context.Context) (string, error) {
			return storageService.DataVolumeFilesystemUUID(), nil
		}}}
		broker = filebroker.NewClient(config.FileBrokerSocket)
		fileService = files.NewService(fileStore, volumeRoot, accountService, broker, files.Options{
			VolumeGuard: volumeGuard, SnapshotBackend: operations,
		})
		// Terminal shells run as the signed-in administrator, not as a-nas.
		terminalConfig.Spawner = broker
	} else {
		if err := os.MkdirAll(volumeRoot, 0o700); err != nil {
			return err
		}
		fileService = files.NewLocalService(fileStore, volumeRoot, accountService, files.Options{AllowUnverifiedVolume: true})
	}
	// The media center and the music library share one FFmpeg boundary and
	// adapt its operations to their own needs (ADR 0017, ADR 0018).
	mediaWorker := configuredFFmpegWorker(config)
	musicStore, err := music.OpenSQLite(filepath.Join(stateDirectory, "music.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "music.db", musicStore)
	// Runs before the deferred musicStore.Close, after the server stopped.
	musicService := music.New(musicStore, filepath.Join(stateDirectory, "music-covers"), fileService, accountService, music.Options{Logger: logger, Worker: mediaWorker})
	defer musicService.Close()
	// The Product Service cannot reach the data volume in production; there
	// the photo service owns the photos subvolume under its own identity and
	// the Product Service only forwards the photo API to it (ADR 0011).
	// Development opens the library in this process.
	var photoService *photos.Service
	var photoAI photos.Embedder
	var photoGate *photoservice.Gate
	photoAPI := photoservice.Proxy(config.PhotosSocket, logger)
	var videoCutGrants videocut.Grants
	if !live {
		// Development reaches an AI Worker only when ANAS_AI_SOCKET names
		// one, so development without the AI component keeps local AI off.
		if config.DevelopmentAISocket != "" {
			photoAI = aiworker.Client{SocketPath: config.DevelopmentAISocket}
		}
		photoOptions := photos.Options{AI: photoAI, Media: mediaWorker}
		if config.VideoCutEnabled && config.VideoCutComputeSocket != "" {
			photoOptions.Compute = photoservice.MontageCompute(videocutcompute.Client{SocketPath: config.VideoCutComputeSocket})
		}
		photoService, err = photos.Open(filepath.Join(volumeRoot, "photos"), photoOptions)
		if err != nil {
			return err
		}
		defer closeAtExit(logger, "photo library", photoService)
		// Requests find their caller, and keep AI work waiting, as in the
		// photo service, with this process's account store for the Host
		// Agent's session directory.
		sessions := accounts.NewSessionDirectory(filepath.Join(stateDirectory, "control.db"))
		defer closeAtExit(logger, "session directory", sessions)
		photoGate = photoservice.NewGate(photoservice.QuietPeriod, logger)
		photoAPI = photoservice.Local(photoService, sessions, photoGate, logger)
		videoCutGrants = photoservice.LocalGrants(photoService, sessions, photoGate, logger)
	}
	mediaStore, err := media.OpenSQLite(filepath.Join(stateDirectory, "media.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "media.db", mediaStore)
	var processor media.Processor
	if mediaWorker != nil {
		processor = media.WorkerProcessor{Worker: mediaWorker}
	}
	previewService, err := filepreview.NewWithCache(fileService, mediaWorker, filepath.Join(stateDirectory, "file-previews"))
	if err != nil {
		logger.Warn("file preview disk cache unavailable; using memory cache", "error", err)
		previewService = filepreview.New(fileService, mediaWorker)
	}
	mediaService, err := media.NewService(mediaStore, media.Options{
		Files: fileService, Spaces: accountService, Sessions: accountService.RememberedSessions,
		Processor: processor, CacheDir: filepath.Join(stateDirectory, "media-cache"), Logger: logger,
	})
	if err != nil {
		return err
	}
	defer mediaService.Close()
	feedbackStore, err := feedback.Open(filepath.Join(stateDirectory, "feedback.db"), feedback.Options{})
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "feedback.db", feedbackStore)
	personalizationStore, err := personalization.Open(filepath.Join(stateDirectory, "personalization.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "personalization.db", personalizationStore)
	webSearchStore, err := websearch.OpenStore(filepath.Join(stateDirectory, "web-search.db"))
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "web-search.db", webSearchStore)
	webSearch, err := configuredWebSearch(config, webSearchStore, operations, logger)
	if err != nil {
		return err
	}
	transferService, err := transfers.Open(filepath.Join(stateDirectory, "transfers.db"), fileService, accountService, transfers.Options{
		Sessions: accountService.RememberedSessions, FilesChanged: mediaService.SpaceChanged, Logger: logger,
	})
	if err != nil {
		return err
	}
	defer closeAtExit(logger, "transfers.db", transferService)
	transferAPI, err := transfersapi.New(transferService, logger)
	if err != nil {
		return err
	}
	terminals := terminal.New(terminalConfig, logger)

	containerManager, appStore, containerSource, err := configuredContainers(config)
	if err != nil {
		return err
	}

	appOptions := appstoreapi.Options{Host: fakeappstore.Host{}, Logger: logger}
	if live {
		host, ok := operations.(appid.Host)
		if !ok {
			return errors.New("host agent client cannot prepare apps")
		}
		appOptions.Host = host
		appOptions.VolumeReady = func(ctx context.Context) error { return volumeGuard.Check(ctx, volumeRoot, false) }
	}

	shareAPI, removeShares, closeShares, err := configuredShares(ctx, config, accountService, fileService, mediaWorker, logger)
	if err != nil {
		return err
	}
	defer closeShares()
	familyAPI, removeFamily, closeFamily, err := configuredFamily(config, accountService, photoAPI, mediaWorker, logger)
	if err != nil {
		return err
	}
	defer closeFamily()
	assistantKey, err := configuredAssistantKey(config, operations)
	if err != nil {
		return err
	}
	registrar := planGrants(broker)
	var trial *protocol.TrialPlanning
	if config.TrialPlanDir != "" {
		trial, err = protocol.NewTrialPlanning(config.TrialPlanDir, config.TrialMCPDir, accountService, assistantKey)
		if err != nil {
			return err
		}
		assistantKey, registrar = trial, trial
	}
	var videoCutMedia videocut.Media
	if mediaWorker != nil {
		videoCutMedia = mediaWorker
	}
	videoCutAPI, removeVideoCut, closeVideoCut, err := configuredVideoCut(background, config, videoCutGrants, videoCutMedia, trial, logger)
	if err != nil {
		return err
	}
	defer closeVideoCut()
	workspaceAPI, removeWorkspace, closeWorkspace, err := configuredWorkspace(config, filepath.Join(stateDirectory, "control.db"), logger)
	if err != nil {
		return err
	}
	defer closeWorkspace()
	// The assistants' companion tools call from the member's own UID; the
	// account store says whose it is.
	uids := accounts.NewSessionDirectory(filepath.Join(stateDirectory, "control.db"))
	defer closeAtExit(logger, "account directory", uids)
	moduleRegistry, closeModules, err := configuredModules(background, config, uids, logger)
	if err != nil {
		return err
	}
	defer closeModules()
	assistant := assistantAPI(background, config.Assistant, logger, broker, accountService, uids, assistantKey)
	hotspot, _ := operations.(phonehotspot.Switch)
	if config.Mode == ModeFake {
		hotspot = &phonehotspot.Memory{}
	}
	systemUpdate := systemupdateapi.New(configuredSystemUpdate(config, operations),
		updateWork(storageService, appStore), accountService, logger)
	apiHandler := httpapi.NewProduct(httpapi.ProductDependencies{
		Reader: reader, DataSource: dataSource, ProductVersion: version,
		Accounts: accountService, Files: fileService, Storage: storageService, Personalization: personalizationStore,
		Terminal:     terminals,
		Containers:   containersapi.New(containerManager, containerSource, logger),
		Apps:         appstoreapi.New(appStore, appstoreapi.DataSource(containerSource), appOptions),
		AppShortcuts: appstoreapi.NewShortcuts(appStore),
		Photos:       photoAPI,
		Shares:       shareAPI,
		Family:       familyAPI,
		VideoCut:     videoCutAPI,
		Workspace:    workspaceAPI,
		PlanGrants:   registrar,
		Modules:      moduleRegistry,
		Media:        mediaapi.New(mediaService, logger),
		Music:        musicService,
		FilePreviews: previewService,
		Feedback:     feedbackapi.New(feedbackStore, logger),
		Transfers:    transferAPI,
		Assistant:    assistant,
		// The film page's sentences go to the member's planning instance (#887 12e).
		VideoCutAssistant: filmPageAssistant(background, config, broker, videoCutAPI, logger),
		// Signing in keeps the member's assistant running (ADR 0024).
		AssistantKeeper: assistant,
		AssistantKey:    assistantkeyapi.New(assistantKey, logger),
		SystemLogs:      systemLogs,
		WebSearch:       websearchapi.New(webSearch, websearch.NewRelease(config.WebSearch.Release), logger),
		PhoneHotspot:    hotspot,
		SystemUpdate:    systemUpdate,
		// Web uploads and other changes rescan the media libraries of their
		// space a few seconds later.
		FilesChanged: mediaService.SpaceChanged,
		Logger:       logger,
	})
	handler, err := webui.NewWithOptions(apiHandler, webui.Options{
		ScreensaverDirectory: config.ScreensaverDirectory,
		CompanionDirectory:   config.CompanionDirectory,
	})
	if err != nil {
		return err
	}
	tasks.Go(func() error { syncIdentities(background, accountService.SyncIdentities, logger); return nil })
	tasks.Go(func() error { runDirectoryReconciliation(background, accountService, fileService, logger); return nil })
	// Deleted accounts are removed once their 30 days are over
	// (docs/specs/account-enable-and-delete.md).
	deletionSteps := accountDeletionSteps(config, accountService, photoService, fileService, removeShares, removeFamily, removeVideoCut,
		removeWorkspace, musicService, mediaService, transferService)
	tasks.Go(func() error { accountService.RunDeletions(background, deletionSteps, logger); return nil })
	// The Host Agent takes scheduled snapshots, so they need no session. A
	// snapshot that stopping interrupts is deleted again before the catalog
	// closes.
	tasks.Go(func() error { fileService.RunSnapshotSchedules(background, accountService, logger); return nil })
	tasks.Go(func() error { mediaService.Run(background); return nil })
	// Its last flush of transfer progress lands before transfers.db closes.
	tasks.Go(func() error { transferService.Run(background); return nil })
	// Installs by itself in the window the administrator chose.
	tasks.Go(func() error { systemUpdate.Run(background, 5*time.Minute); return nil })
	if photoService != nil {
		tasks.Go(func() error {
			photoservice.RunBackground(background, photoService, logger, photoAI, photoGate, nil, photoservice.VectorCheckInterval)
			return nil
		})
	}
	// The assistant's kept instances record task notices in control.db.
	tasks.Go(func() error {
		<-background.Done()
		assistant.Wait()
		return nil
	})
	servers, err := listen(config, handler, logger)
	if companion := companionListener(); companion != nil && err == nil {
		servers = append(servers, listening{assistant.CompanionServer(), companion})
	}
	if err == nil {
		logger.Info("A-NAS API listening", "address", config.HTTPAddr, "internet_address", config.InternetHTTPAddr, "internet_host", config.InternetHost,
			"version", version, "data_source", dataSource, "terminal", config.TerminalEnabled, "containers", containerManager != nil)
		err = serve(ctx, servers, terminals, logger)
	}
	stopBackground()
	_ = tasks.Wait()
	return err
}

// listening is a server and the listener it serves.
type listening struct {
	server   *http.Server
	listener net.Listener
}

// listen opens the API's listeners: the main one, for the local console and
// the LAN entry, and the internet entry's own when it is configured
// (ADR 0032), whose requests are marked as the internet's.
func listen(config Config, handler http.Handler, logger *slog.Logger) ([]listening, error) {
	type entry struct {
		address string
		handler http.Handler
	}
	if config.TrialPlanDir != "" {
		handler = singleMemberTrial(handler)
	}
	entries := []entry{{config.HTTPAddr, handler}}
	if config.InternetHTTPAddr != "" {
		entries = append(entries, entry{config.InternetHTTPAddr, webentry.InternetHandler(config.InternetHost, handler)})
	}
	var servers []listening
	for _, entry := range entries {
		listener, err := net.Listen("tcp", entry.address)
		if err != nil {
			for _, opened := range servers {
				_ = opened.listener.Close()
			}
			return nil, err
		}
		servers = append(servers, listening{apiServer(entry.address, entry.handler, logger), listener})
	}
	return servers, nil
}

// companionListener is the socket of the companion tools of members'
// assistants (#412) when systemd hands it over, named "companion"
// (deploy/systemd/system/anas-companion-assistant.socket). systemd holds it, so
// it outlives restarts of this service and the copies bound into running
// sandboxes keep working. Without it those tools answer that no desktop is in
// use.
func companionListener() net.Listener {
	listeners, err := activation.ListenersWithNames()
	if err != nil || len(listeners["companion"]) == 0 {
		return nil
	}
	return listeners["companion"][0]
}

func apiServer(address string, handler http.Handler, logger *slog.Logger) *http.Server {
	return &http.Server{
		// Uploads, downloads and video streams take as long as they keep
		// moving; a client that stops for requestIdle is let go.
		Addr: address, Handler: httpidle.Handler(handler, requestIdle), ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20,
		// Panics in handlers and TLS or protocol errors are logged as JSON
		// like everything else.
		ErrorLog: slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}
}

// requestIdle is how long a read of a request's body or a write of its
// response may wait on the client (internal/httpidle, #192).
const requestIdle = time.Minute

// shutdownGrace is how long stopping waits for open requests. The system
// unit's TimeoutStopSec of 20 s leaves room for the background work that is
// still stopping then.
var shutdownGrace = 15 * time.Second

// serve runs each server on its listener until the process is told to stop
// or a server fails, which stops the others too. Stopping ends the terminal
// sessions, which hijacked their connections, while it waits shutdownGrace
// for the other requests; each has the whole grace period. Connections still
// open then, such as long media, music or download streams, are closed, which
// is not a failure.
func serve(ctx context.Context, servers []listening, terminals *terminal.Handler, logger *slog.Logger) error {
	listenError := make(chan error, len(servers))
	for _, s := range servers {
		go func() { listenError <- s.server.Serve(s.listener) }()
	}
	var failed error
	running := len(servers)
	select {
	case failed = <-listenError:
		running--
	case <-ctx.Done():
	}
	logger.Info("A-NAS API shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
	defer cancel()
	terminalsEnded := make(chan struct{})
	go func() {
		defer close(terminalsEnded)
		if err := terminals.Shutdown(shutdownCtx); err != nil {
			logger.Warn("terminal sessions did not end in time", "error", err)
		}
	}()
	var stopping sync.WaitGroup
	for _, s := range servers {
		stopping.Go(func() {
			if err := s.server.Shutdown(shutdownCtx); err != nil {
				logger.Warn("requests still open when stopping were cut off", "address", s.server.Addr, "error", err)
				_ = s.server.Close()
			}
		})
	}
	stopping.Wait()
	<-terminalsEnded
	for range running {
		if err := <-listenError; failed == nil && !errors.Is(err, http.ErrServerClosed) {
			failed = err
		}
	}
	return failed
}

// closeAtExit closes what run opened, once the server has stopped. The
// process is on its way out, so a failure can only be logged.
func closeAtExit(logger *slog.Logger, name string, closer io.Closer) {
	if err := closer.Close(); err != nil {
		logger.Error("A-NAS API could not close a store", "store", name, "error", err)
	}
}

// sandboxedVolumeGuard proves only that the intended data volume is mounted.
// The Product Service's ProtectSystem=strict view always shows the volume
// read-only, and it never writes there: File Broker workers report a
// read-only volume as unavailable, and the Host Agent rechecks writability
// before it prepares app folders.
type sandboxedVolumeGuard struct{ files.VolumeGuard }

func (g sandboxedVolumeGuard) Check(ctx context.Context, volumeRoot string, _ bool) error {
	return g.VolumeGuard.Check(ctx, volumeRoot, false)
}

// configuredFFmpegWorker picks where FFmpeg runs. Production uses the
// sandboxed worker socket; development runs FFmpeg in this process when it
// is installed, and otherwise the media center and music work without it.
func configuredFFmpegWorker(config Config) ffmpegworker.Worker {
	switch config.MediaWorker {
	case mediaWorkerSocket:
		return config.Media.client()
	case mediaWorkerLocal:
		if tools, ok := ffmpegworker.LocalTools(); ok {
			return ffmpegworker.Local{Tools: tools}
		}
	}
	return nil
}

// The pause before synchronizing identities again after a failure, doubling
// up to identitySyncRetryMax. Tests shorten them.
var (
	identitySyncRetryMin = 2 * time.Second
	identitySyncRetryMax = 15 * time.Minute
)

// syncIdentities converges host accounts on the control plane at startup, so
// accounts created before ADR 0008 receive their A-NAS UID and groups, and
// disabled accounts lose their SMB sessions. It tries again until it
// succeeds: when both services restart together, the Host Agent may not be
// accepting connections yet.
func syncIdentities(ctx context.Context, sync func(context.Context) error, logger *slog.Logger) {
	delay := identitySyncRetryMin
	for attempt := 1; ; attempt++ {
		syncCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		err := sync(syncCtx)
		cancel()
		if err == nil {
			logger.InfoContext(ctx, "identity synchronization succeeded", "attempt", attempt)
			return
		}
		if ctx.Err() != nil {
			return
		}
		logger.ErrorContext(ctx, "identity synchronization failed", "error", err, "attempt", attempt, "retry", delay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, identitySyncRetryMax)
	}
}

func runDirectoryReconciliation(ctx context.Context, accountService *accounts.Service, fileService *files.Service, logger *slog.Logger) {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			// File operations run as the user through the File Broker, which
			// needs a valid session; users without one are reconciled on their
			// next visit.
			for _, session := range accountService.RememberedSessions(ctx) {
				userCtx := accounts.WithSessionToken(ctx, session.Token)
				if err := fileService.ReconcileVisibleSpaces(userCtx, session.User); err != nil && !errors.Is(err, files.ErrVolumeUnavailable) {
					logger.ErrorContext(ctx, "directory reconciliation failed", "user_id", session.User.ID, "error", err)
				}
			}
		}
	}
}

type productOperations interface {
	accounts.CredentialProvisioner
	storage.VolumeExecutor
	files.SnapshotBackend
}

// configuredWebSearch reaches SearXNG and the Host Agent's switch on a NAS
// (ADR 0030). A NAS whose environment names no socket has web search
// unavailable rather than invented; development searches a fake that
// reaches no engine, behind a switch in memory.
func configuredWebSearch(config Config, store *websearch.Store, operations productOperations, logger *slog.Logger) (*websearch.Service, error) {
	options := websearch.Options{Settings: store, ThumbnailPath: websearchapi.ThumbnailPath, Logger: logger}
	if config.Live() {
		power, ok := operations.(websearch.Switch)
		if !ok {
			return nil, errors.New("host agent client cannot switch web search")
		}
		options.Switch = power
	} else {
		options.Backend, options.Switch, options.Secret = websearch.Fake{Delay: websearch.FakeDelay}, websearch.NewMemorySwitch(true), []byte(rand.Text())
	}
	if config.WebSearch.Socket != "" {
		options.Backend = websearch.NewSearXNG(config.WebSearch.Socket)
		// Without the secret, searches still work; results only lack thumbnails.
		secret, err := websearch.ReadSecret(config.WebSearch.SecretFile)
		if err != nil {
			logger.Error("web search shows no thumbnails: SearXNG's secret cannot be read", "error", err)
		}
		options.Secret = secret
	}
	return websearch.New(options), nil
}

// configuredAssistantKey reaches the AI assistant's model key in the Host Agent on a NAS
// (ADR 0024). Only an explicitly configured development trial has a gateway.
func configuredAssistantKey(config Config, operations productOperations) (assistantkey.Keeper, error) {
	if !config.Live() {
		if config.TrialKeySocket != "" {
			return newTrialKey(config.TrialKeySocket), nil
		}
		return &assistantkey.Memory{}, nil
	}
	keeper, ok := operations.(assistantkey.Keeper)
	if !ok {
		return nil, errors.New("host agent client cannot keep the assistant's key")
	}
	return keeper, nil
}

// configuredSystemUpdate reaches the system update service through the Host
// Agent on a NAS (docs/specs/system-update.md). Development has one in
// memory with two development builds numbered as scripts/release-version.sh
// numbers them, the newer waiting to be installed; ANAS_FAKE_UPDATE=image
// makes it a device that runs the A-NAS image.
func configuredSystemUpdate(config Config, operations productOperations) systemupdate.Updater {
	if config.Live() {
		updater, ok := operations.(systemupdate.Updater)
		if !ok {
			return nil
		}
		return updater
	}
	return systemupdate.NewMemory("1.0.1~rc.6+dev20261112.79+g83bb9db1c0de",
		"1.0.1~rc.6+dev20261113.80+g4e842653a1b2", 4*time.Second, config.FakeUpdate == fakeUpdateImage)
}

// fakeUpdateImage is ANAS_FAKE_UPDATE's value for a device that runs the
// A-NAS image.
const fakeUpdateImage = "image"

// updateWork names what an install waits for: a storage plan that runs or a
// conversion of the data volume, and an app that installs or uninstalls.
func updateWork(storageService *storage.Service, apps appstore.Store) systemupdateapi.Work {
	return func(ctx context.Context) []string {
		var waiting []string
		storageBusy := false
		for _, plan := range storageService.UnfinishedPlans() {
			if plan.State == storage.PlanStateRunning {
				storageBusy = true
			}
		}
		if volumes, err := storageService.ListVolumes(ctx); err == nil {
			for _, volume := range volumes {
				if volume.Conversion != nil && volume.Conversion.State == datavolume.ConversionRunning {
					storageBusy = true
				}
			}
		}
		if storageBusy {
			waiting = append(waiting, "storage")
		}
		if apps != nil {
			if statuses, err := apps.Apps(ctx); err == nil {
				for _, app := range statuses {
					if app.Job != nil && app.Job.State == appstore.JobRunning {
						waiting = append(waiting, "apps")
						break
					}
				}
			}
		}
		return waiting
	}
}

// configuredServices reaches the host through the Host Agent on a NAS, and
// through simulated disks and storage in development, of the host that
// ANAS_FAKE_STORAGE names.
func configuredServices(config Config) (hoststate.Observer, httpapi.DataSource, productOperations, error) {
	if config.Live() {
		client := agent.NewClient(config.HostAgentSocket)
		return client, httpapi.DataSourceLive, client, nil
	}
	simulated, err := developmentStorage(config.FakeStorage)
	if err != nil {
		return nil, "", nil, err
	}
	return simulated, httpapi.DataSourceSimulated, &developmentOperations{simulatedStorage: simulated, volume: config.DataMount}, nil
}

// developmentOperations stand in for the Host Agent in fake mode. volume is
// the development volume, whose folders are the spaces.
type developmentOperations struct {
	*simulatedStorage
	volume string
}

func (*developmentOperations) SetCredential(context.Context, accounts.CredentialRequest) error {
	return nil
}
func (*developmentOperations) DisableCredential(context.Context, string) error { return nil }
func (*developmentOperations) EnableCredential(context.Context, accounts.EnableRequest) error {
	return nil
}

// RemoveAccount moves a deleted account's development space, a folder of the
// development volume, into the administrator's without its trash, or deletes
// it, as the Host Agent does with its subvolume: a later account of the same
// name, whose space is the same folder, starts empty.
func (o *developmentOperations) RemoveAccount(_ context.Context, removal accounts.AccountRemoval) (string, error) {
	private := filepath.Join(o.volume, "spaces", "private")
	source := filepath.Join(private, removal.Username)
	if removal.TransferTo == "" {
		return "", os.RemoveAll(source)
	}
	if _, err := os.Lstat(source); errors.Is(err, os.ErrNotExist) {
		return "", nil
	} else if err != nil {
		return "", err
	}
	if err := os.RemoveAll(filepath.Join(source, ".a-nas-trash")); err != nil {
		return "", err
	}
	target := filepath.Join(private, removal.TransferTo)
	if err := os.MkdirAll(target, 0o700); err != nil {
		return "", err
	}
	for n := 1; n < 1000; n++ {
		folder := removal.Folder
		if n > 1 {
			folder = fmt.Sprintf("%s (%d)", removal.Folder, n)
		}
		if _, err := os.Lstat(filepath.Join(target, folder)); errors.Is(err, os.ErrNotExist) {
			return folder, os.Rename(source, filepath.Join(target, folder))
		} else if err != nil {
			return "", err
		}
	}
	return "", fmt.Errorf("no free name for %q", removal.Folder)
}

// Development volumes have no ACLs; viewing access is decided by the Policy.
func (*developmentOperations) GrantViewing(context.Context, accounts.ViewingRequest) error {
	return nil
}
func (*developmentOperations) RevokeViewing(context.Context, string) error { return nil }
func (*developmentOperations) Create(context.Context, string, string) error {
	return errors.New("development snapshot backend is not configured")
}
func (*developmentOperations) Objects(context.Context, string, func(files.SnapshotObject) error) error {
	return files.ErrNotFound
}
func (*developmentOperations) Open(context.Context, string, string) (io.ReadCloser, files.SnapshotObject, error) {
	return nil, files.SnapshotObject{}, files.ErrNotFound
}
func (*developmentOperations) Delete(context.Context, string, string) error { return files.ErrNotFound }
func (*developmentOperations) Survey(context.Context, []string) (files.SnapshotSurvey, error) {
	return files.SnapshotSurvey{}, errors.New("development snapshot backend is not configured")
}

// configuredContainers selects container management and the App Center
// together, since both run through the container agent.
func configuredContainers(config Config) (containers.Manager, appstore.Store, containersapi.DataSource, error) {
	switch config.Containers {
	case containersFake:
		apps, err := fakeappstore.New(700 * time.Millisecond)
		if err != nil {
			return nil, nil, "", err
		}
		return fakecontainers.New(), apps, containersapi.DataSourceSimulated, nil
	case containersAgent:
		socket := config.ContainerAgentSocket
		return containeragent.NewClient(socket), appstoreagent.NewClient(socket), containersapi.DataSourceLive, nil
	default:
		return nil, nil, containersapi.DataSourceLive, nil
	}
}

// assistantAPI configures the AI assistant (ADR 0024). Without a socket
// directory it answers assistant_unavailable and the desktop keeps the
// assistant as planned. On a NAS every connection to a member's instance goes
// through the File Broker, the session gate (decision 10), which also
// executes the assistant's changes and has a scheduled task run now;
// development dials the sockets directly with their tokens, may name the
// spike's change broker, and cannot run a task now. The account store
// keeps the notices of the members' scheduled tasks, and uids names the member
// behind a companion tool's call. Its background work ends with background.
func assistantAPI(background context.Context, config AssistantConfig, logger *slog.Logger, broker *filebroker.Client, notices assistantapi.TaskNotices,
	uids assistantapi.AccountResolver, key assistantkey.Keeper) *assistantapi.Handler {
	options := assistantapi.Options{SocketDir: config.SocketDir, Notices: notices, Accounts: uids, Key: key, Logger: logger, Context: background}
	switch {
	case config.SocketDir == "":
	case broker != nil:
		options.Connector = gatedAssistant{broker}
	default:
		options.Connector = assistantapi.NewSocketConnector(config.SocketDir, config.TokenDir)
	}
	if broker != nil && config.SocketDir != "" {
		options.Tasks = roundTasks{broker}
	}
	switch {
	case broker != nil:
		options.Changes = executedChanges{broker}
	case config.SpikeBrokerSocket != "":
		options.Changes = assistantapi.BrokerChanges(config.SpikeBrokerSocket)
	}
	return assistantapi.New(options)
}

// executedChanges is the File Broker's executor of the assistant's changes. It
// acts for the member whose session the request carries, whatever account
// the caller names.
type executedChanges struct{ broker *filebroker.Client }

func (e executedChanges) Prepare(ctx context.Context, _ string, submission assistantapi.Submission) (assistantapi.Change, error) {
	return asChange(e.broker.PrepareChange(ctx, submission.SessionID, submission.RequestID, submission.Args))
}

func (e executedChanges) Decide(ctx context.Context, _, id string, decision assistantapi.Decision) (assistantapi.Change, error) {
	return asChange(e.broker.DecideChange(ctx, id, string(decision)))
}

func (e executedChanges) Get(ctx context.Context, _, id string) (assistantapi.Change, error) {
	return asChange(e.broker.GetChange(ctx, id))
}

func asChange(raw json.RawMessage, err error) (assistantapi.Change, error) {
	switch {
	case errors.Is(err, filebroker.ErrChangeInvalid):
		return assistantapi.Change{}, fmt.Errorf("%w: %v", assistantapi.ErrInvalidSubmission, err)
	case errors.Is(err, filebroker.ErrChangeDecided):
		return assistantapi.Change{}, assistantapi.ErrChangeDecided
	case errors.Is(err, filebroker.ErrChangeNotFound):
		return assistantapi.Change{}, assistantapi.ErrChangeNotFound
	case errors.Is(err, files.ErrForbidden):
		return assistantapi.Change{}, assistantapi.ErrChangeSession
	case err != nil:
		return assistantapi.Change{}, err
	}
	var change assistantapi.Change
	if err := json.Unmarshal(raw, &change); err != nil || change.ID == "" {
		return assistantapi.Change{}, errors.New("the executor answered without a change")
	}
	change.Raw = raw
	return change, nil
}

// roundTasks has a member's scheduled task run now through the File Broker,
// which checks the session itself and starts a round of the member's tasks.
type roundTasks struct{ broker *filebroker.Client }

func (t roundTasks) RunTask(ctx context.Context, task string) error {
	err := t.broker.RunAssistantTask(ctx, task)
	if errors.Is(err, files.ErrForbidden) {
		return assistantapi.ErrSessionRejected
	}
	return err
}

// gatedAssistant reaches a member's assistant through the File Broker, which
// checks the session itself and cuts the connection when it ends.
type gatedAssistant struct{ broker *filebroker.Client }

func (g gatedAssistant) Connect(ctx context.Context, account string, fresh bool) (net.Conn, string, error) {
	conn, err := g.broker.ConnectAssistant(ctx, fresh)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil, "", assistantapi.ErrNoAssistant
	case errors.Is(err, files.ErrForbidden):
		return nil, "", assistantapi.ErrSessionRejected
	case err != nil:
		return nil, "", err
	}
	if conn.Username != account {
		_ = conn.Close()
		return nil, "", assistantapi.ErrSessionRejected
	}
	return conn, conn.Token, nil
}

// filmPageAssistant asks members' planning instances the film page's
// sentences through the File Broker's session gate (#887 12e), where there
// is one and VNAS and VideoCut are on; nil leaves them to VideoCut, which
// answers assistant_unavailable. The conversations left unused are removed
// until background ends.
func filmPageAssistant(background context.Context, config Config, broker *filebroker.Client, videoCut http.Handler, logger *slog.Logger) protocol.AssistantAsker {
	if broker == nil || config.Assistant.SocketDir == "" || !config.VideoCutEnabled {
		return nil
	}
	// The prompt is VideoCut's template, installed beside the planning's
	// (ai/anas_videocut/prompts); without it the sentences go to VideoCut,
	// which answers assistant_unavailable.
	template, err := os.ReadFile(filepath.Join(config.Assistant.VideoCutPrompts, videocutdomain.AssistantPromptVersion+".md"))
	if err != nil {
		logger.Warn("the film page's assistant is off: its prompt is not installed", "error", err)
		return nil
	}
	asker := assistantapi.NewCutAsker(gatedPlan{broker}, cutRecords{protocol.ConversationRecords{VideoCut: videoCut}}, logger)
	go asker.Run(background)
	return cutAssistant{asker: asker, template: string(template)}
}

// cutAssistant is the CutAsker as the VideoCut API asks it, with the prompt's
// template.
type cutAssistant struct {
	asker    *assistantapi.CutAsker
	template string
}

func (c cutAssistant) Ask(ctx context.Context, account, project, conversation, token, text string, settled func(context.Context) (bool, error)) protocol.AssistantTurn {
	prompt := videocutdomain.FillAssistantPrompt(c.template, token, text)
	return protocol.AssistantTurn(c.asker.Ask(ctx, account, project, conversation, prompt, settled))
}

func (c cutAssistant) Warm(ctx context.Context, account, project, conversation string) {
	c.asker.Warm(ctx, account, project, conversation)
}

func (c cutAssistant) Leave(ctx context.Context, account, project, conversation string) {
	c.asker.Leave(ctx, account, project, conversation)
}

// cutRecords are VideoCut's records of the openings' conversations, as the
// CutAsker keeps them.
type cutRecords struct{ protocol.ConversationRecords }

func (r cutRecords) List(ctx context.Context) ([]assistantapi.CutRecord, error) {
	items, err := r.ConversationRecords.List(ctx)
	if err != nil {
		return nil, err
	}
	records := make([]assistantapi.CutRecord, 0, len(items))
	for _, item := range items {
		records = append(records, assistantapi.CutRecord{Project: item.ProjectID, Conversation: item.ConversationID, Stored: item.StoredSessionID, Used: item.UsedAt,
			Left: !item.LeftAt.IsZero()})
	}
	return records, nil
}

// gatedPlan reaches a member's planning instance through the File Broker,
// as gatedAssistant their VNAS.
type gatedPlan struct{ broker *filebroker.Client }

func (g gatedPlan) Connect(ctx context.Context, account string, fresh bool) (net.Conn, string, error) {
	conn, err := g.broker.ConnectAssistantPlan(ctx, fresh)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil, "", assistantapi.ErrNoAssistant
	case errors.Is(err, files.ErrForbidden):
		return nil, "", assistantapi.ErrSessionRejected
	case err != nil:
		return nil, "", err
	}
	if conn.Username != account {
		_ = conn.Close()
		return nil, "", assistantapi.ErrSessionRejected
	}
	return conn, conn.Token, nil
}

// planGrants registers planning grants through the File Broker, where
// there is one.
func planGrants(broker *filebroker.Client) protocol.PlanRegistrar {
	if broker == nil {
		return nil
	}
	return broker
}
