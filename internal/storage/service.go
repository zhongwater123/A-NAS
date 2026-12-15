// Package storage coordinates safe, high-level data-volume operations.
package storage

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/capacity"
	"github.com/zhongwater123/A-NAS/internal/datavolume"
	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

var (
	ErrDiskNotFound   = errors.New("disk not found")
	ErrPlanNotFound   = errors.New("execution plan not found")
	ErrPlanExpired    = errors.New("execution plan expired")
	ErrConfirmation   = errors.New("confirmation phrase does not match")
	ErrInvalidLayout  = errors.New("the layout does not fit the number of disks")
	ErrLayoutTooSmall = errors.New("the files on the data volume do not fit the layout")
	// ErrLayoutChange: disks join a volume on several disks in its layout;
	// changing the layout is a step of its own (M3 of the disk-roles spec).
	ErrLayoutChange       = errors.New("disks join a volume on several disks in its layout")
	ErrDiskTooSmall       = errors.New("the new disk is smaller than the one it replaces")
	ErrReplaceOneDisk     = errors.New("a replacement takes exactly one disk")
	ErrOperationAttention = errors.New("operation needs administrator attention")
)

// maxPlanDisks bounds one plan; a home NAS has a handful of bays.
const maxPlanDisks = 8

type PlanState string

const (
	PlanStatePlanned        PlanState = "planned"
	PlanStateConfirmed      PlanState = "confirmed"
	PlanStateRunning        PlanState = "running"
	PlanStateSucceeded      PlanState = "succeeded"
	PlanStateFailed         PlanState = "failed"
	PlanStateNeedsAttention PlanState = "needs_attention"
	PlanStateExpired        PlanState = "expired"
	// PlanStateCancelled: the administrator gave the plan up before it ran.
	PlanStateCancelled PlanState = "cancelled"
)

type Action struct {
	Kind        string `json:"kind"`
	Description string `json:"description"`
}

// Signature is a format found on a disk that erasing it destroys.
type Signature struct {
	Type  string `json:"type"`
	Label string `json:"label,omitempty"`
}

// PlannedDisk is a disk a plan erases, as identified when planning.
type PlannedDisk struct {
	ID            string      `json:"id"`
	Model         string      `json:"model"`
	CapacityBytes uint64      `json:"capacityBytes"`
	Fingerprint   string      `json:"fingerprint"`
	Signatures    []Signature `json:"signatures"`
}

type ExecutionPlan struct {
	ID     string        `json:"id"`
	Kind   PlanKind      `json:"kind"`
	Layout Layout        `json:"layout"`
	Disks  []PlannedDisk `json:"disks"`
	// CapacityBeforeBytes and CapacityAfterBytes estimate the space for
	// files before and after the plan; there is no before for a new volume.
	CapacityBeforeBytes uint64    `json:"capacityBeforeBytes,omitempty"`
	CapacityAfterBytes  uint64    `json:"capacityAfterBytes"`
	ConfirmationPhrase  string    `json:"confirmationPhrase"`
	Actions             []Action  `json:"actions"`
	State               PlanState `json:"state"`
	// Step is the step the host is at while the plan runs, or the one it
	// stopped in when the plan needs attention.
	Step OperationStep `json:"step,omitempty"`
	// Progress is how far a rebuild has come, in percent, while it runs.
	Progress  int       `json:"progress,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	Failure   string    `json:"failure,omitempty"`
	Volume    *Volume   `json:"volume,omitempty"`
}

// UnmarshalJSON also reads plans stored before data volumes could span
// disks, which named one disk at the top level.
func (p *ExecutionPlan) UnmarshalJSON(data []byte) error {
	type document ExecutionPlan
	var decoded struct {
		document
		DiskID        string   `json:"diskId"`
		DiskModel     string   `json:"diskModel"`
		CapacityBytes uint64   `json:"capacityBytes"`
		Fingerprint   string   `json:"fingerprint"`
		Signatures    []string `json:"signatures"`
	}
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*p = ExecutionPlan(decoded.document)
	if p.Kind == "" {
		p.Kind, p.Layout, p.CapacityAfterBytes = PlanKindCreateVolume, LayoutSingle, decoded.CapacityBytes
		disk := PlannedDisk{ID: decoded.DiskID, Model: decoded.DiskModel, CapacityBytes: decoded.CapacityBytes, Fingerprint: decoded.Fingerprint, Signatures: []Signature{}}
		for _, signature := range decoded.Signatures {
			disk.Signatures = append(disk.Signatures, Signature{Type: signature})
		}
		p.Disks = []PlannedDisk{disk}
	}
	return nil
}

type Options struct {
	// Now and NewID default to time.Now and random plan IDs. Planning
	// requests call both outside the service's lock, and the goroutine that
	// follows a running plan calls Now when it saves the plan, so both must
	// be safe for concurrent use, as the defaults are.
	Now   func() time.Time
	NewID func() string
	Store *Store
	// PollInterval is how often a running operation is asked about; one
	// second when zero.
	PollInterval time.Duration
}

type Store struct{ db *sql.DB }

// databaseSchema is storage.db's (sqlitedb.Migrate). Its baseline is the
// structure from before steps; a change is a new step with the Down that undoes
// it (ADR 0034).
var databaseSchema = sqlitedb.Schema{
	Name:     "storage.db",
	Baseline: sqlitedb.Statements(baselineStatements + activity.IndexStatement),
}

const baselineStatements = `CREATE TABLE IF NOT EXISTS storage_plans (
    id TEXT PRIMARY KEY,
    document_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
`

func OpenSQLite(path string) (*Store, error) {
	db, err := sqlitedb.Open(path, sqlitedb.Options{})
	if err != nil {
		return nil, err
	}
	if err := sqlitedb.Migrate(context.Background(), db, databaseSchema); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

type Service struct {
	reader       hoststate.Reader
	executor     VolumeExecutor
	now          func() time.Time
	newID        func() string
	pollInterval time.Duration

	ctx       context.Context
	stop      context.CancelFunc
	followers sync.WaitGroup

	mu        sync.Mutex
	plans     map[string]ExecutionPlan
	following map[string]bool
	store     *Store
}

func OpenService(reader hoststate.Reader, executor VolumeExecutor, options Options) (*Service, error) {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	newID := options.NewID
	if newID == nil {
		newID = randomID
	}
	pollInterval := options.PollInterval
	if pollInterval <= 0 {
		pollInterval = time.Second
	}
	service := &Service{
		reader: reader, executor: executor, now: now, newID: newID, pollInterval: pollInterval,
		plans: make(map[string]ExecutionPlan), following: make(map[string]bool), store: options.Store,
	}
	service.ctx, service.stop = context.WithCancel(context.Background())
	if err := service.loadPlans(context.Background()); err != nil {
		service.stop()
		return nil, err
	}
	// The Host Agent went on with a plan that ran when the service stopped.
	// The running plans are listed first: a follower writes s.plans as soon
	// as it starts, so the map is not ranged over once one runs.
	var running []string
	for _, plan := range service.plans {
		if plan.State == PlanStateRunning {
			running = append(running, plan.ID)
		}
	}
	for _, planID := range running {
		if executor == nil {
			_, _ = service.needsAttention(planID, errors.New("volume executor is unavailable"))
			continue
		}
		service.follow(planID)
	}
	return service, nil
}

// PlanVolume plans erasing the disks: it creates the data volume with the
// layout when there is none, and otherwise adds them to it and converts it
// to the layout. An empty layout creates a single disk or a mirror. The new
// plan takes the place of any that has not run, which is cancelled: a page
// reload forgets a pending plan, and it must not hold the next one back.
func (s *Service) PlanVolume(ctx context.Context, actor accounts.User, diskIDs []string, layout Layout) (ExecutionPlan, error) {
	if !actor.ActiveAdministrator() {
		return ExecutionPlan{}, accounts.ErrForbidden
	}
	ids, err := distinctDiskIDs(diskIDs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	s.mu.Lock()
	err = s.runningPlanLocked()
	current, exists := s.currentVolumeLocked()
	s.mu.Unlock()
	if err != nil {
		return ExecutionPlan{}, err
	}
	state, err := s.reader.Read(ctx)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if !exists && unrecordedVolume(state) {
		return ExecutionPlan{}, ErrVolumeExists
	}
	disks := make([]hoststate.Disk, 0, len(ids))
	for _, id := range ids {
		disk, err := eligibleDisk(state, id, current.FilesystemUUID)
		if err != nil {
			return ExecutionPlan{}, err
		}
		disks = append(disks, disk)
	}
	now := s.now().UTC()
	plan := ExecutionPlan{
		ID: s.newID(), Layout: layout, ConfirmationPhrase: confirmationPhrase(ids),
		State: PlanStatePlanned, CreatedAt: now, ExpiresAt: now.Add(10 * time.Minute),
	}
	sizes := make([]uint64, 0, len(disks))
	spread := false
	for _, disk := range disks {
		plan.Disks = append(plan.Disks, plannedDisk(disk))
		sizes = append(sizes, disk.CapacityBytes)
	}
	if !exists {
		plan.Kind = PlanKindCreateVolume
		if plan.Layout == "" {
			plan.Layout = LayoutSingle
			if len(disks) > 1 {
				plan.Layout = LayoutMirror
			}
		}
		if !plan.Layout.Fits(len(disks)) {
			return ExecutionPlan{}, ErrInvalidLayout
		}
		plan.CapacityAfterBytes = UsableBytes(plan.Layout, sizes)
	} else if volume := observeVolume(current, state); volume.State == VolumeStateDegraded && current.Layout == LayoutMirror {
		// A mirror without a disk takes one plan: a disk in its place.
		plan.Kind, plan.Layout = PlanKindReplaceDisk, LayoutMirror
		if len(disks) != 1 {
			return ExecutionPlan{}, ErrReplaceOneDisk
		}
		if rebuildBlocked(state.DataVolume) {
			return ExecutionPlan{}, ErrVolumeBusy
		}
		s.describeMissing(&volume)
		for _, missing := range volume.MissingDisks {
			if missing.CapacityBytes > disks[0].CapacityBytes {
				return ExecutionPlan{}, ErrDiskTooSmall
			}
		}
		members := diskSizes(state, volume.DiskIDs)
		plan.CapacityBeforeBytes = UsableBytes(LayoutMirror, append(members, volumeMissingSizes(volume)...))
		plan.CapacityAfterBytes = UsableBytes(LayoutMirror, append(members, sizes...))
	} else {
		plan.Kind = PlanKindAddDisks
		if plan.Layout == "" {
			plan.Layout = current.Layout
			if current.Layout == LayoutSingle {
				plan.Layout = LayoutMirror
			}
		}
		if current.Layout != LayoutSingle && plan.Layout != current.Layout {
			return ExecutionPlan{}, ErrLayoutChange
		}
		if volume.State == VolumeStateDegraded {
			return ExecutionPlan{}, ErrVolumeBusy
		}
		if volume.State != VolumeStateAvailable || state.DataVolume == nil {
			return ExecutionPlan{}, ErrVolumeUnavailable
		}
		if busy(volume, state.DataVolume) {
			return ExecutionPlan{}, ErrVolumeBusy
		}
		members := diskSizes(state, volume.DiskIDs)
		if !plan.Layout.Fits(len(members) + len(disks)) {
			return ExecutionPlan{}, ErrInvalidLayout
		}
		plan.CapacityBeforeBytes = UsableBytes(current.Layout, members)
		plan.CapacityAfterBytes = UsableBytes(plan.Layout, append(members, sizes...))
		if layoutTooSmall(volume, plan.CapacityAfterBytes) {
			return ExecutionPlan{}, ErrLayoutTooSmall
		}
		spread = plan.Layout == current.Layout && strandsSpace(plan.Layout, state.DataVolume.Devices, sizes)
	}
	plan.Actions = planActions(plan.Kind, plan.Layout, current.Layout, spread)
	if strings.TrimSpace(plan.ID) == "" {
		return ExecutionPlan{}, errors.New("generate execution plan ID: empty ID")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.runningPlanLocked(); err != nil {
		return ExecutionPlan{}, err
	}
	if latest, stillExists := s.currentVolumeLocked(); stillExists != exists || latest.FilesystemUUID != current.FilesystemUUID {
		return ExecutionPlan{}, ErrPlanState
	}
	for id, pending := range s.plans {
		if pending.State == PlanStatePlanned || pending.State == PlanStateConfirmed {
			pending.State = PlanStateCancelled
			s.plans[id] = pending
			if err := s.savePlanLocked(context.Background(), pending, actor.ID); err != nil {
				return ExecutionPlan{}, err
			}
		}
	}
	s.plans[plan.ID] = plan
	if err := s.savePlanLocked(context.Background(), plan, actor.ID); err != nil {
		return ExecutionPlan{}, err
	}
	return clonePlan(plan), nil
}

// unrecordedVolume reports whether the host shows a data volume although
// no plan here made one: an interrupted plan made it, or its record is
// gone. A new volume on other disks would leave it behind with the files
// on it (issue #165), so the plan that made it is retried instead.
func unrecordedVolume(state hoststate.State) bool {
	if state.DataVolume != nil {
		return true
	}
	return slices.ContainsFunc(state.Disks, func(disk hoststate.Disk) bool { return disk.Role == hoststate.DiskRoleData })
}

// runningPlanLocked refuses a new plan while another one runs.
func (s *Service) runningPlanLocked() error {
	for _, existing := range s.plans {
		if existing.State == PlanStateRunning {
			return ErrPlanState
		}
	}
	return nil
}

func distinctDiskIDs(diskIDs []string) ([]string, error) {
	ids := make([]string, 0, len(diskIDs))
	for _, id := range diskIDs {
		id = strings.TrimSpace(id)
		if id == "" || slices.Contains(ids, id) {
			return nil, ErrDiskNotFound
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 || len(ids) > maxPlanDisks {
		return nil, ErrDiskNotFound
	}
	return ids, nil
}

func plannedDisk(disk hoststate.Disk) PlannedDisk {
	planned := PlannedDisk{
		ID: disk.ID.String(), Model: disk.Model, CapacityBytes: disk.CapacityBytes,
		Fingerprint: FingerprintDisk(disk), Signatures: []Signature{},
	}
	for _, signature := range disk.Signatures {
		planned.Signatures = append(planned.Signatures, Signature{Type: signature.Type, Label: signature.Label})
	}
	if len(disk.Signatures) == 0 {
		for _, filesystem := range disk.Filesystems {
			planned.Signatures = append(planned.Signatures, Signature{Type: filesystem})
		}
	}
	return planned
}

func diskIDsOf(disks []PlannedDisk) []string {
	ids := make([]string, len(disks))
	for i, disk := range disks {
		ids[i] = disk.ID
	}
	return ids
}

func diskSizes(state hoststate.State, diskIDs []string) []uint64 {
	var sizes []uint64
	for _, disk := range state.Disks {
		if slices.Contains(diskIDs, disk.ID.String()) {
			sizes = append(sizes, disk.CapacityBytes)
		}
	}
	return sizes
}

var layoutNames = map[Layout]string{LayoutSingle: "单盘", LayoutMirror: "镜像（RAID 1）", LayoutSpan: "扩容（不冗余）", LayoutStripe: "条带（RAID 0）"}

// strandsSpace reports whether disks of the sizes, empty, joining the
// devices leave the layout unable to use part of the space until the files
// are spread: the old disks are too full to pair with the new ones.
func strandsSpace(layout Layout, devices []hoststate.VolumeDevice, sizes []uint64) bool {
	if devices == nil {
		return false
	}
	joined := slices.Clone(devices)
	for _, size := range sizes {
		joined = append(joined, hoststate.VolumeDevice{SizeBytes: size})
	}
	return datavolume.Unusable(layout, joined) > 0
}

// busy reports whether disks cannot join the volume now: it converts, or
// Btrfs runs a balance, such as the Host Agent's spread, which goes on after
// the new space became usable. btrfs device add fails during a balance,
// after the new disks were erased.
func busy(volume Volume, mounted *hoststate.DataVolume) bool {
	return volume.Conversion != nil || mounted.Operation != hoststate.VolumeOperationNone
}

// layoutTooSmall keeps planning and execution on the same reserve policy.
// Without the current filesystem usage there is no known capacity rejection.
func layoutTooSmall(volume Volume, after uint64) bool {
	if volume.AvailableBytes == nil || volume.CapacityBytes == 0 {
		return false
	}
	used := volume.CapacityBytes - min(*volume.AvailableBytes, volume.CapacityBytes)
	reserve := capacity.Reserve(after)
	return reserve > after || used > after-reserve
}

func planActions(kind PlanKind, layout, current Layout, spread bool) []Action {
	actions := []Action{
		{Kind: "erase_signatures", Description: "清除目标硬盘上现有的分区、文件系统和阵列签名"},
		{Kind: "create_partition_table", Description: "在每块目标硬盘上创建 GPT 和单个 A-NAS 数据分区"},
	}
	if kind == PlanKindReplaceDisk {
		return append(actions,
			Action{Kind: "replace_disk", Description: "用剩下那块硬盘上的副本，把缺少的硬盘的数据重建到这块硬盘上，期间可以照常使用"},
			Action{Kind: "restore_redundancy", Description: "把缺少硬盘期间只存了一份的数据转回镜像，再校验一遍整个数据卷"},
		)
	}
	if kind == PlanKindCreateVolume {
		return append(actions,
			Action{Kind: "create_btrfs", Description: "创建标签为 ANAS_DATA、冗余方式为" + layoutNames[layout] + "的 Btrfs 文件系统"},
			Action{Kind: "mount_volume", Description: "按文件系统 UUID 持久挂载并创建空间子卷"},
		)
	}
	actions = append(actions, Action{Kind: "add_devices", Description: "把目标硬盘加入正在使用的数据卷，已有文件保持原样"})
	switch {
	case layout != current:
		return append(actions, Action{Kind: "convert_layout", Description: "在后台把数据卷从" + layoutNames[current] + "转换为" + layoutNames[layout] + "，期间可以照常使用"})
	case spread:
		return append(actions, Action{Kind: "spread", Description: "在后台把已有文件分散到全部硬盘，新增的空间才能全部用上，期间可以照常使用"})
	}
	return actions
}

func (s *Service) ConfirmPlan(ctx context.Context, actor accounts.User, planID, phrase string) (ExecutionPlan, error) {
	if !actor.ActiveAdministrator() {
		return ExecutionPlan{}, accounts.ErrForbidden
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	plan, ok := s.plans[planID]
	if !ok {
		return ExecutionPlan{}, ErrPlanNotFound
	}
	if !s.now().UTC().Before(plan.ExpiresAt) {
		plan.State = PlanStateExpired
		s.plans[planID] = plan
		_ = s.savePlanLocked(ctx, plan, activity.SystemActor)
		return clonePlan(plan), ErrPlanExpired
	}
	if plan.State != PlanStatePlanned {
		return clonePlan(plan), ErrPlanState
	}
	if phrase != plan.ConfirmationPhrase {
		return clonePlan(plan), ErrConfirmation
	}
	plan.State = PlanStateConfirmed
	s.plans[planID] = plan
	if err := s.savePlanLocked(ctx, plan, actor.ID); err != nil {
		return ExecutionPlan{}, err
	}
	return clonePlan(plan), nil
}

// ExecutePlan starts the confirmed plan on the host and returns it running,
// or ended when the host finished at once. The Host Agent runs the
// operation apart from this request, and the service follows it until it
// ends. A plan that needs attention is retried the same way: the Host Agent
// checks the disks again and continues after the steps that are done.
func (s *Service) ExecutePlan(ctx context.Context, actor accounts.User, planID string) (ExecutionPlan, error) {
	if !actor.ActiveAdministrator() {
		return ExecutionPlan{}, accounts.ErrForbidden
	}
	s.mu.Lock()
	plan, ok := s.plans[planID]
	if !ok {
		s.mu.Unlock()
		return ExecutionPlan{}, ErrPlanNotFound
	}
	retry := plan.State == PlanStateNeedsAttention
	switch plan.State {
	case PlanStateSucceeded, PlanStateRunning:
		s.mu.Unlock()
		return clonePlan(plan), nil
	case PlanStateConfirmed:
		if !s.now().UTC().Before(plan.ExpiresAt) {
			plan = s.expireExecutionLocked(ctx, plan)
			s.mu.Unlock()
			return plan, ErrPlanExpired
		}
	case PlanStateNeedsAttention:
		// The ten minutes do not apply: the plan has run, and its disks
		// may no longer be unused.
		if s.runningPlanLocked() != nil || s.supersededLocked(plan) {
			s.mu.Unlock()
			return clonePlan(plan), ErrPlanState
		}
	default:
		s.mu.Unlock()
		return clonePlan(plan), ErrPlanState
	}
	current, exists := s.currentVolumeLocked()
	if retry && exists != (plan.Kind == PlanKindAddDisks) {
		s.mu.Unlock()
		return clonePlan(plan), ErrPlanState
	}
	var addDeadline time.Time
	var addCheckErr error
	if !retry && plan.Kind == PlanKindAddDisks && exists && s.executor != nil {
		// A known capacity refusal must remain an unstarted, confirmed plan.
		// Do not hold the plans lock during the Host read; another click may
		// start the plan, or the administrator can cancel/replace it meanwhile.
		if err := ctx.Err(); err != nil {
			s.mu.Unlock()
			return ExecutionPlan{}, err
		}
		addDeadline = time.Now().Add(operationCallTimeout)
		readCtx, cancelRead := context.WithDeadline(ctx, addDeadline)
		s.mu.Unlock()
		state, err := s.reader.Read(readCtx)
		cancelRead()
		s.mu.Lock()
		latest := s.plans[planID]
		switch latest.State {
		case PlanStateRunning, PlanStateSucceeded:
			s.mu.Unlock()
			return clonePlan(latest), nil
		case PlanStateConfirmed:
		default:
			// Do not turn this click into a retry of a plan that another
			// click has already started and stopped.
			s.mu.Unlock()
			return clonePlan(latest), ErrPlanState
		}
		if !latest.CreatedAt.Equal(plan.CreatedAt) {
			s.mu.Unlock()
			return clonePlan(latest), ErrPlanState
		}
		// A successful read may have returned concurrently with the request
		// ending. This click has not committed a start yet.
		if err := ctx.Err(); err != nil {
			s.mu.Unlock()
			return ExecutionPlan{}, err
		}
		if !s.now().UTC().Before(latest.ExpiresAt) {
			latest = s.expireExecutionLocked(ctx, latest)
			s.mu.Unlock()
			return latest, ErrPlanExpired
		}
		activeVolume, found := s.currentVolumeLocked()
		if s.runningPlanLocked() != nil || !found ||
			activeVolume.FilesystemUUID != current.FilesystemUUID ||
			activeVolume.Layout != current.Layout || !slices.Equal(activeVolume.DiskIDs, current.DiskIDs) {
			s.mu.Unlock()
			return clonePlan(latest), ErrPlanState
		}
		addCheckErr = err
		if addCheckErr == nil {
			addCheckErr = verifyPlanDisks(plan, current, state)
		}
		if addCheckErr == nil {
			var observed Volume
			observed, addCheckErr = observeAddPreflight(current, state)
			if addCheckErr == nil && plan.CapacityAfterBytes > 0 &&
				knownAddUsage(current, observed, state, s.now()) && layoutTooSmall(observed, plan.CapacityAfterBytes) {
				s.mu.Unlock()
				return clonePlan(plan), ErrLayoutTooSmall
			}
		}
		if err := ctx.Err(); err != nil {
			s.mu.Unlock()
			return ExecutionPlan{}, err
		}
	}
	plan.State, plan.Step, plan.Failure = PlanStateRunning, "", ""
	checkedAdd := !addDeadline.IsZero()
	var saveErr error
	if checkedAdd {
		// Do not publish a Running receipt unless both the durable plan and
		// its audit event commit. The worker detaches only after admission.
		saveErr = s.saveFirstAddAdmissionLocked(ctx, plan, actor.ID)
		if saveErr == nil {
			s.plans[planID] = plan
		}
	} else {
		s.plans[planID] = plan
		saveErr = s.savePlanLocked(ctx, plan, actor.ID)
	}
	if saveErr != nil {
		s.mu.Unlock()
		return ExecutionPlan{}, saveErr
	}
	s.mu.Unlock()

	if s.executor == nil {
		return s.needsAttention(planID, errors.New("volume executor is unavailable"))
	}
	targets := make([]DiskTarget, 0, len(plan.Disks))
	for _, planned := range plan.Disks {
		targets = append(targets, DiskTarget{DiskID: planned.ID, Fingerprint: planned.Fingerprint})
	}
	if addCheckErr != nil {
		return s.needsAttention(planID, addCheckErr)
	}
	// Only detach after saving Running. Additions reuse the preflight's
	// Host time budget without inheriting the request's cancellation.
	startCtx := context.WithoutCancel(ctx)
	var cancel context.CancelFunc
	if checkedAdd {
		startCtx, cancel = context.WithDeadline(startCtx, addDeadline)
	} else {
		startCtx, cancel = context.WithTimeout(startCtx, operationCallTimeout)
	}
	defer cancel()
	// A first run checks the host here as well, unless the add preflight
	// already did so; a retry leaves that to the Host Agent.
	if !retry && !checkedAdd {
		state, err := s.reader.Read(startCtx)
		if err != nil {
			return s.needsAttention(planID, err)
		}
		if err := verifyPlanDisks(plan, current, state); err != nil {
			return s.needsAttention(planID, err)
		}
		switch {
		case plan.Kind == PlanKindCreateVolume && !exists:
			if unrecordedVolume(state) {
				return s.needsAttention(planID, ErrVolumeExists)
			}
		case plan.Kind == PlanKindAddDisks && exists:
			if _, err := observeAddPreflight(current, state); err != nil {
				return s.needsAttention(planID, err)
			}
		case plan.Kind == PlanKindReplaceDisk && exists:
			if observeVolume(current, state).State != VolumeStateDegraded || current.Layout != LayoutMirror {
				return s.needsAttention(planID, ErrVolumeChanged)
			}
			if rebuildBlocked(state.DataVolume) {
				return s.needsAttention(planID, ErrVolumeBusy)
			}
		default:
			return s.needsAttention(planID, ErrVolumeChanged)
		}
	}
	var operation VolumeOperation
	var err error
	switch plan.Kind {
	case PlanKindCreateVolume:
		operation, err = s.executor.StartCreateVolume(startCtx, CreateVolumeRequest{PlanID: plan.ID, Disks: targets, Layout: plan.Layout})
	case PlanKindReplaceDisk:
		operation, err = s.executor.StartReplaceDisk(startCtx, ReplaceDiskRequest{PlanID: plan.ID, FilesystemUUID: current.FilesystemUUID, Disk: targets[0]})
	default:
		operation, err = s.executor.StartAddDisks(startCtx, AddDisksRequest{
			PlanID: plan.ID, FilesystemUUID: current.FilesystemUUID, Disks: targets, Layout: plan.Layout,
		})
	}
	if err != nil {
		// The Host Agent may have started the operation before the answer
		// was lost; only one it never received is known to change nothing.
		found, lookupErr := s.executor.VolumeOperation(startCtx, planID)
		switch {
		case errors.Is(lookupErr, ErrOperationNotFound):
			return s.needsAttention(planID, err)
		case lookupErr != nil:
			s.follow(planID)
			return s.GetPlan(planID)
		}
		operation = found
	}
	return s.track(planID, operation)
}

func (s *Service) expireExecutionLocked(ctx context.Context, plan ExecutionPlan) ExecutionPlan {
	plan.State = PlanStateExpired
	s.plans[plan.ID] = plan
	_ = s.savePlanLocked(ctx, plan, activity.SystemActor)
	return clonePlan(plan)
}

func verifyPlanDisks(plan ExecutionPlan, current Volume, state hoststate.State) error {
	for _, planned := range plan.Disks {
		disk, err := eligibleDisk(state, planned.ID, current.FilesystemUUID)
		if err != nil || FingerprintDisk(disk) != planned.Fingerprint {
			return ErrDiskChanged
		}
	}
	return nil
}

func observeAddPreflight(current Volume, state hoststate.State) (Volume, error) {
	observed := observeVolume(current, state)
	if observed.State != VolumeStateAvailable || state.DataVolume == nil {
		return Volume{}, ErrVolumeChanged
	}
	// The Host Agent may have started converting or spreading since planning.
	if busy(observed, state.DataVolume) {
		return Volume{}, ErrVolumeBusy
	}
	return observed, nil
}

// knownAddUsage limits the new capacity gate to a fresh reading associated
// with the exact mounted volume and its recorded member set. Unverifiable
// usage keeps the old execution policy; it is not evidence that the files fit.
func knownAddUsage(current, observed Volume, state hoststate.State, now time.Time) bool {
	age := now.Sub(state.ObservedAt)
	if age < 0 || age > operationCallTimeout || state.DataVolume == nil || current.FilesystemUUID == "" ||
		!strings.EqualFold(current.FilesystemUUID, state.DataVolume.FilesystemUUID) ||
		observed.AvailableBytes == nil || observed.CapacityBytes == 0 ||
		*observed.AvailableBytes > observed.CapacityBytes ||
		len(observed.DiskIDs) == 0 || len(observed.DiskIDs) != len(current.DiskIDs) {
		return false
	}
	for _, id := range current.DiskIDs {
		if !slices.Contains(observed.DiskIDs, id) {
			return false
		}
	}
	// The Host reports one filesystem-usage reading on one of its data
	// disks. Do not let observeVolume's general display fallback use
	// ambiguous or unrelated data-role readings to reject a plan.
	seen := false
	for _, disk := range state.Disks {
		if disk.Role != hoststate.DiskRoleData || disk.FilesystemCapacityBytes == nil || disk.FilesystemAvailableBytes == nil {
			continue
		}
		if seen || !slices.Contains(observed.DiskIDs, disk.ID.String()) || len(disk.ObservationIssues) != 0 {
			return false
		}
		seen = true
	}
	return seen
}

// CancelPlan gives up a plan that has not run, so that the administrator
// can leave it or plan again at once instead of waiting for it to expire.
// Nothing has touched a disk before a plan runs.
func (s *Service) CancelPlan(ctx context.Context, actor accounts.User, planID string) (ExecutionPlan, error) {
	if !actor.ActiveAdministrator() {
		return ExecutionPlan{}, accounts.ErrForbidden
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	plan, ok := s.plans[planID]
	if !ok {
		return ExecutionPlan{}, ErrPlanNotFound
	}
	switch plan.State {
	case PlanStateCancelled:
		return clonePlan(plan), nil
	case PlanStatePlanned, PlanStateConfirmed:
	default:
		return clonePlan(plan), ErrPlanState
	}
	plan.State = PlanStateCancelled
	s.plans[planID] = plan
	if err := s.savePlanLocked(ctx, plan, actor.ID); err != nil {
		return ExecutionPlan{}, err
	}
	return clonePlan(plan), nil
}

func (s *Service) GetPlan(planID string) (ExecutionPlan, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	plan, ok := s.plans[planID]
	if !ok {
		return ExecutionPlan{}, ErrPlanNotFound
	}
	return clonePlan(plan), nil
}

func (s *Service) needsAttention(planID string, cause error) (ExecutionPlan, error) {
	return s.stopped(planID, "", cause)
}

// stopped records that the plan's operation stopped in the step, before it
// could finish. Only a running plan stops: another caller may have ended it.
func (s *Service) stopped(planID string, step OperationStep, cause error) (ExecutionPlan, error) {
	s.mu.Lock()
	plan := s.plans[planID]
	if plan.State != PlanStateRunning {
		s.mu.Unlock()
		return clonePlan(plan), nil
	}
	plan.State, plan.Step, plan.Failure = PlanStateNeedsAttention, step, cause.Error()
	s.plans[planID] = plan
	_ = s.savePlanLocked(context.Background(), plan, activity.SystemActor)
	s.mu.Unlock()
	return clonePlan(plan), fmt.Errorf("%w: %v", ErrOperationAttention, cause)
}

func (s *Service) ListVolumes(ctx context.Context) ([]Volume, error) {
	s.mu.Lock()
	current, exists := s.currentVolumeLocked()
	s.mu.Unlock()
	if !exists {
		return []Volume{}, nil
	}
	state, err := s.reader.Read(ctx)
	if err != nil {
		current.State, current.AvailableBytes = VolumeStateUnavailable, nil
		return []Volume{current}, nil
	}
	var volume Volume
	if state.DataVolume.HasDifferentFilesystemUUID(current.FilesystemUUID) {
		// A data role names the mount, not its identity: another volume is
		// mounted in this one's place. Only this view says so; planning and
		// execution leave the refusal to the Host Agent, which checks the UUID.
		volume = offlineVolume(current, state)
	} else {
		volume = observeVolume(current, state)
	}
	s.describeMissing(&volume)
	return []Volume{volume}, nil
}

// describeMissing fills in the volume's missing disks as the plans that
// named them recorded them.
func (s *Service) describeMissing(volume *Volume) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, missing := range volume.MissingDisks {
		volume.MissingDisks[i] = s.recordedDiskLocked(missing.ID)
	}
}

// rebuildBlocked reports whether Btrfs runs an operation that keeps a
// replacement from starting. A paused balance does not count: the Host
// Agent cancels it, since the degraded mount keeps it from running on one
// disk.
func rebuildBlocked(mounted *hoststate.DataVolume) bool {
	return mounted != nil && mounted.Operation != hoststate.VolumeOperationNone && mounted.Operation != hoststate.VolumeOperationBalancePaused
}

// recordedDiskLocked is the disk as the latest plan that named it recorded it.
func (s *Service) recordedDiskLocked(diskID string) MissingDisk {
	disk, at := MissingDisk{ID: diskID}, time.Time{}
	for _, plan := range s.plans {
		for _, planned := range plan.Disks {
			if planned.ID == diskID && !plan.CreatedAt.Before(at) {
				disk.Model, disk.CapacityBytes, at = planned.Model, planned.CapacityBytes, plan.CreatedAt
			}
		}
	}
	return disk
}

// ContinueConversion asks the Host Agent to convert the data volume to its
// layout now, after a conversion stopped.
func (s *Service) ContinueConversion(ctx context.Context, actor accounts.User) error {
	if !actor.ActiveAdministrator() {
		return accounts.ErrForbidden
	}
	volumes, err := s.ListVolumes(ctx)
	if err != nil {
		return err
	}
	if len(volumes) == 0 || !waitsForHostAgent(volumes[0]) {
		return ErrNoConversion
	}
	if s.executor == nil {
		return errors.New("volume executor is unavailable")
	}
	return s.executor.ContinueConversion(ctx)
}

// waitsForHostAgent reports whether the volume's conversion, or spreading
// it, stopped and waits for the Host Agent: at its next check, or, for a
// spread that left space unusable, for the administrator.
func waitsForHostAgent(volume Volume) bool {
	if volume.Conversion != nil {
		return volume.Conversion.State == ConversionWaiting
	}
	return volume.Spread != nil && volume.Spread.State != SpreadRunning
}

// currentVolumeLocked is the data volume this device created, with the
// layout and disks the most recent plan left it with.
func (s *Service) currentVolumeLocked() (Volume, bool) {
	var created, latest *ExecutionPlan
	for _, plan := range s.plans {
		if plan.State != PlanStateSucceeded || plan.Volume == nil {
			continue
		}
		if plan.Kind == PlanKindCreateVolume && (created == nil || plan.CreatedAt.Before(created.CreatedAt)) {
			created = &plan
		}
		if latest == nil || plan.CreatedAt.After(latest.CreatedAt) {
			latest = &plan
		}
	}
	if created == nil {
		return Volume{}, false
	}
	volume := *created.Volume
	volume.Layout = latest.Volume.Layout
	volume.DiskIDs = append([]string(nil), latest.Volume.DiskIDs...)
	volume.Conversion = nil
	return volume, true
}

// offlineVolume is the volume while it is not mounted: the size its disks
// give it, and which of them the host does not show.
func offlineVolume(volume Volume, state hoststate.State) Volume {
	volume.State, volume.AvailableBytes, volume.Conversion, volume.Spread, volume.Restoring = VolumeStateUnavailable, nil, nil, nil, false
	volume.MissingDisks = missingDisks(volume.DiskIDs, offlineMembers(state, volume.FilesystemUUID))
	if sizes := diskSizes(state, volume.DiskIDs); len(sizes) > 0 {
		volume.CapacityBytes = UsableBytes(volume.Layout, sizes)
	}
	if volume.DiskIDs == nil {
		volume.DiskIDs = []string{}
	}
	return volume
}

// observeVolume adds what the host shows of the volume: whether it is
// mounted and writable, its size and free space, its disks, and how far a
// conversion to its layout has come.
func observeVolume(volume Volume, state hoststate.State) Volume {
	planned := volume.DiskIDs
	volume = offlineVolume(volume, state)
	for _, disk := range state.Disks {
		if disk.Role != hoststate.DiskRoleData {
			continue
		}
		if volume.State == VolumeStateUnavailable {
			volume.State = VolumeStateAvailable
		}
		if disk.FilesystemReadOnly {
			volume.State = VolumeStateReadOnly
		}
		if disk.FilesystemCapacityBytes != nil && disk.FilesystemAvailableBytes != nil {
			available := *disk.FilesystemAvailableBytes
			volume.CapacityBytes, volume.AvailableBytes = *disk.FilesystemCapacityBytes, &available
		}
	}
	// The details below are this volume's only when the host names it. An
	// older Host Agent names no filesystem, which HasDifferentFilesystemUUID
	// does not count as another volume: the disks' role then still says that
	// the volume is mounted.
	mounted := state.DataVolume
	if mounted == nil || volume.State == VolumeStateUnavailable || (volume.FilesystemUUID != "" && !strings.EqualFold(mounted.FilesystemUUID, volume.FilesystemUUID)) {
		return volume
	}
	volume.MissingDisks = nil
	volume.DiskIDs = make([]string, 0, len(mounted.DiskIDs))
	for _, id := range mounted.DiskIDs {
		volume.DiskIDs = append(volume.DiskIDs, id.String())
	}
	if mounted.MissingDevices > 0 {
		if volume.State == VolumeStateAvailable {
			volume.State = VolumeStateDegraded
		}
		volume.MissingDisks = missingDisks(planned, volume.DiskIDs)
	} else {
		volume.Restoring = mounted.Restoring
	}
	// A single disk is never converted to; its metadata is dup or single
	// depending on the btrfs-progs that formatted it.
	if volume.Layout == LayoutSingle {
		return volume
	}
	// Without a disk a mirror cannot convert; it does once the disk is back.
	if mounted.MissingDevices > 0 {
		return volume
	}
	if converted, total := conversionProgress(mounted, volume.Layout); converted < total {
		volume.Conversion = &Conversion{State: ConversionWaiting, ConvertedBytes: converted, TotalBytes: total}
		if mounted.Operation == hoststate.VolumeOperationBalance {
			volume.Conversion.State = ConversionRunning
		}
		return volume
	}
	// A balance runs on a writable volume only, and a stopped spread can
	// continue only there.
	if volume.State != VolumeStateAvailable {
		return volume
	}
	unusable := datavolume.Unusable(volume.Layout, mounted.Devices)
	switch {
	case mounted.Operation == hoststate.VolumeOperationBalance:
		volume.Spread = &Spread{State: SpreadRunning, UnusableBytes: unusable}
	case unusable > 0 && mounted.SpreadStopped:
		volume.Spread = &Spread{State: SpreadStopped, UnusableBytes: unusable}
	case unusable > 0:
		volume.Spread = &Spread{State: SpreadWaiting, UnusableBytes: unusable}
	}
	return volume
}

// volumeMissingSizes are the recorded sizes of the volume's missing disks.
func volumeMissingSizes(volume Volume) []uint64 {
	var sizes []uint64
	for _, missing := range volume.MissingDisks {
		if missing.CapacityBytes > 0 {
			sizes = append(sizes, missing.CapacityBytes)
		}
	}
	return sizes
}

// offlineMembers are the disks that carry the filesystem while it is not
// mounted.
func offlineMembers(state hoststate.State, uuid string) []string {
	var members []string
	for _, disk := range state.Disks {
		if uuid != "" && slices.ContainsFunc(disk.Signatures, func(signature hoststate.Signature) bool { return strings.EqualFold(signature.UUID, uuid) }) {
			members = append(members, disk.ID.String())
		}
	}
	return members
}

// missingDisks are the planned disks that are not present.
func missingDisks(planned, present []string) []MissingDisk {
	var missing []MissingDisk
	for _, id := range planned {
		if !slices.Contains(present, id) {
			missing = append(missing, MissingDisk{ID: id})
		}
	}
	return missing
}

// DataVolumeFilesystemUUID returns the filesystem UUID of the one data volume
// this device created, or "" when there is none or more than one. It reads
// only the stored plans: the file service checks the mounted volume against
// it before every request, and asking the Host Agent there made each request
// wait for a full disk read, and fail as unavailable when that read was slow.
func (s *Service) DataVolumeFilesystemUUID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var found *Volume
	for _, plan := range s.plans {
		if plan.State != PlanStateSucceeded || plan.Volume == nil {
			continue
		}
		if found != nil && found.ID != plan.Volume.ID {
			return ""
		}
		found = plan.Volume
	}
	if found == nil {
		return ""
	}
	return found.FilesystemUUID
}

func (s *Service) loadPlans(ctx context.Context) error {
	if s.store == nil {
		return nil
	}
	rows, err := s.store.db.QueryContext(ctx, "SELECT document_json FROM storage_plans")
	if err != nil {
		return err
	}
	defer rows.Close()
	var plans []ExecutionPlan
	for rows.Next() {
		var document string
		if err := rows.Scan(&document); err != nil {
			return err
		}
		var plan ExecutionPlan
		if err := json.Unmarshal([]byte(document), &plan); err != nil {
			return fmt.Errorf("decode persisted storage plan: %w", err)
		}
		plans = append(plans, plan)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, plan := range plans {
		s.plans[plan.ID] = plan
	}
	return nil
}

// savePlanLocked stores the plan and logs its new state as the actor's doing:
// the administrator who planned, confirmed, started or cancelled it, or
// activity.SystemActor when the service did it on its own (the plan expired,
// ran into trouble or finished).
func (s *Service) savePlanLocked(ctx context.Context, plan ExecutionPlan, actorID string) error {
	if s.store == nil {
		return nil
	}
	return s.writePlanRecordLocked(ctx, s.store.db, plan, actorID)
}

func (s *Service) saveFirstAddAdmissionLocked(ctx context.Context, plan ExecutionPlan, actorID string) error {
	if s.store == nil {
		return ctx.Err()
	}
	return sqlitedb.WithTx(ctx, s.store.db, func(tx *sql.Tx) error {
		return s.writePlanRecordLocked(ctx, tx, plan, actorID)
	})
}

type planRecordWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func (s *Service) writePlanRecordLocked(ctx context.Context, db planRecordWriter, plan ExecutionPlan, actorID string) error {
	document, err := json.Marshal(plan)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx, `
INSERT INTO storage_plans(id, document_json, updated_at) VALUES(?,?,?)
ON CONFLICT(id) DO UPDATE SET document_json=excluded.document_json, updated_at=excluded.updated_at`,
		plan.ID, string(document), sqlitedb.FormatTime(s.now()))
	if err == nil {
		_, err = db.ExecContext(ctx, `INSERT INTO audit_events
(id, actor_user_id, action, resource_type, resource_id, occurred_at, detail) VALUES(?,?,?,?,?,?,?)`,
			"audit:"+strings.TrimPrefix(randomID(), "plan:"), actorID, "storage.plan."+string(plan.State), "storage_plan", plan.ID,
			sqlitedb.FormatTime(s.now()), plan.Failure)
	}
	return err
}

// eligibleDisk is the disk with the ID if a plan may erase it: an unused
// SATA or NVMe disk that is not the system disk, nor part of the data volume
// while it is offline. Signatures another system left behind do not count.
func eligibleDisk(state hoststate.State, diskID, volumeUUID string) (hoststate.Disk, error) {
	for _, disk := range state.Disks {
		if disk.ID.String() != diskID {
			continue
		}
		if len(disk.ObservationIssues) != 0 || disk.CapacityBytes == 0 || strings.TrimSpace(disk.Model) == "" ||
			strings.HasPrefix(disk.ID.String(), "observation:") || disk.Role != hoststate.DiskRoleUnassigned ||
			disk.Transport == hoststate.TransportUSB || disk.Transport == hoststate.TransportUnknown || disk.Removable || disk.InUse {
			return hoststate.Disk{}, ErrDiskNotEligible
		}
		for _, signature := range disk.Signatures {
			if volumeUUID != "" && strings.EqualFold(signature.UUID, volumeUUID) {
				return hoststate.Disk{}, ErrDiskNotEligible
			}
		}
		return disk, nil
	}
	return hoststate.Disk{}, ErrDiskNotFound
}

// confirmationPhrase names the last characters of every disk to erase.
func confirmationPhrase(diskIDs []string) string {
	const visible = 7
	suffixes := make([]string, len(diskIDs))
	for i, diskID := range diskIDs {
		if len(diskID) > visible {
			diskID = diskID[len(diskID)-visible:]
		}
		suffixes[i] = diskID
	}
	return "ERASE " + strings.Join(suffixes, " ")
}

func clonePlan(plan ExecutionPlan) ExecutionPlan {
	plan.Actions = append([]Action{}, plan.Actions...)
	disks := make([]PlannedDisk, len(plan.Disks))
	for i, disk := range plan.Disks {
		disk.Signatures = append([]Signature{}, disk.Signatures...)
		disks[i] = disk
	}
	plan.Disks = disks
	if plan.Volume != nil {
		volume := *plan.Volume
		volume.DiskIDs = append([]string(nil), volume.DiskIDs...)
		if volume.Conversion != nil {
			conversion := *volume.Conversion
			volume.Conversion = &conversion
		}
		plan.Volume = &volume
	}
	return plan
}

func randomID() string { return "plan:" + rand.Text() }

// conversionProgress counts the data and metadata bytes already in the
// layout's profiles against all of them. They differ while Btrfs converts
// the volume to the layout; empty block groups of another profile do not
// count, as Btrfs removes them by itself.
func conversionProgress(volume *hoststate.DataVolume, layout datavolume.Layout) (converted, total uint64) {
	dataProfile, metadataProfile := layout.Profiles()
	count := func(usage []hoststate.ProfileUsage, target hoststate.Profile) {
		for _, item := range usage {
			total += item.UsedBytes
			if item.Profile == target {
				converted += item.UsedBytes
			}
		}
	}
	count(volume.Data, dataProfile)
	count(volume.Metadata, metadataProfile)
	return converted, total
}
