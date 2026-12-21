package main

import (
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/idna"

	containeragent "github.com/zhongwater123/A-NAS/internal/containers/agent"
	"github.com/zhongwater123/A-NAS/internal/envconfig"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	hostagent "github.com/zhongwater123/A-NAS/internal/hoststate/agent"
)

// Mode is how the Product Service reaches the host (ANAS_HOSTSTATE_MODE).
// It has no default: a NAS whose environment file lost the line must not
// start on simulated storage (#192).
type Mode string

const (
	// ModeAgent is a NAS: host state, privileged operations and every file
	// go through the Host Agent and its File Broker, photos and shares
	// through their own services, and FFmpeg through the FFmpeg worker.
	ModeAgent Mode = "agent"
	// ModeFake is development and tests: simulated disks and storage, a
	// local development volume, and the photo library, FFmpeg and Fake
	// containers in this process.
	ModeFake Mode = "fake"
)

// Where FFmpeg runs (ANAS_FFMPEG_WORKER).
const (
	mediaWorkerSocket   = "socket"
	mediaWorkerLocal    = "local"
	mediaWorkerDisabled = "disabled"
)

// How containers and apps are managed (ANAS_CONTAINERS_MODE).
const (
	containersFake     = "fake"
	containersAgent    = "agent"
	containersDisabled = "disabled"
)

// Config is the Product Service's configuration, resolved from the
// environment once at startup. loadConfig refuses an agent configuration
// that still carries a development adapter.
type Config struct {
	Mode Mode `env:"ANAS_HOSTSTATE_MODE"`
	// HTTPAddr must be a loopback address: the LAN reaches the API only
	// through Caddy (invariant 9), and the loopback checks for setup, the
	// local console and the terminal rely on it.
	HTTPAddr string `env:"ANAS_HTTP_ADDR" envDefault:"127.0.0.1:8080"`
	// InternetHTTPAddr is the internet entry's own loopback listener, which
	// Caddy's HTTPS site for InternetHost proxies to (ADR 0032). Both are set
	// or neither; without them the device has no internet entry.
	InternetHTTPAddr string `env:"ANAS_INTERNET_HTTP_ADDR"`
	InternetHost     string `env:"ANAS_INTERNET_HOST"`
	// FakeStorage picks the simulated host in fake mode: empty for the usual
	// disks, degraded for a volume that loses a disk (devstorage.go).
	FakeStorage string `env:"ANAS_FAKE_STORAGE"`
	// FakeUpdate picks the simulated system update in fake mode: empty for a
	// device installed with apt, image for one that runs the A-NAS image,
	// whose update waits for a restart.
	FakeUpdate string `env:"ANAS_FAKE_UPDATE"`
	// StateDir holds the SQLite stores and caches; it defaults to the user's
	// configuration directory.
	StateDir string `env:"ANAS_STATE_DIR"`
	// DataMount is the data volume; development defaults to a directory in
	// StateDir.
	DataMount string `env:"ANAS_DATA_MOUNT"`
	// HostAgentSocket defaults to the runtime directory of a user service.
	HostAgentSocket string `env:"ANAS_HOST_AGENT_SOCKET"`
	RuntimeDir      string `env:"XDG_RUNTIME_DIR"`
	// FileBrokerSocket defaults to the socket beside the Host Agent's.
	FileBrokerSocket string `env:"ANAS_FILE_BROKER_SOCKET"`
	PhotosSocket     string `env:"ANAS_PHOTOS_SOCKET" envDefault:"/run/a-nas-photos/photos.sock"`
	SharesSocket     string `env:"ANAS_SHARES_SOCKET" envDefault:"/run/a-nas-shares/shares.sock"`
	ShareFilesSocket string `env:"ANAS_SHARE_FILES_SOCKET" envDefault:"/run/a-nas-share-files/files.sock"`
	FamilySocket     string `env:"ANAS_FAMILY_SOCKET" envDefault:"/run/a-nas-family/family.sock"`
	// VideoCutEnabled mounts /api/v1/videocut, 剪辑中心 (ADR 0038). It stays off
	// until the first film can be made end to end; while off the desktop
	// shows no entry, and hiding the entry alone would not stop the API.
	VideoCutEnabled bool   `env:"ANAS_VIDEOCUT_ENABLED"`
	VideoCutSocket  string `env:"ANAS_VIDEOCUT_SOCKET" envDefault:"/run/a-nas-videocut/videocut.sock"`
	// WorkspaceSocket is the shared workspace's service (ADR 0040).
	WorkspaceSocket string `env:"ANAS_WORKSPACE_SOCKET" envDefault:"/run/a-nas-workspace/workspace.sock"`
	// VideoCutMusicSocket and VideoCutComputeSocket reach VideoCut's
	// Workers in development, where VideoCut runs in
	// this process; without them its songs wait.
	VideoCutPlanAnswers   string `env:"ANAS_VIDEOCUT_PLAN_ANSWERS"`
	VideoCutMusicSocket   string `env:"ANAS_VIDEOCUT_MUSIC_SOCKET"`
	VideoCutComputeSocket string `env:"ANAS_VIDEOCUT_COMPUTE_SOCKET"`
	// The isolated mounts are opt-in and only exist in the development
	// trial. The planner and the planning sandbox must not share a mount.
	TrialKeySocket string `env:"ANAS_TRIAL_KEY_SOCKET"`
	TrialPlanDir   string `env:"ANAS_TRIAL_PLAN_DIR"`
	TrialMCPDir    string `env:"ANAS_TRIAL_MCP_DIR"`
	// ModuleSocketDir holds the API sockets of installed removable modules
	// (ADR 0037).
	ModuleSocketDir string `env:"ANAS_MODULE_SOCKET_DIR" envDefault:"/run/a-nas-modules"`
	// MediaWorker is socket, local (FFmpeg in this process, development
	// only) or disabled; it defaults to socket on a NAS and local otherwise.
	MediaWorker string `env:"ANAS_FFMPEG_WORKER"`
	Media       MediaConfig
	// DevelopmentAISocket names an AI Worker for the photo library that
	// development runs in this process; on a NAS the photo service has its
	// own.
	DevelopmentAISocket string `env:"ANAS_AI_SOCKET"`
	// Containers is fake, agent or disabled; it defaults to fake in
	// development and disabled on a NAS, so a NAS never shows invented
	// containers or apps.
	Containers           string `env:"ANAS_CONTAINERS_MODE"`
	ContainerAgentSocket string `env:"ANAS_CONTAINER_AGENT_SOCKET"`
	// Terminal is enabled or disabled, the default (docs/specs/web-terminal.md).
	Terminal        string `env:"ANAS_TERMINAL" envDefault:"disabled"`
	TerminalEnabled bool   `env:"-"`
	// ScreensaverDirectory holds the local console's screen saver videos.
	ScreensaverDirectory string `env:"ANAS_SCREENSAVER_DIRECTORY"`
	// ScreensaverVideo is the variable releases before the pool named; its
	// directory is the pool.
	ScreensaverVideo string `env:"ANAS_SCREENSAVER_VIDEO"`
	// CompanionDirectory holds the companion's animations (install-media-pool.sh).
	CompanionDirectory string `env:"ANAS_COMPANION_DIRECTORY"`
	Assistant          AssistantConfig
	WebSearch          WebSearchConfig
	// HostAgentChangesSocket is the Host Agent's socket for the assistants'
	// changes. The Product Service once read the same name for the spike's
	// change broker; it refuses it now, so that neither meaning is taken for
	// the other.
	HostAgentChangesSocket string `env:"ANAS_ASSISTANT_CHANGES_SOCKET"`
	// AccountDeletionDelay shortens how long a deleted account waits before
	// it is removed, for the system test; products keep the 30 days.
	AccountDeletionDelay string        `env:"ANAS_ACCOUNT_DELETION_DELAY"`
	DeletionDelay        time.Duration `env:"-"`
}

// MediaConfig reaches the sandboxed FFmpeg worker. The Product, Photo and
// Share Services take their turns from the same slot directory, which the
// installer's tmpfiles entry creates, so together they never ask for more
// workers than the socket admits.
type MediaConfig struct {
	Socket string `env:"ANAS_FFMPEG_SOCKET" envDefault:"/run/a-nas-ffmpeg/ffmpeg.sock"`
	Slots  string `env:"ANAS_FFMPEG_SLOTS" envDefault:"/run/a-nas-ffmpeg/slots"`
}

func (m MediaConfig) client() ffmpegworker.Client {
	return ffmpegworker.Client{Socket: m.Socket, Slots: m.Slots}
}

// AssistantConfig configures the AI assistant (ADR 0024), which is off
// unless SocketDir names the members' instance sockets.
type AssistantConfig struct {
	SocketDir string `env:"ANAS_ASSISTANT_SOCKET_DIR"`
	// TokenDir lets development dial the instance sockets directly with
	// their tokens; a NAS always connects through the File Broker's session
	// gate (decision 10).
	TokenDir string `env:"ANAS_ASSISTANT_TOKEN_DIR"`
	// SpikeBrokerSocket is the product socket of the spike's change broker
	// (ai/assistant-spike/broker-spike), which runs the File Broker's executor
	// of the assistant's changes in development; a NAS uses the File Broker.
	SpikeBrokerSocket string `env:"ANAS_ASSISTANT_SPIKE_BROKER_SOCKET"`
	// VideoCutPrompts holds VideoCut's prompts for the members' VNAS, the
	// film page assistant's among them (#887 12e); the package installs them.
	VideoCutPrompts string `env:"ANAS_ASSISTANT_VIDEOCUT_PROMPTS" envDefault:"/usr/lib/a-nas/assistant/videocut-prompts"`
}

// WebSearchConfig reaches the built-in SearXNG service (ADR 0030); the
// installer writes all three on a NAS. Without a socket, development answers
// with a fake that reaches no engine.
type WebSearchConfig struct {
	Socket string `env:"ANAS_WEB_SEARCH_SOCKET"`
	// Release is the release's search directory, with SearXNG's pin,
	// license and source.
	Release string `env:"ANAS_WEB_SEARCH_RELEASE"`
	// SecretFile is SearXNG's environment file, whose secret also signs
	// thumbnail addresses.
	SecretFile string `env:"ANAS_WEB_SEARCH_SECRET_FILE"`
}

// Live says the Product Service runs on a NAS through the Host Agent.
func (c Config) Live() bool { return c.Mode == ModeAgent }

// loadConfig resolves and validates the Product Service's configuration. It
// reports every problem at once, each naming its variable.
func loadConfig(environment map[string]string) (Config, error) {
	c, err := envconfig.Parse[Config](environment)
	if err != nil {
		return Config{}, err
	}
	var problems []error
	problem := func(err error) {
		if err != nil {
			problems = append(problems, err)
		}
	}
	path := func(name string, value *string) {
		cleaned, err := envconfig.AbsolutePath(name, *value)
		problem(err)
		*value = cleaned
	}
	switch c.Mode {
	case ModeAgent, ModeFake:
	case "":
		return Config{}, errors.New("ANAS_HOSTSTATE_MODE is not set: agent on a NAS, fake for development")
	default:
		return Config{}, errors.New("ANAS_HOSTSTATE_MODE must be agent or fake")
	}
	live := c.Live()
	problem(loopbackAddress("ANAS_HTTP_ADDR", c.HTTPAddr))
	c.DeletionDelay, err = envconfig.PositiveDuration("ANAS_ACCOUNT_DELETION_DELAY", c.AccountDeletionDelay)
	problem(err)
	switch {
	case c.FakeStorage == "":
	case live:
		problem(errors.New("ANAS_FAKE_STORAGE applies to fake mode only"))
	case c.FakeStorage != fakeStorageDegraded:
		problem(fmt.Errorf("ANAS_FAKE_STORAGE must be empty or %s", fakeStorageDegraded))
	}
	switch {
	case c.FakeUpdate == "":
	case live:
		problem(errors.New("ANAS_FAKE_UPDATE applies to fake mode only"))
	case c.FakeUpdate != fakeUpdateImage:
		problem(fmt.Errorf("ANAS_FAKE_UPDATE must be empty or %s", fakeUpdateImage))
	}
	switch {
	case c.InternetHTTPAddr == "" && c.InternetHost == "":
	case c.InternetHTTPAddr == "" || c.InternetHost == "":
		problem(errors.New("ANAS_INTERNET_HTTP_ADDR and ANAS_INTERNET_HOST turn the internet entry on together; set both or neither"))
	default:
		problem(loopbackAddress("ANAS_INTERNET_HTTP_ADDR", c.InternetHTTPAddr))
		if c.InternetHTTPAddr == c.HTTPAddr {
			problem(errors.New("ANAS_INTERNET_HTTP_ADDR must differ from ANAS_HTTP_ADDR: requests are told apart by the listener they arrive on"))
		}
		host, err := domainName(c.InternetHost)
		problem(err)
		c.InternetHost = host
	}

	if c.StateDir != "" {
		path("ANAS_STATE_DIR", &c.StateDir)
	} else if directory, err := os.UserConfigDir(); err != nil {
		problem(fmt.Errorf("ANAS_STATE_DIR is not set and there is no user configuration directory: %w", err))
	} else {
		c.StateDir = filepath.Join(directory, "a-nas", "state")
	}
	path("ANAS_DATA_MOUNT", &c.DataMount)
	if c.DataMount == "" {
		c.DataMount = filepath.Join(c.StateDir, "development-volume")
		if live {
			c.DataMount = "/srv/a-nas/data"
		}
	}
	// Problems are reported in the order of these lists, the same every time.
	for _, variable := range []struct {
		name  string
		value *string
	}{
		{"ANAS_PHOTOS_SOCKET", &c.PhotosSocket}, {"ANAS_SHARES_SOCKET", &c.SharesSocket},
		{"ANAS_SHARE_FILES_SOCKET", &c.ShareFilesSocket}, {"ANAS_FAMILY_SOCKET", &c.FamilySocket}, {"ANAS_VIDEOCUT_SOCKET", &c.VideoCutSocket},
		{"ANAS_WORKSPACE_SOCKET", &c.WorkspaceSocket}, {"ANAS_MODULE_SOCKET_DIR", &c.ModuleSocketDir},
		{"ANAS_FFMPEG_SOCKET", &c.Media.Socket},
		{"ANAS_FFMPEG_SLOTS", &c.Media.Slots}, {"ANAS_SCREENSAVER_DIRECTORY", &c.ScreensaverDirectory},
		{"ANAS_COMPANION_DIRECTORY", &c.CompanionDirectory},
		{"ANAS_ASSISTANT_SOCKET_DIR", &c.Assistant.SocketDir}, {"ANAS_WEB_SEARCH_SOCKET", &c.WebSearch.Socket},
		{"ANAS_WEB_SEARCH_RELEASE", &c.WebSearch.Release}, {"ANAS_WEB_SEARCH_SECRET_FILE", &c.WebSearch.SecretFile},
	} {
		path(variable.name, variable.value)
	}
	if live {
		socket, err := hostagent.SocketPath(c.HostAgentSocket, c.RuntimeDir)
		problem(err)
		c.HostAgentSocket = socket
		path("ANAS_FILE_BROKER_SOCKET", &c.FileBrokerSocket)
		if c.FileBrokerSocket == "" && socket != "" {
			c.FileBrokerSocket = filepath.Join(filepath.Dir(socket), "file-broker.sock")
		}
	}

	if c.MediaWorker == "" {
		c.MediaWorker = mediaWorkerLocal
		if live {
			c.MediaWorker = mediaWorkerSocket
		}
	}
	switch c.MediaWorker {
	case mediaWorkerSocket, mediaWorkerDisabled:
	case mediaWorkerLocal:
		if live {
			problem(errors.New("ANAS_FFMPEG_WORKER=local runs FFmpeg in the Product Service, which a NAS never does (invariant 16)"))
		}
	default:
		problem(errors.New("ANAS_FFMPEG_WORKER must be socket, local or disabled"))
	}

	if c.Containers == "" {
		c.Containers = containersFake
		if live {
			c.Containers = containersDisabled
		}
	}
	switch c.Containers {
	case containersDisabled:
	case containersAgent:
		socket, err := containeragent.SocketPath(c.ContainerAgentSocket)
		problem(err)
		c.ContainerAgentSocket = socket
	case containersFake:
		if live {
			problem(errors.New("ANAS_CONTAINERS_MODE=fake shows invented containers and apps; a NAS uses agent or disabled"))
		}
	default:
		problem(errors.New("ANAS_CONTAINERS_MODE must be fake, agent or disabled"))
	}

	switch c.Terminal {
	case "enabled":
		c.TerminalEnabled = true
	case "disabled":
	default:
		problem(errors.New("ANAS_TERMINAL must be enabled or disabled"))
	}

	if c.ScreensaverDirectory == "" {
		c.ScreensaverDirectory = "/var/lib/a-nas/screensavers/current"
		if c.ScreensaverVideo != "" {
			c.ScreensaverDirectory = filepath.Dir(c.ScreensaverVideo)
		}
	}

	if c.CompanionDirectory == "" {
		c.CompanionDirectory = "/var/lib/a-nas/companion/current"
	}

	if c.TrialPlanDir != "" || c.TrialMCPDir != "" || c.TrialKeySocket != "" {
		path("ANAS_TRIAL_KEY_SOCKET", &c.TrialKeySocket)
		path("ANAS_TRIAL_PLAN_DIR", &c.TrialPlanDir)
		path("ANAS_TRIAL_MCP_DIR", &c.TrialMCPDir)
		if live || c.InternetHTTPAddr != "" || c.TrialKeySocket == "" || !c.VideoCutEnabled || c.VideoCutPlanAnswers != "" || c.TrialPlanDir == "" ||
			c.TrialMCPDir == "" || c.TrialMCPDir == c.TrialPlanDir {
			problem(errors.New("ANAS_TRIAL_PLAN_DIR, ANAS_TRIAL_MCP_DIR and ANAS_TRIAL_KEY_SOCKET require separate mounts, development VideoCut and no fixed answers"))
		}
	}
	if c.HostAgentChangesSocket != "" {
		problem(errors.New("ANAS_ASSISTANT_CHANGES_SOCKET is the Host Agent's; the Product Service's stand-in for development is ANAS_ASSISTANT_SPIKE_BROKER_SOCKET"))
	}
	if live {
		for _, variable := range []struct{ name, value string }{
			{"ANAS_AI_SOCKET", c.DevelopmentAISocket},
			{"ANAS_ASSISTANT_TOKEN_DIR", c.Assistant.TokenDir},
			{"ANAS_ASSISTANT_SPIKE_BROKER_SOCKET", c.Assistant.SpikeBrokerSocket},
		} {
			if variable.value != "" {
				problem(fmt.Errorf("%s is for development only; on a NAS that goes through its own service", variable.name))
			}
		}
	}
	if len(problems) > 0 {
		return Config{}, errors.Join(problems...)
	}
	return c, nil
}

// loopbackAddress accepts only a loopback IP and a port.
func loopbackAddress(name, address string) error {
	host, _, err := net.SplitHostPort(address)
	if err == nil {
		var ip netip.Addr
		if ip, err = netip.ParseAddr(host); err == nil && !ip.IsLoopback() {
			err = errors.New("not loopback")
		}
	}
	if err != nil {
		return fmt.Errorf("%s must be a loopback address and port such as 127.0.0.1:8080; browsers reach the API only through Caddy: %w", name, err)
	}
	return nil
}

// domainName accepts the internet entry's domain as it can be registered: at
// least two labels, the last not all digits so that an IP address is not
// taken for one. It returns the name as browsers send it in Host: in lower
// case, an internationalized name in its ASCII form.
func domainName(name string) (string, error) {
	host, err := idna.Registration.ToASCII(strings.ToLower(name))
	labels := strings.Split(host, ".")
	if err == nil && (len(labels) < 2 || strings.Trim(labels[len(labels)-1], "0123456789") == "") {
		err = errors.New("not a domain name")
	}
	if err != nil {
		return "", fmt.Errorf("ANAS_INTERNET_HOST must be the domain the internet entry serves, such as nas.example.com: %w", err)
	}
	return host, nil
}

// photoServiceConfig configures the photo service (ADR 0011), which runs
// from this binary as its own process and identity.
type photoServiceConfig struct {
	Root          string `env:"ANAS_PHOTOS_ROOT" envDefault:"/srv/a-nas/data/photos"`
	Socket        string `env:"ANAS_PHOTOS_SOCKET" envDefault:"/run/a-nas-photos/photos.sock"`
	SessionSocket string `env:"ANAS_PHOTO_SESSION_SOCKET" envDefault:"/run/a-nas-sessions/photos.sock"`
	// AssistantSocket serves members' AI assistants (ADR 0024), which are
	// not shipped yet, so it is off unless named. A socket unit may hold it
	// (FileDescriptorName=assistant) so that it outlives restarts.
	AssistantSocket string `env:"ANAS_PHOTOS_ASSISTANT_SOCKET"`
	// Without the AI component the socket is absent and photos wait for it.
	AISocket string `env:"ANAS_AI_SOCKET" envDefault:"/run/a-nas-ai/ai.sock"`
	// ComputeSocket is the VideoCut compute Worker, which cuts the cards of
	// the videos VideoCut asks about (ADR 0038).
	ComputeSocket string `env:"ANAS_VIDEOCUT_COMPUTE_SOCKET" envDefault:"/run/a-nas-videocut-compute/compute.sock"`
	// VectorSocket reaches the photo service's own vector index (ADR 0028);
	// the unit names it, and without it the index is off.
	VectorSocket string `env:"ANAS_PHOTOS_VECTOR_SOCKET"`
	// QuietPeriod shortens how long the library must go unused before AI
	// work starts, for the system test; products keep the default.
	QuietPeriod string        `env:"ANAS_PHOTOS_AI_QUIET_PERIOD"`
	Quiet       time.Duration `env:"-"`
	// VectorIdleTimeout shortens how long an unused connection to the vector
	// index stays open, for the system test; products keep the default.
	VectorIdleTimeout string        `env:"ANAS_PHOTOS_VECTOR_IDLE_TIMEOUT"`
	VectorIdle        time.Duration `env:"-"`
	Media             MediaConfig
}

// loadPhotoServiceConfig resolves and validates the photo service's
// configuration, reporting every problem at once.
func loadPhotoServiceConfig(environment map[string]string) (photoServiceConfig, error) {
	c, err := envconfig.Parse[photoServiceConfig](environment)
	if err != nil {
		return photoServiceConfig{}, err
	}
	problems := absolutePaths(map[string]*string{
		"ANAS_PHOTOS_ROOT": &c.Root, "ANAS_PHOTOS_SOCKET": &c.Socket, "ANAS_PHOTO_SESSION_SOCKET": &c.SessionSocket,
		"ANAS_PHOTOS_ASSISTANT_SOCKET": &c.AssistantSocket, "ANAS_AI_SOCKET": &c.AISocket, "ANAS_PHOTOS_VECTOR_SOCKET": &c.VectorSocket,
		"ANAS_VIDEOCUT_COMPUTE_SOCKET": &c.ComputeSocket,
		"ANAS_FFMPEG_SOCKET":           &c.Media.Socket, "ANAS_FFMPEG_SLOTS": &c.Media.Slots,
	})
	if c.Quiet, err = envconfig.PositiveDuration("ANAS_PHOTOS_AI_QUIET_PERIOD", c.QuietPeriod); err != nil {
		problems = append(problems, err)
	}
	if c.VectorIdle, err = envconfig.PositiveDuration("ANAS_PHOTOS_VECTOR_IDLE_TIMEOUT", c.VectorIdleTimeout); err != nil {
		problems = append(problems, err)
	}
	if len(problems) > 0 {
		return photoServiceConfig{}, errors.Join(problems...)
	}
	return c, nil
}

// absolutePaths cleans each variable's path and names, in the order of the
// names, every one that is not absolute.
func absolutePaths(variables map[string]*string) []error {
	var problems []error
	for _, name := range slices.Sorted(maps.Keys(variables)) {
		cleaned, err := envconfig.AbsolutePath(name, *variables[name])
		if err != nil {
			problems = append(problems, err)
		}
		*variables[name] = cleaned
	}
	return problems
}

// shareServiceConfig configures the share service (ADR 0023), which runs
// from this binary as its own process and identity.
type shareServiceConfig struct {
	Root          string `env:"ANAS_SHARES_ROOT" envDefault:"/srv/a-nas/data/shares"`
	Socket        string `env:"ANAS_SHARES_SOCKET" envDefault:"/run/a-nas-shares/shares.sock"`
	FilesSocket   string `env:"ANAS_SHARE_FILES_SOCKET" envDefault:"/run/a-nas-share-files/files.sock"`
	SessionSocket string `env:"ANAS_SHARE_SESSION_SOCKET" envDefault:"/run/a-nas-share-sessions/shares.sock"`
	Media         MediaConfig
}

// loadShareServiceConfig resolves and validates the share service's
// configuration, reporting every problem at once.
func loadShareServiceConfig(environment map[string]string) (shareServiceConfig, error) {
	c, err := envconfig.Parse[shareServiceConfig](environment)
	if err != nil {
		return shareServiceConfig{}, err
	}
	problems := absolutePaths(map[string]*string{
		"ANAS_SHARES_ROOT": &c.Root, "ANAS_SHARES_SOCKET": &c.Socket, "ANAS_SHARE_FILES_SOCKET": &c.FilesSocket,
		"ANAS_SHARE_SESSION_SOCKET": &c.SessionSocket, "ANAS_FFMPEG_SOCKET": &c.Media.Socket, "ANAS_FFMPEG_SLOTS": &c.Media.Slots,
	})
	if len(problems) > 0 {
		return shareServiceConfig{}, errors.Join(problems...)
	}
	return c, nil
}

// videoCutServiceConfig configures the VideoCut service (ADR 0038), which runs
// from this binary as its own process and identity.
type videoCutServiceConfig struct {
	Root          string `env:"ANAS_VIDEOCUT_ROOT" envDefault:"/srv/a-nas/data/videocut"`
	Socket        string `env:"ANAS_VIDEOCUT_SOCKET" envDefault:"/run/a-nas-videocut/videocut.sock"`
	SessionSocket string `env:"ANAS_VIDEOCUT_SESSION_SOCKET" envDefault:"/run/a-nas-videocut-sessions/videocut.sock"`
	// GrantSocket is the photo library's socket for project grants, which
	// only this service's account reaches (ADR 0038 decision 3).
	GrantSocket string `env:"ANAS_PHOTOS_GRANT_SOCKET" envDefault:"/run/a-nas-photos-grants/grants.sock"`
	// Media decodes and probes the songs and renders the films.
	Media MediaConfig
	// MusicSocket reaches the music analysis Worker, allin1 in a runtime of
	// its own (anas-videocut-music.socket); ComputeSocket the compute
	// Worker (anas-videocut-compute.socket). While either is missing, songs
	// wait.
	MusicSocket   string `env:"ANAS_VIDEOCUT_MUSIC_SOCKET" envDefault:"/run/a-nas-videocut-music/music.sock"`
	ComputeSocket string `env:"ANAS_VIDEOCUT_COMPUTE_SOCKET" envDefault:"/run/a-nas-videocut-compute/compute.sock"`
	// PlanAnswers names a directory of fixed plans (pick.json, shots.json)
	// that stand in for the AI assistant's planning, which is not shipped
	// yet (M9): the development machine and the system test only. Without
	// it VideoCut makes no film.
	PlanAnswers string `env:"ANAS_VIDEOCUT_PLAN_ANSWERS"`
	// AssistantSocket is where members' planning instances and root's
	// planner reach VideoCut when systemd does not hold the
	// socket (development); PlanMarkers is where the planner finds who has
	// a job to plan (docs/architecture/videocut-planning-session.md).
	AssistantSocket string `env:"ANAS_VIDEOCUT_ASSISTANT_SOCKET"`
	PlanMarkers     string `env:"ANAS_VIDEOCUT_PLAN_MARKERS" envDefault:"/run/a-nas-videocut/plans"`
}

// loadVideoCutServiceConfig resolves and validates the VideoCut service's
// configuration, reporting every problem at once.
func loadVideoCutServiceConfig(environment map[string]string) (videoCutServiceConfig, error) {
	c, err := envconfig.Parse[videoCutServiceConfig](environment)
	if err != nil {
		return videoCutServiceConfig{}, err
	}
	problems := absolutePaths(map[string]*string{
		"ANAS_VIDEOCUT_ROOT": &c.Root, "ANAS_VIDEOCUT_SOCKET": &c.Socket, "ANAS_VIDEOCUT_SESSION_SOCKET": &c.SessionSocket,
		"ANAS_PHOTOS_GRANT_SOCKET": &c.GrantSocket, "ANAS_FFMPEG_SOCKET": &c.Media.Socket, "ANAS_FFMPEG_SLOTS": &c.Media.Slots,
		"ANAS_VIDEOCUT_MUSIC_SOCKET": &c.MusicSocket, "ANAS_VIDEOCUT_COMPUTE_SOCKET": &c.ComputeSocket, "ANAS_VIDEOCUT_PLAN_ANSWERS": &c.PlanAnswers,
		"ANAS_VIDEOCUT_ASSISTANT_SOCKET": &c.AssistantSocket, "ANAS_VIDEOCUT_PLAN_MARKERS": &c.PlanMarkers,
	})
	if len(problems) > 0 {
		return videoCutServiceConfig{}, errors.Join(problems...)
	}
	return c, nil
}

// workspaceServiceConfig configures the shared workspace's service (ADR
// 0040), which runs from this binary as its own process and identity.
type workspaceServiceConfig struct {
	Root          string `env:"ANAS_WORKSPACE_ROOT" envDefault:"/srv/a-nas/data/workspace"`
	Socket        string `env:"ANAS_WORKSPACE_SOCKET" envDefault:"/run/a-nas-workspace/workspace.sock"`
	SessionSocket string `env:"ANAS_WORKSPACE_SESSION_SOCKET" envDefault:"/run/a-nas-workspace-sessions/workspace.sock"`
}

// loadWorkspaceServiceConfig resolves and validates the workspace service's
// configuration, reporting every problem at once.
func loadWorkspaceServiceConfig(environment map[string]string) (workspaceServiceConfig, error) {
	c, err := envconfig.Parse[workspaceServiceConfig](environment)
	if err != nil {
		return workspaceServiceConfig{}, err
	}
	problems := absolutePaths(map[string]*string{
		"ANAS_WORKSPACE_ROOT": &c.Root, "ANAS_WORKSPACE_SOCKET": &c.Socket, "ANAS_WORKSPACE_SESSION_SOCKET": &c.SessionSocket,
	})
	if len(problems) > 0 {
		return workspaceServiceConfig{}, errors.Join(problems...)
	}
	return c, nil
}

// familyServiceConfig configures the family service (ADR 0029), which runs
// from this binary as its own process and identity.
type familyServiceConfig struct {
	Root          string `env:"ANAS_FAMILY_ROOT" envDefault:"/srv/a-nas/data/family"`
	Socket        string `env:"ANAS_FAMILY_SOCKET" envDefault:"/run/a-nas-family/family.sock"`
	SessionSocket string `env:"ANAS_FAMILY_SESSION_SOCKET" envDefault:"/run/a-nas-family-sessions/family.sock"`
	// PhotosSocket is the photo service, which the family service asks, with
	// the reader's session, which channel photos the reader can see.
	PhotosSocket string `env:"ANAS_PHOTOS_SOCKET" envDefault:"/run/a-nas-photos/photos.sock"`
	Media        MediaConfig
}

// loadFamilyServiceConfig resolves and validates the family service's
// configuration, reporting every problem at once.
func loadFamilyServiceConfig(environment map[string]string) (familyServiceConfig, error) {
	c, err := envconfig.Parse[familyServiceConfig](environment)
	if err != nil {
		return familyServiceConfig{}, err
	}
	problems := absolutePaths(map[string]*string{
		"ANAS_FAMILY_ROOT": &c.Root, "ANAS_FAMILY_SOCKET": &c.Socket, "ANAS_FAMILY_SESSION_SOCKET": &c.SessionSocket,
		"ANAS_PHOTOS_SOCKET": &c.PhotosSocket, "ANAS_FFMPEG_SOCKET": &c.Media.Socket, "ANAS_FFMPEG_SLOTS": &c.Media.Slots,
	})
	if len(problems) > 0 {
		return familyServiceConfig{}, errors.Join(problems...)
	}
	return c, nil
}
