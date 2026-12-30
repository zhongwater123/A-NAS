package photos

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"sync"
	"sync/atomic"
	"time"
)

// aiRunner is the AI Job Coordinator (docs/architecture/photo-library.md): it
// runs the AI Worker's jobs a round at a time whenever the gate allows, and
// owns what its rounds share. Each job's catalog work, from claiming it to
// storing its result, is the library's; Service.RunAI and ProcessAIJob are
// the runner's entry points.
type aiRunner struct {
	lib *Service
	// progress is what the runner last observed, for AIStatus.
	progress aiProgress
	// wake tells the runner that a thumbnail, a switch or a new model added
	// work.
	wake chan struct{}
	// ahead is the detection rendered while the Worker detected the one
	// before.
	ahead detectionAhead
	// lanes is how many videos of the montage center are analysed at once
	// (montagelanes.go), and encoding gives their frames turns at the
	// Worker.
	lanes    int
	encoding turns
	// searching counts the searches of windows waiting for the Worker's text
	// encoder; a description makes way for them.
	searching atomic.Int64

	mu sync.Mutex
	// model, detector, faces, animals and reader are the Worker's models
	// whose stale results have already been queued again; empty until a
	// round asks. windows is the identity of the window vectors that model
	// makes.
	model, detector, faces, animals, reader, windows string
	// info is what the Worker said when model was recorded.
	info EmbedderInfo
	// generation counts the times they were forgotten, so that a requeue
	// running meanwhile does not record them again.
	generation int
	// detectorLoaded is whether the Worker may still hold the detection
	// models, and readerLoaded whether it may hold the text reader: the
	// reading phase runs apart from detection (docs/architecture/photo-ocr.md#资源策略).
	detectorLoaded, readerLoaded bool
	// need is what the Worker said its models take
	// (EmbedderInfo.MemoryBytes); 0 until a round asks.
	need uint64
	// scanned counts face and pet scans stored since people last clustered.
	scanned int
	// settled is the Catalog in which clustering last found nothing to place.
	settled catalogState
}

func newAIRunner(lib *Service, lanes int) *aiRunner {
	return &aiRunner{lib: lib, wake: make(chan struct{}, 1), need: lib.storedMemoryNeed(), lanes: lanes, encoding: newTurns()}
}

// workerFile keeps what the AI Worker last said about itself, across starts
// of the photo service:
//   - what its models take (EmbedderInfo.MemoryBytes), with the release it
//     came from. The first round after a start weighs it before the round's
//     first call, which starts the Worker through its socket (#365). Another
//     release's need is not taken: its models may take less, and a need
//     too high would keep the gate shut without ever asking the Worker again;
//   - its text reader. A new one tries again the photos the last one failed
//     to read, which are not retried on every start (RecoverJobs).
const workerFile = "ai-worker.json"

type workerRecord struct {
	Release     string `json:"release"`
	MemoryBytes uint64 `json:"memoryBytes"`
	Reader      string `json:"reader,omitempty"`
}

// workerRecord is what workerFile keeps, or nothing before the Worker first
// answered.
func (s *Service) workerRecord() workerRecord {
	var record workerRecord
	if content, err := fs.ReadFile(s.root.FS(), workerFile); err == nil {
		_ = json.Unmarshal(content, &record)
	}
	return record
}

func (s *Service) storeWorkerRecord(record workerRecord) error {
	content, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return s.writeDerived(workerFile, content)
}

// storedMemoryNeed is the need this release's Worker last said, or 0.
func (s *Service) storedMemoryNeed() uint64 {
	if record := s.workerRecord(); record.Release == s.release {
		return record.MemoryBytes
	}
	return 0
}

// aiProgress is what the AI runner last observed.
type aiProgress struct {
	mu     sync.Mutex
	state  string
	reason string
	model  string
}

func (p *aiProgress) set(state, reason, model string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.state, p.reason = state, reason
	if model != "" {
		p.model = model
	}
}

func (p *aiProgress) get() (state, reason, model string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state == "" {
		return AIUnavailable, "", p.model
	}
	return p.state, p.reason, p.model
}

// detectionAhead holds the detection job claimed and rendered while the
// Worker detected the one before, for the next round. RunAI is its usual
// user, but ProcessAIJob is exported and rounds may run at once: each takes
// what is held when it starts and puts back at most one when it ends.
type detectionAhead struct {
	mu    sync.Mutex
	input *detectionInput
}

// take empties the slot and returns what it held, or nil.
func (a *detectionAhead) take() *detectionInput {
	a.mu.Lock()
	defer a.mu.Unlock()
	input := a.input
	a.input = nil
	return input
}

// put keeps input for the next round and returns the input it displaces,
// whose jobs the caller hands back to the queue.
func (a *detectionAhead) put(input *detectionInput) *detectionInput {
	a.mu.Lock()
	defer a.mu.Unlock()
	displaced := a.input
	a.input = input
	return displaced
}

// run is Service.RunAI.
func (r *aiRunner) run(ctx context.Context, embedder Embedder, gate Gate, idle time.Duration, logError func(error)) {
	defer func() {
		// A detection rendered ahead goes back to the queue.
		if err := r.lib.returnDetection(context.WithoutCancel(ctx), r.ahead.take()); err != nil && logError != nil {
			logError(err)
		}
	}()
	for {
		// Only the round's own work has the runner look again at once. The
		// lanes stop with nothing left to do, or where a round would end: at
		// a gate that shut, a hang-up or a Worker that is away. Going on then
		// would only load the models anew.
		var processed bool
		ended, err := r.montagePictures(ctx, embedder, gate)
		if !ended && err == nil {
			processed, err = r.round(ctx, embedder, gate)
		}
		if err != nil && ctx.Err() == nil && logError != nil {
			logError(err)
		}
		if processed && err == nil {
			continue
		}
		wait := idle
		if state, reason, _ := r.progress.get(); state == AIPaused && pausedByPressure(reason) {
			wait = min(wait, pressureRecheck)
		}
		select {
		case <-ctx.Done():
			return
		case <-r.wake:
		case <-time.After(wait):
		}
	}
}

// pressureRecheck is how soon work stopped by processor or disk pressure
// looks again. The kernel averages pressure over 10 seconds and updates it
// every 2, and the gate waits for it to halve, so work resumes within seconds
// of the pressure passing, not a minute later
// (docs/investigations/2026-10-13-idle-detection-used-one-core.md).
var pressureRecheck = 5 * time.Second

// pausedByPressure reports whether work stopped because the device's other
// work waits on the processor or the disk, which passes within seconds. Use of
// the photo library and short memory keep it stopped longer, and a memory
// pause has unloaded the models, so looking again often would reload them.
func pausedByPressure(reason string) bool {
	return reason == "cpu_pressure" || reason == "io_pressure"
}

// round is Service.ProcessAIJob.
func (r *aiRunner) round(ctx context.Context, embedder Embedder, gate Gate) (processed bool, err error) {
	detector, _ := embedder.(Detector)
	faceDetector, _ := embedder.(FaceDetector)
	animals, _ := embedder.(AnimalEmbedder)
	reader, _ := embedder.(TextReader)
	// The input the last detection rendered ahead is used only if a
	// detection comes next; otherwise its job goes back to the queue.
	next := r.ahead.take()
	defer func() { err = errors.Join(err, r.lib.returnDetection(context.WithoutCancel(ctx), next)) }()
	// The montage center's analysis is work a member waits for: someone using
	// the photo library does not hold it back, while short memory and the
	// device's other work still do (MemberGate). The cards and their quality
	// need no model of the AI Worker, so they come before its gate. Work the
	// gate hung up ends the round, as a hung-up chunk of windows does below.
	montage, forMembers := forMember(gate)
	hungUp := func(reason string) { r.hungUp(ctx, detector, reason) }
	if worked, ended, err := r.montageCards(ctx, montage, hungUp); worked || ended || err != nil {
		return worked, err
	}
	// While the library is in use, the montage center's windows and
	// descriptions go on alone: the photos' own work waits.
	montageOnly := false
	if open, reason := gate.Open(ctx, r.memoryNeed()); !open {
		if reason == "foreground" && forMembers {
			if open, why := montage.Open(ctx, r.memoryNeed()); !open {
				reason = why
			} else if montageOnly, err = r.lib.montageAnalysisDue(ctx); err != nil {
				return false, err
			}
		}
		if !montageOnly {
			r.progress.set(AIPaused, reason, "")
			r.releaseModels(ctx, detector, reason)
			return false, nil
		}
	}
	// Any call starts the Worker through its socket and keeps it from
	// exiting when idle, so once its model is known ask only when there is
	// work for it. A new model comes with a release, whose install restarts
	// this service, or shows up in a search (noticeModel).
	if model := r.knownModel(); model != "" && next == nil && !montageOnly {
		waiting, err := r.workWaiting(ctx, model)
		if err != nil || !waiting {
			if state, _, _ := r.progress.get(); err == nil && state != AIUnavailable {
				r.progress.set(AIIdle, "", model)
			}
			if err == nil {
				r.releaseModels(ctx, detector, "")
				// Stored vectors are routed, and people cluster, in the photo
				// service without the Worker.
				if routed, err := r.lib.routeStoredVectors(ctx, model); routed || err != nil {
					return routed, err
				}
				clustered, err := r.lib.clusterPeople(ctx)
				return clustered, err
			}
			return false, err
		}
	}
	info, err := embedder.Info(ctx)
	if errors.Is(err, ErrAIUnavailable) {
		r.progress.set(AIUnavailable, "", "")
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// The first answer, or a new release, tells what the models take, which
	// the gate weighs before any of them loads, and which the next start of
	// the photo service weighs before it calls the Worker.
	if r.setMemoryNeed(info.MemoryBytes) {
		record := r.lib.workerRecord()
		record.Release, record.MemoryBytes = r.lib.release, info.MemoryBytes
		if err := r.lib.storeWorkerRecord(record); err != nil {
			return false, err
		}
		weighed := gate
		if montageOnly {
			weighed = montage
		}
		if open, reason := weighed.Open(ctx, info.MemoryBytes); !open {
			r.progress.set(AIPaused, reason, "")
			if reason == "memory_for_models" || reason == "memory_low" || reason == "memory_pressure" {
				// This round's call may have started the Worker, which would
				// hold its memory idle until it exits by itself.
				r.endWorker(ctx, detector)
			} else {
				r.releaseModels(ctx, detector, reason)
			}
			return false, nil
		}
	}
	if detector == nil {
		info.Detector = ""
	}
	if faceDetector == nil {
		info.Faces = ""
	}
	if animals == nil {
		info.Animals = ""
	}
	if reader == nil {
		info.OCR = ""
	}
	if err := r.requeueStale(ctx, info); err != nil {
		return false, err
	}
	// The montage center's analysis comes first: a member waits for it. A
	// chunk the gate hung up ends the round as a paused detection does.
	if worked, ended, err := r.montageWindows(ctx, embedder, montage, info, hungUp); worked || ended || err != nil {
		return worked, err
	}
	// Then the descriptions, in the reading phase: one card a round.
	if claimed, described, err := r.montageDescribe(ctx, embedder, montage, info); claimed || err != nil {
		return described, err
	}
	if montageOnly {
		// Nothing of the montage center's was left to do; the photos' own
		// work waits for the library to be quiet.
		r.progress.set(AIPaused, "foreground", "")
		r.releaseModels(ctx, detector, "foreground")
		return false, nil
	}
	// Query texts, the labels' and the text route's, are few and short; they
	// come before photos. Then the vectors stored before the route's queries
	// had theirs are routed, once.
	if fetched, err := r.lib.embedQueryText(ctx, embedder, info); fetched || err != nil {
		if fetched {
			r.progress.set(AIWorking, "", info.Model)
		}
		return fetched, err
	}
	if routed, err := r.lib.routeStoredVectors(ctx, info.Model); routed || err != nil {
		return routed, err
	}
	job, err := r.lib.claimJob(ctx, embeddingDerivation)
	if errors.Is(err, sql.ErrNoRows) {
		if info.Detector == "" && info.Faces == "" && info.Animals == "" {
			// Nothing to detect with: the text of routed photos is read. The
			// Worker's release, which frees the reader too, is the Detector's.
			if reader != nil && info.OCR != "" {
				m := models{detector: detector, reader: reader}
				if claimed, read, err := r.readText(ctx, m, gate, info); claimed || err != nil {
					return read, err
				}
			}
			r.progress.set(AIIdle, "", info.Model)
			r.releaseModels(ctx, detector, "")
			return false, nil
		}
		// A long run of photos clusters as it goes, not only at its end.
		if r.scansSinceClustering() >= clusterEvery {
			return r.lib.clusterPeople(ctx)
		}
		input := next
		next = nil
		return r.detect(ctx, models{detector, faceDetector, animals, reader}, gate, info, input)
	}
	if err != nil {
		return false, err
	}
	r.progress.set(AIWorking, "", info.Model)

	thumbnail, err := r.lib.root.Open(derivedPath(thumbnailDerivation, job.objectID))
	if errors.Is(err, fs.ErrNotExist) {
		// Reconciliation is rendering the thumbnail again.
		return false, r.lib.releaseJob(ctx, job)
	}
	if err != nil {
		return false, errors.Join(err, r.lib.releaseJob(ctx, job))
	}
	vector, err := embedder.EmbedImage(ctx, thumbnail)
	_ = thumbnail.Close()
	switch {
	case ctx.Err() != nil:
		// Stopping: the job keeps its place and its attempt.
		return false, r.lib.returnJob(context.WithoutCancel(ctx), job)
	case errors.Is(err, ErrAIUnavailable):
		r.progress.set(AIUnavailable, "", "")
		return false, r.lib.releaseJob(ctx, job)
	case errors.Is(err, ErrAIRejected):
		return true, r.lib.failJob(ctx, job, jobErrorUndecodable)
	case err != nil:
		return true, r.lib.failJob(ctx, job, jobErrorIO)
	case !validVector(vector, info.Dimensions):
		return true, r.lib.failJob(ctx, job, jobErrorInvalidResult)
	}
	return true, r.lib.completeEmbedding(ctx, job, info.Model, vector)
}

// gateWatchInterval is how often a running detection checks the gate, so
// that it stops soon after someone starts using the device.
const gateWatchInterval = 200 * time.Millisecond

// models are the Worker's background models the runner may use.
type models struct {
	detector     Detector
	faceDetector FaceDetector
	animals      AnimalEmbedder
	reader       TextReader
}

// detect runs one object's ready detection job, face scan and pet
// scan, or those of them that are due, on the enlarged input, the given one
// or else the next due. While the Worker works, the next input is rendered,
// so the Worker's threads need not wait for it
// (docs/architecture/photo-objects.md#资源策略). When gate closes meanwhile,
// the work is cancelled and every job goes back to its place in the queue
// without spending an attempt.
func (r *aiRunner) detect(ctx context.Context, m models, gate Gate, info EmbedderInfo, input *detectionInput) (bool, error) {
	detector, faceDetector, animals := m.detector, m.faceDetector, m.animals
	wanted := wantedScans{detecting: info.Detector != "", facing: info.Faces != "", petting: info.Animals != ""}
	if input == nil {
		var err error
		input, err = r.lib.claimDetection(ctx, wanted)
		if errors.Is(err, sql.ErrNoRows) {
			// With nothing to detect, the text of routed photos is read.
			if m.reader != nil && info.OCR != "" {
				if claimed, read, err := r.readText(ctx, m, gate, info); claimed || err != nil {
					return read, err
				}
			}
			r.progress.set(AIIdle, "", info.Model)
			r.releaseModels(ctx, detector, "")
			clustered, err := r.lib.clusterPeople(ctx)
			return clustered, err
		}
		if err != nil {
			return false, err
		}
	}
	jobs := input.jobs()
	r.progress.set(AIWorking, "", info.Model)
	if ctx.Err() != nil {
		return false, r.lib.returnDetection(context.WithoutCancel(ctx), input)
	}
	if input.err != nil || input.class == jobWaiting {
		// The input waits for storage or the FFmpeg Worker; its jobs keep
		// their attempts.
		var err error
		for _, job := range jobs {
			err = errors.Join(err, r.lib.releaseJob(ctx, job))
		}
		return false, errors.Join(input.err, err)
	}
	if input.class != "" {
		var err error
		for _, job := range jobs {
			err = errors.Join(err, r.lib.failJob(ctx, job, input.class))
		}
		return true, err
	}
	// A model the Worker lost since the input was claimed waits for it.
	var objectsJob, facesJob, petsJob *claimedJob
	for i := range jobs {
		switch {
		case jobs[i].derivation == detectionDerivation && wanted.detecting && detector != nil:
			objectsJob = &jobs[i]
		case jobs[i].derivation == facesDerivation && wanted.facing && faceDetector != nil:
			facesJob = &jobs[i]
		case jobs[i].derivation == petsDerivation && wanted.petting && animals != nil:
			petsJob = &jobs[i]
		default:
			if err := r.lib.releaseJob(ctx, jobs[i]); err != nil {
				return false, err
			}
		}
	}
	// The text reader goes before the detection models load; the Worker
	// loads its detector for the first detection and keeps it until released.
	r.switchPhase(ctx, detector, false)
	r.markDetectorLoaded()
	if objectsJob == nil && facesJob == nil && petsJob == nil {
		_ = input.file.Close()
		return false, nil
	}
	detectCtx, cancel := context.WithCancel(ctx)
	stopWatching := watchGate(detectCtx, gate.Open, info.MemoryBytes, cancel)
	ahead := make(chan *detectionInput, 1)
	go func() {
		// A fault shows again at the next claim.
		next, _ := r.lib.claimDetection(ctx, wanted)
		ahead <- next
	}()
	var model, faceModel, petModel string
	var boxes, pets []Box
	var faces []Face
	var petVectors [][]float32
	var detectErr, faceErr, petErr error
	if objectsJob != nil {
		model, boxes, detectErr = detector.DetectObjects(detectCtx, input.file)
	}
	if facesJob != nil && detectCtx.Err() == nil {
		// The Worker read the shared input to its end.
		if _, err := input.file.Seek(0, io.SeekStart); err != nil {
			faceErr = err
		} else {
			faceModel, faces, faceErr = faceDetector.DetectFaces(detectCtx, input.file)
		}
	}
	if petsJob != nil && detectCtx.Err() == nil {
		// The pets come from this round's detection, or else the stored one.
		switch {
		case objectsJob != nil && detectErr != nil:
			petErr = detectErr
		case objectsJob != nil:
			pets = r.lib.petsIn(model, boxes)
		default:
			pets, petErr = r.lib.storedPets(ctx, petsJob.objectID)
		}
		petModel = info.Animals
		if petErr == nil && len(pets) > 0 {
			corners := make([][4]float32, len(pets))
			for i, pet := range pets {
				corners[i] = [4]float32{pet.X0, pet.Y0, pet.X1, pet.Y1}
			}
			if _, err := input.file.Seek(0, io.SeekStart); err != nil {
				petErr = err
			} else {
				petModel, petVectors, petErr = animals.EmbedAnimals(detectCtx, input.file, corners)
			}
		}
	}
	paused := stopWatching()
	cancel()
	next := <-ahead
	defer func() { _ = input.file.Close() }()
	carryOn := func(err error) (bool, error) {
		// Another round that ran meanwhile may have left one ahead too.
		displaced := r.ahead.put(next)
		return true, errors.Join(err, r.lib.returnDetection(context.WithoutCancel(ctx), displaced))
	}
	stop := func(err error) (bool, error) {
		return false, errors.Join(err, r.lib.returnDetection(context.WithoutCancel(ctx), next))
	}
	claimed := []*claimedJob{objectsJob, facesJob, petsJob}
	every := func(do func(claimedJob) error) error {
		var err error
		for _, job := range claimed {
			if job != nil {
				err = errors.Join(err, do(*job))
			}
		}
		return err
	}
	switch {
	case ctx.Err() != nil:
		return stop(every(func(job claimedJob) error { return r.lib.returnJob(context.WithoutCancel(ctx), job) }))
	case paused != "":
		r.progress.set(AIPaused, paused, "")
		err := every(func(job claimedJob) error { return r.lib.returnJob(ctx, job) })
		r.releaseModels(ctx, detector, paused)
		return stop(err)
	case errors.Is(detectErr, ErrAIUnavailable) || errors.Is(faceErr, ErrAIUnavailable) || errors.Is(petErr, ErrAIUnavailable) ||
		(objectsJob != nil && detectErr == nil && model != info.Detector) ||
		(facesJob != nil && faceErr == nil && faceModel != info.Faces) ||
		(petsJob != nil && petErr == nil && petModel != info.Animals):
		// Look again next round: the Worker may have lost or changed a model.
		r.forgetModels()
		return stop(every(func(job claimedJob) error { return r.lib.releaseJob(ctx, job) }))
	}
	var err error
	if objectsJob != nil {
		err = errors.Join(err, r.lib.finishDetection(ctx, *objectsJob, model, boxes, detectErr))
	}
	if facesJob != nil {
		// Faces are told from animals' by this round's detection, or else the
		// stored one.
		seen, seenErr := boxes, error(nil)
		if objectsJob == nil || detectErr != nil {
			_, seen, seenErr = r.lib.storedDetection(ctx, facesJob.objectID)
		}
		if seenErr != nil {
			// The scan waits for the catalog rather than keep an animal's face.
			err = errors.Join(err, seenErr, r.lib.releaseJob(ctx, *facesJob))
		} else {
			err = errors.Join(err, r.lib.finishFaces(ctx, *facesJob, faceModel, withoutAnimalFaces(faces, seen), faceErr, input.file))
		}
	}
	if petsJob != nil {
		err = errors.Join(err, r.lib.finishPets(ctx, *petsJob, petModel, pets, petVectors, petErr, input.file))
	}
	return carryOn(err)
}

// search records that a search of windows waits for the Worker until done is
// called: a card's description then makes way (descriptionGate).
func (r *aiRunner) search() (done func()) {
	r.searching.Add(1)
	return func() { r.searching.Add(-1) }
}

// descriptionGate is the gate of a card's description, which also closes for
// a member's search of windows. The Worker answers one request at a time, and
// a description takes over a minute, longer than a search is waited for. A
// film that waits for its descriptions waits a little longer for them; its
// windows, cards and quality do not make way.
type descriptionGate struct {
	Gate
	runner *aiRunner
}

// searchReason is why a description made way for a search. Unlike the gate's
// own reasons it unloads nothing: the description goes on soon after.
const searchReason = "search"

func (g descriptionGate) Continue(ctx context.Context, need uint64) (bool, string) {
	if g.runner.searching.Load() > 0 {
		return false, searchReason
	}
	return continuing(g.Gate)(ctx, need)
}

// watchGate cancels running work when check, a Gate's Open or a
// RunningGate's Continue, says no for work whose models take need. stop
// ends the watch and returns why it said no, or "" when it never did.
func watchGate(ctx context.Context, check func(context.Context, uint64) (bool, string), need uint64, cancel context.CancelFunc) (stop func() string) {
	done := make(chan struct{})
	var reason string
	var watcher sync.WaitGroup
	watcher.Go(func() {
		ticker := time.NewTicker(gateWatchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				if open, why := check(ctx, need); !open {
					reason = why
					cancel()
					return
				}
			}
		}
	})
	return func() string {
		close(done)
		watcher.Wait()
		return reason
	}
}

// releaseModels frees the Worker's memory when background work stops
// (docs/architecture/photo-objects.md#资源策略): the detector once there is
// nothing to detect or someone uses the device, and the whole Worker under
// memory pressure or below the memory reserve. It only calls a Worker that
// detected since the last release, so it never starts one just to stop it.
//
// CPU or I/O pressure only cancels the running detection: that hands the
// processor back already, and unloading would cost a reload as soon as the
// pressure passes, which under flapping pressure is most of the work. Waiting
// for memory to load the models keeps the ones already loaded: freeing them
// would not let the rest load sooner.
func (r *aiRunner) releaseModels(ctx context.Context, detector Detector, reason string) {
	all := reason == "memory_low" || reason == "memory_pressure"
	if detector == nil || (reason != "" && reason != "foreground" && !all) {
		return
	}
	if detecting, reading := r.takeLoaded(); detecting || reading {
		// A Worker that has gone has released everything already.
		_ = detector.Release(ctx, all)
	}
}

// hungUp reports that the gate hung work up for reason, and frees the
// Worker's models as the reason asks.
func (r *aiRunner) hungUp(ctx context.Context, detector Detector, reason string) {
	r.progress.set(AIPaused, reason, "")
	r.releaseModels(ctx, detector, reason)
}

// takeLoaded is which background models the Worker may hold, recorded as
// released from now on.
func (r *aiRunner) takeLoaded() (detecting, reading bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	detecting, reading = r.detectorLoaded, r.readerLoaded
	r.detectorLoaded, r.readerLoaded = false, false
	return detecting, reading
}

// yieldModels releases the models background work loaded and keeps the text
// encoder, to make room for a search; released is whether there were any. A
// Worker that did not get to it in time may still hold them, so they stay
// recorded.
func (r *aiRunner) yieldModels(ctx context.Context, detector Detector) (released bool, err error) {
	detecting, reading := r.takeLoaded()
	if !detecting && !reading {
		return false, nil
	}
	err = detector.Release(ctx, false)
	if err != nil && ctx.Err() != nil {
		r.mu.Lock()
		r.detectorLoaded, r.readerLoaded = r.detectorLoaded || detecting, r.readerLoaded || reading
		r.mu.Unlock()
		return false, err
	}
	// A Worker that has gone has released everything already.
	return true, nil
}

// switchPhase releases the Worker's background models of the other phase
// before reading text or detecting: the text reader and the detection models
// are not loaded together (docs/architecture/photo-ocr.md#资源策略). The
// Worker's release drops both.
func (r *aiRunner) switchPhase(ctx context.Context, detector Detector, reading bool) {
	if detector == nil {
		return
	}
	r.mu.Lock()
	other := r.readerLoaded
	if reading {
		other = r.detectorLoaded
	}
	if other {
		r.detectorLoaded, r.readerLoaded = false, false
	}
	r.mu.Unlock()
	if other {
		_ = detector.Release(ctx, false)
	}
}

// endWorker tells a Worker known to run to release everything and exit.
func (r *aiRunner) endWorker(ctx context.Context, detector Detector) {
	if detector == nil {
		return
	}
	r.takeLoaded()
	_ = detector.Release(ctx, true)
}

// markReaderLoaded records that the Worker loaded its text reader, which it
// keeps until released.
func (r *aiRunner) markReaderLoaded() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.readerLoaded = true
}

// memoryNeed is what the Worker last said its models take.
func (r *aiRunner) memoryNeed() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.need
}

// setMemoryNeed records what the Worker says its models take and reports
// whether that changed.
func (r *aiRunner) setMemoryNeed(need uint64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	changed := r.need != need
	r.need = need
	return changed
}

// markDetectorLoaded records that the Worker loaded its detector, which it
// keeps until released: for the first detection of a round, or for an image
// search's.
func (r *aiRunner) markDetectorLoaded() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.detectorLoaded = true
}

// requeueStale queues every vector and detection of another model again the
// first time a model is seen. The old results stay until their replacements
// exist. The queueing reads every result, so it runs outside the runner's
// lock, which searches and the AI status take too; the models are recorded
// afterwards unless something forgot them meanwhile, and then the next round
// asks again. Queueing twice is harmless: a job already queued stays.
func (r *aiRunner) requeueStale(ctx context.Context, info EmbedderInfo) error {
	r.mu.Lock()
	model, detector, faces, animals, reader, generation := r.model, r.detector, r.faces, r.animals, r.reader, r.generation
	r.mu.Unlock()
	lib := r.lib
	now := formatTime(lib.now())
	if model != info.Model {
		if _, err := lib.db.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT object_id, derivation, 'pending', ?, ? FROM embeddings WHERE derivation = ? AND model <> ?
ON CONFLICT(object_id, derivation) DO NOTHING`, now, now, embeddingDerivation, info.Model); err != nil {
			return err
		}
		// The montage center's window vectors: only those a grant still
		// refers to (ADR 0038).
		if err := lib.requeueStaleWindows(ctx, windowsIdentity(info.Model, info.Dimensions)); err != nil {
			return err
		}
	}
	if info.Detector != "" && detector != info.Detector {
		if _, err := lib.db.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT object_id, derivation, 'pending', ?, ? FROM detections WHERE derivation = ? AND model <> ?
ON CONFLICT(object_id, derivation) DO NOTHING`, now, now, detectionDerivation, info.Detector); err != nil {
			return err
		}
	}
	if info.Faces != "" && faces != info.Faces {
		if _, err := lib.db.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT sc.object_id, sc.derivation, 'pending', ?, ? FROM scans sc
WHERE sc.derivation = ? AND sc.model <> ? AND `+inPeopleLibrary("sc.object_id")+`
ON CONFLICT(object_id, derivation) DO NOTHING`, now, now, facesDerivation, info.Faces); err != nil {
			return err
		}
	}
	if info.Animals != "" && animals != info.Animals {
		if _, err := lib.db.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
SELECT sc.object_id, sc.derivation, 'pending', ?, ? FROM scans sc
WHERE sc.derivation = ? AND sc.model <> ? AND `+inPeopleLibrary("sc.object_id")+`
ON CONFLICT(object_id, derivation) DO NOTHING`, now, now, petsDerivation, info.Animals); err != nil {
			return err
		}
		if err := lib.enqueueMissingPets(ctx, lib.objectCalibration.Model); err != nil {
			return err
		}
	}
	if info.OCR != "" && reader != info.OCR {
		// A reader the photo service has not seen before also tries the
		// photos the last one failed to read.
		record := lib.workerRecord()
		if err := lib.requeueStaleTexts(ctx, info.OCR, record.Reader != info.OCR); err != nil {
			return err
		}
		// The montage center's descriptions: only those a grant still refers
		// to, the cards that failed under another release among them
		// (staleFailure). A new reader also starts the failed jobs over.
		if err := lib.queueMissingDescriptions(ctx, lib.db, info.OCR, record.Reader != info.OCR, referencedObjects); err != nil {
			return err
		}
		if record.Reader != info.OCR {
			record.Reader = info.OCR
			if err := lib.storeWorkerRecord(record); err != nil {
				return err
			}
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generation == generation {
		r.model, r.detector, r.faces, r.animals, r.reader = info.Model, info.Detector, info.Faces, info.Animals, info.OCR
		r.info = info
		r.windows = windowsIdentity(info.Model, info.Dimensions)
	}
	return nil
}

// forgetModels makes the next round ask the Worker which models it has.
func (r *aiRunner) forgetModels() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.model, r.detector, r.faces, r.animals, r.reader, r.windows = "", "", "", "", "", ""
	r.generation++
}

// knownModel is the Worker's model the runner last worked for, or "" before
// the first round and after noticeModel saw another one.
func (r *aiRunner) knownModel() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.model
}

// knownWindows is the identity of the window vectors the Worker's model
// makes, or "" while knownModel is.
func (r *aiRunner) knownWindows() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.windows
}

// workerModels are the detector, face and animal models the runner last
// found the Worker to have.
func (r *aiRunner) workerModels() (detector, faces, animals string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.detector, r.faces, r.animals
}

// noticeModel lets the runner look again when the Worker reports a model
// other than the one it last worked for.
func (r *aiRunner) noticeModel(model string) {
	r.mu.Lock()
	changed := r.model != "" && r.model != model
	if changed {
		r.model, r.windows = "", ""
		r.generation++
	}
	r.mu.Unlock()
	if changed {
		r.wakeUp()
	}
}

// workWaiting reports whether the Worker has anything to do for model: a
// label text still without its vector, an embedding job that is due, or a
// detection job, face or pet scan that is due while the Worker has its
// models.
func (r *aiRunner) workWaiting(ctx context.Context, model string) (bool, error) {
	lib := r.lib
	// Query texts, the labels' or the text route's, still to fetch.
	if len(lib.queryTexts(model)) > 0 {
		lib.labelIndex.mu.Lock()
		retrying := lib.now().Before(lib.labelIndex.retryAt)
		lib.labelIndex.mu.Unlock()
		if !retrying && !lib.queryTextsReady(model) {
			return true, nil
		}
	}
	detector, faces, animals := r.workerModels()
	detecting, facing, petting := detector != "", faces != "", animals != ""
	r.mu.Lock()
	reading := r.reader != ""
	r.mu.Unlock()
	now := formatTime(lib.now())
	if due, err := lib.montageWorkWaiting(ctx); due || err != nil {
		return due, err
	}
	var due bool
	err := lib.db.QueryRowContext(ctx, `
SELECT EXISTS (SELECT 1 FROM jobs j WHERE (derivation = ? OR (? AND derivation = ?) OR (? AND derivation = ?) OR (? AND derivation = ?)
    OR (? AND derivation = ?) OR (? AND derivation = ? AND `+describeReady+`))
  AND ((state = 'pending' AND not_before <= ?) OR (state = 'running' AND lease_until <= ?)))`,
		embeddingDerivation, detecting, detectionDerivation, facing, facesDerivation, petting, petsDerivation,
		reading, textDerivation, reading, describeDerivation, now, now).Scan(&due)
	return due, err
}

// countScan records a face or pet scan stored since people last clustered.
func (r *aiRunner) countScan() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.scanned++
}

// scansSinceClustering is how many scans were stored since people last
// clustered.
func (r *aiRunner) scansSinceClustering() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.scanned
}

// clustered starts the count of scans again, as people cluster.
func (r *aiRunner) clustered() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.scanned = 0
}

// peopleSettled reports whether clustering found nothing to place in state.
func (r *aiRunner) peopleSettled(state catalogState) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.settled == state
}

func (r *aiRunner) settlePeople(state catalogState) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.settled = state
}

// wakeUp tells the runner there is work, without waiting for its next look.
func (r *aiRunner) wakeUp() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}
